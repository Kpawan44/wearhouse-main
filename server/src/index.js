/**
 * StockFlow local server.
 *
 * Runs on the warehouse PC and holds the authoritative database. Terminals
 * (Windows desktop app, Android APK, or any browser on the LAN) talk to it over
 * HTTP for reads and writes, and over a WebSocket for live updates — the
 * replacement for Firestore's onSnapshot.
 *
 * No internet connection is required for any of this. Outside access is added
 * separately by pointing a Cloudflare Tunnel at this port; see server/README.md.
 */

import express from 'express';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import os from 'node:os';

import { initDb, getDb, changesSince, currentSeq, pruneChangeLog, recordChange } from './db.js';
import {
  authenticate,
  changePin,
  countUsers,
  createUser,
  hashPin,
  validatePinStrength,
  purgeExpiredSessions,
  requireAuth,
  requireStockWrite,
  requireSuperAdmin,
  resolveSession,
  revokeSession
} from './auth.js';
import {
  assertKnownCollection,
  commitBatch,
  deleteDocument,
  fullSnapshot,
  getDocById,
  listDocs,
  setDocument,
  updateDocument
} from './docs.js';
import * as stock from './stock.js';
import { attachRealtime, broadcastChanges } from './realtime.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';
const WEB_ROOT = process.env.STOCKFLOW_WEB_ROOT
  ? resolve(process.env.STOCKFLOW_WEB_ROOT)
  : resolve(__dirname, '..', '..', 'dist');

/** Collections the client mirrors locally at startup. */
const SYNC_COLLECTIONS = [
  'warehouses',
  'products',
  'suppliers',
  'customers',
  'stocks',
  'movements',
  'inwards',
  'outwards',
  'transfers',
  'adjustments',
  'auditLogs',
  'notifications',
  'exceptions',
  'inventoryExceptions',
  'users'
];

initDb();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

/**
 * CORS is deliberately narrow. The Android APK and Electron app send no Origin
 * or a file:// one, which is allowed; a browser origin must be on the LAN or
 * explicitly listed in STOCKFLOW_ALLOWED_ORIGINS. This is what stops a random
 * web page from driving the warehouse server while an operator is signed in.
 */
const extraOrigins = (process.env.STOCKFLOW_ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

function isAllowedOrigin(origin) {
  if (!origin || origin === 'null' || origin.startsWith('file://')) return true;
  if (extraOrigins.includes(origin)) return true;
  try {
    const { hostname } = new URL(origin);
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
    // Private address ranges: the warehouse LAN.
    return (
      /^10\./.test(hostname) ||
      /^192\.168\./.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
    );
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.set('Access-Control-Allow-Origin', origin || '*');
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  } else {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

/* ------------------------------------------------------------------- helpers */

function ctxOf(req) {
  return { uid: req.user.uid, userName: req.user.name, role: req.user.role };
}

/**
 * Wraps a handler so that a thrown StockError becomes a 409 the operator can
 * read, an unexpected error becomes a 500, and the message is never swallowed
 * into a misleading "check your connection".
 */
function handler(fn) {
  return (req, res) => {
    try {
      const result = fn(req, res);
      if (!res.headersSent) res.json(result ?? { ok: true });
    } catch (err) {
      const status = err.status || (err.name === 'StockError' ? 409 : 500);
      if (status >= 500) console.error('[stockflow]', err);
      if (!res.headersSent) {
        res.status(status).json({ error: err.message || 'Unexpected server error.' });
      }
    }
  };
}

/** Writes an audit entry server-side, so it cannot be skipped by a client. */
function audit(ctx, action, module, details) {
  const now = new Date();
  const id = `AUD-${now.getTime()}-${Math.floor(Math.random() * 1e9)}`;
  const entry = {
    id,
    date: now.toISOString().slice(0, 10),
    time: now.toTimeString().slice(0, 8),
    user: `${ctx.userName} (${ctx.role})`,
    action,
    module,
    details
  };
  getDb()
    .prepare(
      `INSERT INTO docs (collection, id, data, updated_at) VALUES ('auditLogs', ?, ?, ?)`
    )
    .run(id, JSON.stringify(entry), now.toISOString());
  recordChange('auditLogs', id, 'set', entry, ctx.uid);
  return entry;
}

/* -------------------------------------------------------------------- health */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'stockflow-local-server',
    version: '1.0.0',
    seq: currentSeq(),
    users: countUsers(),
    time: new Date().toISOString()
  });
});

/* ---------------------------------------------------------------------- auth */

app.post('/api/auth/login', (req, res) => {
  const { username, pin, device } = req.body || {};
  const result = authenticate(username, pin, device);
  if (!result.ok) {
    return res.status(result.status || 401).json({ error: result.error });
  }
  audit(
    { uid: result.user.uid, userName: result.user.name, role: result.user.role },
    'User Login',
    'Access Gatekeeper',
    `Signed in from ${req.ip} to warehouse ${result.user.warehouseId || 'unassigned'}`
  );
  res.json(result);
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  revokeSession(req.token);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user, seq: currentSeq() });
});

app.post('/api/auth/change-pin', requireAuth, (req, res) => {
  const { currentPin, newPin } = req.body || {};
  const result = changePin(req.user.uid, currentPin, newPin);
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  audit(ctxOf(req), 'PIN Changed', 'Access Gatekeeper', 'Operator changed their own PIN.');
  res.json({ ok: true });
});

/**
 * First-run bootstrap: creates the first Super Admin when the database has no
 * users at all. Once any user exists this endpoint refuses, so it cannot be
 * used to mint an admin on a live system.
 */
app.post('/api/auth/bootstrap', handler(req => {
  if (countUsers() > 0) {
    const err = new Error('Setup has already been completed.');
    err.status = 409;
    throw err;
  }
  const { name, username, email, pin, warehouseId } = req.body || {};
  const uid = createUser({
    name: name || 'Super Admin',
    username,
    email,
    pin,
    warehouseId,
    role: 'Super Admin'
  });
  return { ok: true, uid };
}));

app.post('/api/users', requireAuth, requireSuperAdmin, handler(req => {
  const { name, username, email, role, warehouseId, pin } = req.body || {};
  const uid = createUser({ name, username, email, role, warehouseId, pin, mustChangePin: true });
  audit(ctxOf(req), 'Create Operator Account', 'Access Gatekeeper', `Created ${role} "${name}".`);
  return { ok: true, uid };
}));

app.post('/api/users/:uid/reset-pin', requireAuth, requireSuperAdmin, handler(req => {
  const result = resetPin(req.params.uid, req.body?.pin);
  if (!result.ok) {
    const err = new Error(result.error);
    err.status = result.status || 400;
    throw err;
  }
  audit(ctxOf(req), 'Reset Operator PIN', 'Access Gatekeeper', `Reset PIN for ${req.params.uid}.`);
  return { ok: true };
}));

/* ------------------------------------------------------------------ sync API */

app.get('/api/sync/snapshot', requireAuth, handler(() => {
  // Read the sequence first: anything that commits during the snapshot will be
  // replayed from the change log rather than missed.
  const seq = currentSeq();
  return { seq, collections: fullSnapshot(SYNC_COLLECTIONS) };
}));

app.get('/api/sync/changes', requireAuth, handler(req => {
  const since = Number(req.query.since || 0);
  const changes = changesSince(since);
  return { seq: changes.length ? changes[changes.length - 1].seq : since, changes };
}));

/* ------------------------------------------------------------- document CRUD */

app.get('/api/collections/:collection', requireAuth, handler(req => {
  const { collection } = req.params;
  assertKnownCollection(collection);
  const filters = [];
  if (req.query.where) {
    // where=field,op,value (repeatable)
    const raw = Array.isArray(req.query.where) ? req.query.where : [req.query.where];
    for (const item of raw) {
      const [field, op, ...rest] = String(item).split(',');
      filters.push({ field, op, value: coerce(rest.join(',')) });
    }
  }
  return { docs: listDocs(collection, filters) };
}));

app.get('/api/collections/:collection/:id', requireAuth, handler(req => {
  const doc = getDocById(req.params.collection, req.params.id);
  return { doc };
}));

app.put('/api/collections/:collection/:id', requireAuth, requireStockWrite, handler(req =>
  ({ doc: setDocument(ctxOf(req), req.params.collection, req.params.id, req.body?.data ?? {}, {
    merge: !!req.body?.merge
  }) })
));

app.post('/api/collections/:collection', requireAuth, requireStockWrite, handler(req =>
  ({ doc: setDocument(ctxOf(req), req.params.collection, null, req.body?.data ?? {}) })
));

app.patch('/api/collections/:collection/:id', requireAuth, requireStockWrite, handler(req =>
  ({ doc: updateDocument(ctxOf(req), req.params.collection, req.params.id, req.body?.data ?? {}) })
));

app.delete('/api/collections/:collection/:id', requireAuth, requireStockWrite, handler(req =>
  deleteDocument(ctxOf(req), req.params.collection, req.params.id)
));

app.post('/api/batch', requireAuth, requireStockWrite, handler(req =>
  ({ results: commitBatch(ctxOf(req), req.body?.writes || []) })
));

/**
 * Notifications and audit entries are the two things a Viewer must still be
 * able to write: marking an alert read, and recording that they signed in.
 */
app.put('/api/notifications/:id', requireAuth, handler(req =>
  ({ doc: setDocument(ctxOf(req), 'notifications', req.params.id, req.body?.data ?? {}, { merge: true }) })
));

app.post('/api/audit', requireAuth, handler(req => {
  const { action, module, details } = req.body || {};
  return { entry: audit(ctxOf(req), action || 'Unspecified', module || 'General', details || '') };
}));

/* ------------------------------------------------------- stock operations API */

/**
 * Derives an idempotency key from the business identity of the document when
 * the client did not supply one.
 *
 * This is the safety net that makes replay protection intrinsic: a GRN line or
 * a dispatch line is identified by its voucher number, SKU and line, so posting
 * the same line twice is caught by the server even if the client forgot its
 * key. Without this, exactly-once would depend on every call site remembering
 * to thread a key through.
 */
function naturalKey(path, body) {
  const line = (doc) => (doc?.lineId ? `_${doc.lineId}` : '');
  if (path === 'inward' && body.inward?.grnNumber && body.inward?.itemCode) {
    return `INWARD_${body.inward.grnNumber}_${body.inward.itemCode}${line(body.inward)}`.toUpperCase();
  }
  if (path === 'outward' && body.outward?.dispatchNumber && body.outward?.itemCode) {
    return `OUTWARD_${body.outward.dispatchNumber}_${body.outward.itemCode}${line(body.outward)}`.toUpperCase();
  }
  if (path === 'transfer-status' && body.id && body.nextStatus) {
    return `TRF_STATUS_${body.id}_${body.nextStatus}`.toUpperCase();
  }
  if (path === 'delete-outward-group' && body.dispatchNumber) {
    return `DEL_DSP_${body.dispatchNumber}`.toUpperCase();
  }
  if (path === 'delete-transfer' && body.transferId) {
    return `DEL_TRF_${body.transferId}`.toUpperCase();
  }
  if (path === 'add-product' && body.product?.itemCode) {
    return `PROD_${body.product.itemCode}`.toUpperCase();
  }
  if (path === 'reverse-movement' && body.movementId) {
    return `REV_${body.movementId}`.toUpperCase();
  }
  // A manual adjustment is legitimately repeatable — an operator may correct
  // the same SKU twice in a day — so it gets no derived key. The client sends
  // one when it wants replay protection.
  return null;
}

const stockRoute = (path, fn, auditInfo) =>
  app.post(`/api/stock/${path}`, requireAuth, requireStockWrite, handler(req => {
    const ctx = ctxOf(req);
    const key = req.body?.idempotencyKey || naturalKey(path, req.body || {});
    const result = stock.runIdempotent(key, ctx, () => fn(ctx, req.body || {}));
    if (!result?.replayed && auditInfo) {
      const { action, module, details } = auditInfo(req.body || {}, result);
      audit(ctx, action, module, details);
    }
    return result;
  }));

stockRoute('inward', (ctx, body) => stock.postInward(ctx, body), body => ({
  action: 'Post GRN Document',
  module: 'Material Inward',
  details: `GRN: ${body.inward?.grnNumber}, Qty: ${body.inward?.qty} of ${body.inward?.itemCode}`
}));

stockRoute('outward', (ctx, body) => stock.postOutward(ctx, body), body => ({
  action: 'Post Dispatch Outward',
  module: 'Material Outward',
  details: `DSP: ${body.outward?.dispatchNumber}, Qty: -${body.outward?.qty} of ${body.outward?.itemCode}`
}));

stockRoute('transfer-status', (ctx, body) => stock.updateTransferStatus(ctx, body), (body, result) => ({
  action: 'Transition Transfer status',
  module: 'Inter-Warehouse Transfer',
  details: `ID: ${body.id}, ${result?.oldStatus} to ${result?.nextStatus}`
}));

stockRoute('adjustment', (ctx, body) => stock.postAdjustment(ctx, body), (body, result) => ({
  action: 'Manual Stock Adjustment',
  module: 'Stock Adjustment',
  details: `ADJ No: ${result?.overrideDocNo}, Item: ${body.itemCode}, Qty: ${body.qty} in WH: ${body.warehouseId}`
}));

stockRoute('reverse-movement', (ctx, body) => stock.reverseMovement(ctx, body), (body, result) => ({
  action: 'Reverse Ledger Entry',
  module: 'Stock Adjustment',
  details: `Reversed ${body.movementId} as ${result?.revRef}`
}));

stockRoute('delete-outward', (ctx, body) => stock.deleteOutward(ctx, body), body => ({
  action: 'Delete Dispatch Line',
  module: 'Material Outward',
  details: `Deleted outward ${body.outwardId}; stock restored.`
}));

stockRoute('delete-outward-group', (ctx, body) => stock.deleteOutwardGroup(ctx, body), (body, result) => ({
  action: 'Delete Dispatch Voucher',
  module: 'Material Outward',
  details: `Deleted ${body.dispatchNumber} (${result?.lines} lines); ${result?.restoredQty} Pcs restored.`
}));

stockRoute('delete-inward', (ctx, body) => stock.deleteInward(ctx, body), body => ({
  action: 'Delete GRN',
  module: 'Material Inward',
  details: `Deleted inward ${body.inwardId}; stock reduced.`
}));

stockRoute('delete-transfer', (ctx, body) => stock.deleteTransfer(ctx, body), body => ({
  action: 'Delete Transfer',
  module: 'Inter-Warehouse Transfer',
  details: `Deleted transfer ${body.transferId}.`
}));

stockRoute('add-product', (ctx, body) => stock.addProductWithInitialStock(ctx, body), body => ({
  action: 'Create SKU Product',
  module: 'Product Catalog',
  details: `SKU: ${body.product?.itemCode}, Title: ${body.product?.name}`
}));

stockRoute('edit-outward-group', (ctx, body) => stock.editOutwardGroup(ctx, body), (body, result) => ({
  action: 'Edit Dispatch Voucher',
  module: 'Material Outward',
  details: `Amended ${body.dispatchNumber} to ${result?.updatedItemCount} line(s).`
}));

/**
 * Reverting a transfer that has already been received moves stock back out of
 * a warehouse that believed it owned it, so it stays Super Admin only — the
 * same restriction the client-side assertSuperAdmin() applied.
 */
app.post('/api/stock/undo-transfer', requireAuth, requireSuperAdmin, handler(req => {
  const ctx = ctxOf(req);
  const result = stock.runIdempotent(req.body?.idempotencyKey, ctx, () =>
    stock.undoTransfer(ctx, req.body || {})
  );
  if (!result?.replayed) {
    audit(
      ctx,
      'Undo Transfer',
      'Inter-Warehouse Transfer',
      `Transfer ${result?.transferNumber} reverted from ${result?.revertedFrom}.`
    );
  }
  return result;
}));

app.get('/api/stock/reconcile', requireAuth, handler(() => stock.reconcile()));

/* ------------------------------------------------------------ static web app */

if (existsSync(WEB_ROOT)) {
  app.use(express.static(WEB_ROOT, { index: false, maxAge: '1h' }));
  app.get(/^(?!\/api\/).*/, (req, res) => {
    res.sendFile(join(WEB_ROOT, 'index.html'));
  });
} else {
  app.get('/', (req, res) => {
    res
      .status(200)
      .type('text/plain')
      .send(
        'StockFlow local server is running.\n\n' +
          'The web app has not been built yet. Run "npm run build" in the project root,\n' +
          `which writes to ${WEB_ROOT}, then reload this page.\n` +
          'The API is available under /api regardless.\n'
      );
  });
}

/* ------------------------------------------------------------------ start up */

const server = http.createServer(app);
attachRealtime(server, { resolveSession, changesSince, currentSeq });

// Pushes every committed change to subscribed terminals. Polling the log keeps
// the broadcast decoupled from the request that caused it, so a change made by
// the migration script or a direct SQL fix still reaches every screen.
let lastBroadcastSeq = currentSeq();
setInterval(() => {
  try {
    const seq = currentSeq();
    if (seq > lastBroadcastSeq) {
      const changes = changesSince(lastBroadcastSeq);
      if (changes.length) {
        broadcastChanges(changes);
        lastBroadcastSeq = changes[changes.length - 1].seq;
      }
    }
  } catch (err) {
    console.error('[stockflow] broadcast failed:', err);
  }
}, 250).unref?.();

// Housekeeping: expired sessions and an unbounded change log.
setInterval(() => {
  try {
    purgeExpiredSessions();
    pruneChangeLog();
  } catch (err) {
    console.error('[stockflow] housekeeping failed:', err);
  }
}, 60 * 60 * 1000).unref?.();

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  StockFlow local server is running.');
  console.log('');
  for (const address of lanAddresses()) {
    console.log(`    Terminals on this network:  http://${address}:${PORT}`);
  }
  console.log(`    On this PC:                 http://localhost:${PORT}`);
  console.log('');
  if (countUsers() === 0) {
    console.log('  No operators exist yet. Create the first Super Admin with:');
    console.log('    npm run init-admin');
    console.log('');
  }
});

function lanAddresses() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

function coerce(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;
  if (value !== '' && !Number.isNaN(Number(value))) return Number(value);
  return value;
}

/** Super Admin PIN reset. Forces the operator to choose a new PIN on next use. */
function resetPin(uid, pin) {
  const problem = validatePinStrength(pin);
  if (problem) return { ok: false, error: problem, status: 400 };
  const user = getDb().prepare(`SELECT uid FROM users WHERE uid = ?`).get(uid);
  if (!user) return { ok: false, error: 'User not found.', status: 404 };
  const { hash, salt } = hashPin(String(pin));
  getDb()
    .prepare(
      `UPDATE users SET pin_hash = ?, pin_salt = ?, must_change_pin = 1, updated_at = ? WHERE uid = ?`
    )
    .run(hash, salt, new Date().toISOString(), uid);
  getDb().prepare(`DELETE FROM sessions WHERE uid = ?`).run(uid);
  return { ok: true };
}


export { app, server };
