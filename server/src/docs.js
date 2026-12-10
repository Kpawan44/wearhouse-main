/**
 * Generic document store.
 *
 * The client treats most collections as loose documents, exactly as Firestore
 * did, so they live as JSON here. Only `stocks`, `movements` and `users` get
 * typed columns, because those are the ones with invariants worth enforcing.
 */

import {
  getDb,
  recordChange,
  DOC_COLLECTIONS,
  APPEND_ONLY,
  stockRowToDoc,
  movementRowToDoc,
  userRowToDoc
} from './db.js';
import { newId } from './stock.js';

/** Collections a client may address, and how each is backed. */
export function collectionKind(collection) {
  if (collection === 'stocks') return 'stocks';
  if (collection === 'movements') return 'movements';
  if (collection === 'users') return 'users';
  if (DOC_COLLECTIONS.has(collection)) return 'docs';
  return null;
}

export function assertKnownCollection(collection) {
  const kind = collectionKind(collection);
  if (!kind) {
    const err = new Error(`Unknown collection "${collection}".`);
    err.status = 404;
    throw err;
  }
  return kind;
}

/* ------------------------------------------------------------------- reading */

export function listDocs(collection, filters = []) {
  const kind = assertKnownCollection(collection);
  const db = getDb();

  if (kind === 'stocks') {
    return applyFilters(
      db.prepare(`SELECT * FROM stocks`).all().map(stockRowToDoc),
      filters
    );
  }
  if (kind === 'movements') {
    return applyFilters(
      db.prepare(`SELECT * FROM movements ORDER BY created_at DESC`).all().map(movementRowToDoc),
      filters
    );
  }
  if (kind === 'users') {
    return applyFilters(db.prepare(`SELECT * FROM users`).all().map(userRowToDoc), filters);
  }

  // JSON-backed collections: push equality filters into SQL where we can, so a
  // large ledger-adjacent collection is not fully materialised in Node.
  const clauses = [];
  const args = [collection];
  for (const f of filters) {
    if (f.op === '==') {
      clauses.push(`json_extract(data, '$.' || ?) = ?`);
      args.push(f.field, normaliseForSql(f.value));
    }
  }
  const sql =
    `SELECT data FROM docs WHERE collection = ?` +
    (clauses.length ? ` AND ${clauses.join(' AND ')}` : '');
  const rows = db.prepare(sql).all(...args);
  const docs = rows.map(r => JSON.parse(r.data));
  // Re-apply in JS to cover any operator SQL did not handle.
  return applyFilters(docs, filters.filter(f => f.op !== '=='));
}

function normaliseForSql(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null || value === undefined) return null;
  return value;
}

function applyFilters(docs, filters) {
  if (!filters || filters.length === 0) return docs;
  return docs.filter(doc =>
    filters.every(f => {
      const actual = doc?.[f.field];
      switch (f.op) {
        case '==':
          return actual === f.value;
        case '!=':
          return actual !== f.value;
        case '>':
          return actual > f.value;
        case '>=':
          return actual >= f.value;
        case '<':
          return actual < f.value;
        case '<=':
          return actual <= f.value;
        case 'in':
          return Array.isArray(f.value) && f.value.includes(actual);
        default:
          return true;
      }
    })
  );
}

export function getDocById(collection, id) {
  const kind = assertKnownCollection(collection);
  const db = getDb();

  if (kind === 'stocks') {
    return stockRowToDoc(db.prepare(`SELECT * FROM stocks WHERE id = ?`).get(id));
  }
  if (kind === 'movements') {
    return movementRowToDoc(db.prepare(`SELECT * FROM movements WHERE id = ?`).get(id));
  }
  if (kind === 'users') {
    return userRowToDoc(db.prepare(`SELECT * FROM users WHERE uid = ?`).get(id));
  }
  const row = db
    .prepare(`SELECT data FROM docs WHERE collection = ? AND id = ?`)
    .get(collection, id);
  return row ? JSON.parse(row.data) : null;
}

/* ------------------------------------------------------------------- writing */

/**
 * Creates or replaces a document.
 *
 * `stocks` is refused here on purpose: stock balances may only change through
 * the atomic operations in stock.js, so that every movement has a matching
 * ledger entry. Letting a client PUT a stock row would reintroduce exactly the
 * drift the ledger exists to prevent.
 */
export function setDocument(ctx, collection, id, data, { merge = false } = {}) {
  const kind = assertKnownCollection(collection);

  if (kind === 'stocks') {
    const err = new Error(
      'Stock balances cannot be written directly. Use a GRN, dispatch, transfer or stock adjustment ' +
        'so the change is recorded in the ledger.'
    );
    err.status = 403;
    throw err;
  }
  if (kind === 'movements') {
    const err = new Error(
      'Ledger entries cannot be written directly. They are produced by stock operations.'
    );
    err.status = 403;
    throw err;
  }
  if (kind === 'users') return setUserDocument(ctx, id, data, merge);

  const db = getDb();
  const docId = id || newId(collection.slice(0, 3));
  const existing = merge ? getDocById(collection, docId) : null;

  if (APPEND_ONLY.has(collection) && existing) {
    const err = new Error(`${collection} is append-only: existing entries cannot be modified.`);
    err.status = 403;
    throw err;
  }

  const payload = { ...(existing || {}), ...data, id: docId };
  db.prepare(
    `INSERT INTO docs (collection, id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(collection, id) DO UPDATE
         SET data = excluded.data, updated_at = excluded.updated_at`
  ).run(collection, docId, JSON.stringify(payload), new Date().toISOString());

  recordChange(collection, docId, 'set', payload, ctx.uid);
  return payload;
}

export function updateDocument(ctx, collection, id, data) {
  const existing = getDocById(collection, id);
  if (!existing) {
    const err = new Error(`Document ${collection}/${id} not found.`);
    err.status = 404;
    throw err;
  }
  return setDocument(ctx, collection, id, data, { merge: true });
}

export function deleteDocument(ctx, collection, id) {
  const kind = assertKnownCollection(collection);

  if (APPEND_ONLY.has(collection) || kind === 'movements') {
    const err = new Error(`${collection} is append-only: entries cannot be deleted.`);
    err.status = 403;
    throw err;
  }
  if (kind === 'stocks') {
    // Only an empty balance row may be removed, mirroring the Firestore rule.
    const row = getDb().prepare(`SELECT total_qty FROM stocks WHERE id = ?`).get(id);
    if (!row) return { deleted: false };
    if (Math.abs(row.total_qty) > 0.000001) {
      const err = new Error(
        `Stock row ${id} still holds ${row.total_qty} units and cannot be deleted. ` +
          `Adjust the balance to zero first so the ledger explains where the stock went.`
      );
      err.status = 409;
      throw err;
    }
    getDb().prepare(`DELETE FROM stocks WHERE id = ?`).run(id);
    recordChange('stocks', id, 'delete', null, ctx.uid);
    return { deleted: true };
  }
  if (kind === 'users') {
    getDb().prepare(`DELETE FROM users WHERE uid = ?`).run(id);
    recordChange('users', id, 'delete', null, ctx.uid);
    return { deleted: true };
  }

  getDb().prepare(`DELETE FROM docs WHERE collection = ? AND id = ?`).run(collection, id);
  recordChange(collection, id, 'delete', null, ctx.uid);
  return { deleted: true };
}

/* --------------------------------------------------------------------- users */

/**
 * Writes to the user directory.
 *
 * Role and status are Super Admin territory, and nobody may change their own —
 * that is what stopped the old Firestore rules from being a real boundary.
 * PINs never arrive through this path; they go through the auth endpoints.
 */
function setUserDocument(ctx, uid, data, merge) {
  const db = getDb();
  const target = uid || newId('usr');
  const existing = db.prepare(`SELECT * FROM users WHERE uid = ?`).get(target);
  const isSuperAdmin = ctx.role === 'Super Admin';
  const isSelf = ctx.uid === target;

  if (!isSuperAdmin && !isSelf) {
    const err = new Error('Only a Super Admin may modify another operator’s profile.');
    err.status = 403;
    throw err;
  }

  if (!existing) {
    if (!isSuperAdmin) {
      const err = new Error('Only a Super Admin may create operator accounts.');
      err.status = 403;
      throw err;
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (uid, name, email, username, role, warehouse_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      target,
      data.name || 'Operator',
      data.email ? String(data.email).toLowerCase() : null,
      data.username || null,
      data.role && ['Super Admin', 'Store Operator', 'Viewer'].includes(data.role)
        ? data.role
        : 'Viewer',
      data.warehouseId || null,
      data.status === 'Disabled' ? 'Disabled' : 'Active',
      now,
      now
    );
  } else {
    const nextRole = isSuperAdmin && data.role ? data.role : existing.role;
    const nextStatus = isSuperAdmin && data.status ? data.status : existing.status;

    if (isSelf && isSuperAdmin && nextStatus === 'Disabled') {
      const err = new Error('You cannot disable your own Super Admin account.');
      err.status = 409;
      throw err;
    }
    if (isSelf && isSuperAdmin && nextRole !== 'Super Admin') {
      const err = new Error('You cannot remove your own Super Admin role.');
      err.status = 409;
      throw err;
    }

    db.prepare(
      `UPDATE users
          SET name = ?, email = ?, username = ?, role = ?, warehouse_id = ?, status = ?, updated_at = ?
        WHERE uid = ?`
    ).run(
      merge ? data.name ?? existing.name : data.name || existing.name,
      data.email !== undefined ? (data.email ? String(data.email).toLowerCase() : null) : existing.email,
      data.username !== undefined ? data.username : existing.username,
      nextRole,
      data.warehouseId !== undefined ? data.warehouseId : existing.warehouse_id,
      nextStatus,
      new Date().toISOString(),
      target
    );

    // A disabled operator should lose access immediately, not at token expiry.
    if (nextStatus === 'Disabled') {
      db.prepare(`DELETE FROM sessions WHERE uid = ?`).run(target);
    }
  }

  const doc = userRowToDoc(db.prepare(`SELECT * FROM users WHERE uid = ?`).get(target));
  recordChange('users', target, 'set', doc, ctx.uid);
  return doc;
}

/* ------------------------------------------------------------------- batching */

/**
 * Applies a list of writes in one transaction, standing in for Firestore's
 * writeBatch. All or nothing.
 */
export function commitBatch(ctx, writes) {
  return getDb().transaction(() => {
    const results = [];
    for (const w of writes) {
      if (w.op === 'set') {
        results.push(setDocument(ctx, w.collection, w.id, w.data, { merge: !!w.merge }));
      } else if (w.op === 'update') {
        results.push(updateDocument(ctx, w.collection, w.id, w.data));
      } else if (w.op === 'delete') {
        results.push(deleteDocument(ctx, w.collection, w.id));
      } else {
        throw new Error(`Unknown batch operation: ${w.op}`);
      }
    }
    return results;
  })();
}

/** Full snapshot of every collection a client needs at startup. */
export function fullSnapshot(collections) {
  const out = {};
  for (const c of collections) {
    if (collectionKind(c)) out[c] = listDocs(c);
  }
  return out;
}
