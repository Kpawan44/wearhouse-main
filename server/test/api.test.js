/**
 * End-to-end tests against a live server instance.
 *
 * Run with: npm test   (from the server/ directory)
 *
 * These exercise the guarantees that motivated moving off Firestore: no
 * overselling under concurrency, an append-only ledger, server-enforced roles,
 * and exactly-once posting under replay.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 4111;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
let dataDir;

const ADMIN_PIN = 'wh-admin-2026';
const OPERATOR_PIN = 'operator-2026';
const VIEWER_PIN = 'viewer-2026';

let adminToken;
let operatorToken;
let viewerToken;

async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* some responses have no body */
  }
  return { status: res.status, body: json };
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'stockflow-test-'));
  child = spawn(process.execPath, ['src/index.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      STOCKFLOW_DB: join(dataDir, 'test.db'),
      STOCKFLOW_WEB_ROOT: join(dataDir, 'no-web')
    },
    stdio: 'ignore'
  });

  // Wait for the port to answer.
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 100));
  }

  // First Super Admin, then two lesser roles.
  const boot = await api('/api/auth/bootstrap', {
    method: 'POST',
    body: { name: 'Warehouse Admin', username: 'admin', pin: ADMIN_PIN, warehouseId: 'WH-MUM' }
  });
  assert.equal(boot.status, 200, JSON.stringify(boot.body));

  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', pin: ADMIN_PIN }
  });
  adminToken = login.body.token;

  await api('/api/users', {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'Store Operator', username: 'operator', role: 'Store Operator',
      warehouseId: 'WH-MUM', pin: OPERATOR_PIN
    }
  });
  await api('/api/users', {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'Read Only', username: 'viewer', role: 'Viewer',
      warehouseId: 'WH-MUM', pin: VIEWER_PIN
    }
  });

  operatorToken = (
    await api('/api/auth/login', { method: 'POST', body: { username: 'operator', pin: OPERATOR_PIN } })
  ).body.token;
  viewerToken = (
    await api('/api/auth/login', { method: 'POST', body: { username: 'viewer', pin: VIEWER_PIN } })
  ).body.token;

  // Masters used by the stock tests.
  await api('/api/collections/warehouses/WH-MUM', {
    method: 'PUT', token: adminToken,
    body: { data: { code: 'WH-MUM', name: 'Central Warehouse', status: 'Active', isPrimary: true } }
  });
  await api('/api/collections/warehouses/WH-DEL', {
    method: 'PUT', token: adminToken,
    body: { data: { code: 'WH-DEL', name: 'Delhi Hub', status: 'Active' } }
  });
  await api('/api/collections/products/SKU-1', {
    method: 'PUT', token: adminToken,
    body: { data: { itemCode: 'SKU-1', name: 'Hex Screw M6', barcode: 'BAR-1', unit: 'Pcs' } }
  });
});

after(() => {
  child?.kill();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/* ------------------------------------------------------------------ auth */

test('bootstrap cannot be used twice', async () => {
  const res = await api('/api/auth/bootstrap', {
    method: 'POST',
    body: { name: 'Intruder', username: 'intruder', pin: 'another-pin-1' }
  });
  assert.equal(res.status, 409);
});

test('a wrong PIN is rejected', async () => {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', pin: 'not-the-pin' }
  });
  assert.equal(res.status, 401);
});

test('an unknown user and a wrong PIN are indistinguishable', async () => {
  const unknown = await api('/api/auth/login', {
    method: 'POST', body: { username: 'nobody-here', pin: 'whatever' }
  });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body.error, 'Invalid username or PIN.');
});

test('trivial PINs are refused', async () => {
  const res = await api('/api/users', {
    method: 'POST', token: adminToken,
    body: { name: 'Weak', username: 'weak', role: 'Viewer', pin: '123456' }
  });
  assert.equal(res.status, 500);
  assert.match(res.body.error, /too common/i);
});

test('requests without a token are refused', async () => {
  const res = await api('/api/collections/products');
  assert.equal(res.status, 401);
});

/* ------------------------------------------------------------------ roles */

test('a Viewer cannot post stock', async () => {
  const res = await api('/api/stock/inward', {
    method: 'POST', token: viewerToken,
    body: {
      inward: {
        grnNumber: 'GRN-X', itemCode: 'SKU-1', itemName: 'Hex Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse', qty: 10
      }
    }
  });
  assert.equal(res.status, 403);
});

test('a Viewer cannot write master data', async () => {
  const res = await api('/api/collections/products/SKU-EVIL', {
    method: 'PUT', token: viewerToken, body: { data: { itemCode: 'SKU-EVIL' } }
  });
  assert.equal(res.status, 403);
});

test('a Viewer cannot grant itself a higher role', async () => {
  const res = await api('/api/collections/users/some-uid', {
    method: 'PUT', token: viewerToken, body: { data: { role: 'Super Admin' } }
  });
  assert.equal(res.status, 403);
});

/* ------------------------------------------------------------ stock basics */

test('a GRN raises available stock', async () => {
  const res = await api('/api/stock/inward', {
    method: 'POST', token: operatorToken,
    body: {
      idempotencyKey: 'INWARD_GRN-1001_SKU-1_L1',
      barcode: 'BAR-1',
      inward: {
        grnNumber: 'GRN-1001', date: '2026-12-10', supplierId: 'SPL-1', supplierName: 'Acme',
        invoiceNumber: 'INV-1', itemCode: 'SKU-1', itemName: 'Hex Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse', qty: 100,
        batchNumber: 'B1', rate: 10, gst: 18, remarks: ''
      }
    }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const stock = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(stock.body.doc.availableQty, 100);
  assert.equal(stock.body.doc.totalQty, 100);
});

test('replaying a GRN with the same idempotency key does not double-post', async () => {
  const again = await api('/api/stock/inward', {
    method: 'POST', token: operatorToken,
    body: {
      idempotencyKey: 'INWARD_GRN-1001_SKU-1_L1',
      barcode: 'BAR-1',
      inward: {
        grnNumber: 'GRN-1001', itemCode: 'SKU-1', itemName: 'Hex Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse', qty: 100
      }
    }
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);

  const stock = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(stock.body.doc.availableQty, 100, 'quantity must not have doubled');
});

test('two lines of one voucher with the same SKU both post', async () => {
  for (const line of ['L1', 'L2']) {
    const res = await api('/api/stock/outward', {
      method: 'POST', token: operatorToken,
      body: {
        idempotencyKey: `OUTWARD_DSP-1_SKU-1_${line}`,
        barcode: 'BAR-1',
        outward: {
          dispatchNumber: 'DSP-1', date: '2026-12-10', customerId: 'C1', customerName: 'Reliance',
          itemCode: 'SKU-1', itemName: 'Hex Screw M6', warehouseId: 'WH-MUM',
          warehouseName: 'Central Warehouse', qty: 5, lineId: line,
          vehicleNumber: 'V1', driverName: 'D', transportName: 'T', remarks: ''
        }
      }
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  const stock = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(stock.body.doc.availableQty, 90, 'both lines of 5 must have been deducted');
});

test('a dispatch beyond available stock is refused', async () => {
  const res = await api('/api/stock/outward', {
    method: 'POST', token: operatorToken,
    body: {
      barcode: 'BAR-1',
      outward: {
        dispatchNumber: 'DSP-OVER', itemCode: 'SKU-1', itemName: 'Hex Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse', qty: 1000
      }
    }
  });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /Insufficient available stock/);

  const stock = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(stock.body.doc.availableQty, 90, 'a refused dispatch must not change stock');
});

/* ----------------------------------------------------------- concurrency */

test('concurrent dispatches cannot oversell', async () => {
  // 90 on hand. Twelve simultaneous requests for 10 each want 120.
  // Exactly nine must succeed and the rest must be refused.
  const attempts = Array.from({ length: 12 }, (_, i) =>
    api('/api/stock/outward', {
      method: 'POST', token: operatorToken,
      body: {
        idempotencyKey: `OUTWARD_RACE_SKU-1_${i}`,
        barcode: 'BAR-1',
        outward: {
          dispatchNumber: `DSP-RACE-${i}`, itemCode: 'SKU-1', itemName: 'Hex Screw M6',
          warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse', qty: 10
        }
      }
    })
  );

  const results = await Promise.all(attempts);
  const ok = results.filter(r => r.status === 200).length;
  const refused = results.filter(r => r.status === 409).length;

  assert.equal(ok, 9, `expected exactly 9 successes, got ${ok}`);
  assert.equal(refused, 3, `expected exactly 3 refusals, got ${refused}`);

  const stock = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(stock.body.doc.availableQty, 0, 'stock must land exactly at zero, never negative');
});

/* ------------------------------------------------------------- transfers */

test('a transfer moves stock through in-transit and records a shortage', async () => {
  // Restock the source first.
  await api('/api/stock/inward', {
    method: 'POST', token: operatorToken,
    body: {
      idempotencyKey: 'INWARD_GRN-2000_SKU-1_L1', barcode: 'BAR-1',
      inward: {
        grnNumber: 'GRN-2000', itemCode: 'SKU-1', itemName: 'Hex Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse', qty: 50
      }
    }
  });

  await api('/api/collections/transfers/TRF-1', {
    method: 'PUT', token: operatorToken,
    body: {
      data: {
        transferNumber: 'TRF-1', status: 'Approved',
        sourceWarehouseId: 'WH-MUM', sourceWarehouseName: 'Central Warehouse',
        destWarehouseId: 'WH-DEL', destWarehouseName: 'Delhi Hub',
        items: [{ itemCode: 'SKU-1', itemName: 'Hex Screw M6', qty: 30 }]
      }
    }
  });

  const dispatched = await api('/api/stock/transfer-status', {
    method: 'POST', token: operatorToken,
    body: { id: 'TRF-1', nextStatus: 'Dispatched', productBarcodes: { 'SKU-1': 'BAR-1' } }
  });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));

  let source = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(source.body.doc.availableQty, 20, 'dispatched units leave availability');
  assert.equal(source.body.doc.inTransitQty, 30, 'dispatched units sit in transit');
  assert.equal(source.body.doc.totalQty, 50, 'the total is unchanged while in transit');

  // 28 of 30 arrive: 2 short.
  const received = await api('/api/stock/transfer-status', {
    method: 'POST', token: operatorToken,
    body: {
      id: 'TRF-1', nextStatus: 'Received',
      productBarcodes: { 'SKU-1': 'BAR-1' },
      receiptDetails: {
        items: [{ itemCode: 'SKU-1', itemName: 'Hex Screw M6', qty: 30, receivedQty: 28, shortQty: 2, shortReason: 'Damaged in transit' }],
        receivingRemarks: 'Two pieces missing.'
      }
    }
  });
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(received.body.totalShortQty, 2);

  source = await api('/api/collections/stocks/WH-MUM_SKU-1', { token: operatorToken });
  assert.equal(source.body.doc.inTransitQty, 0, 'in-transit must be fully released');
  assert.equal(source.body.doc.availableQty, 20);

  const dest = await api('/api/collections/stocks/WH-DEL_SKU-1', { token: operatorToken });
  assert.equal(dest.body.doc.availableQty, 28, 'destination is credited with what arrived');

  const movements = await api('/api/collections/movements?where=referenceNumber,==,TRF-1', {
    token: operatorToken
  });
  const types = movements.body.docs.map(m => m.transactionType).sort();
  assert.deepEqual(types, ['Transfer In', 'Transfer Out', 'Transfer Shortage']);
});

test('receiving more than was dispatched is refused', async () => {
  await api('/api/collections/transfers/TRF-2', {
    method: 'PUT', token: operatorToken,
    body: {
      data: {
        transferNumber: 'TRF-2', status: 'Approved',
        sourceWarehouseId: 'WH-MUM', sourceWarehouseName: 'Central Warehouse',
        destWarehouseId: 'WH-DEL', destWarehouseName: 'Delhi Hub',
        items: [{ itemCode: 'SKU-1', itemName: 'Hex Screw M6', qty: 5 }]
      }
    }
  });
  await api('/api/stock/transfer-status', {
    method: 'POST', token: operatorToken,
    body: { id: 'TRF-2', nextStatus: 'Dispatched', productBarcodes: { 'SKU-1': 'BAR-1' } }
  });

  const res = await api('/api/stock/transfer-status', {
    method: 'POST', token: operatorToken,
    body: {
      id: 'TRF-2', nextStatus: 'Received',
      receiptDetails: { items: [{ itemCode: 'SKU-1', qty: 5, receivedQty: 500 }] }
    }
  });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /exceeds dispatched quantity/);
});

/* ------------------------------------------------------- ledger immutability */

test('the stock ledger cannot be rewritten or deleted', async () => {
  const movements = await api('/api/collections/movements', { token: operatorToken });
  const target = movements.body.docs[0];
  assert.ok(target, 'expected at least one ledger entry');

  const patched = await api(`/api/collections/movements/${target.id}`, {
    method: 'PATCH', token: adminToken, body: { data: { qty: 999999 } }
  });
  assert.equal(patched.status, 403);

  const deleted = await api(`/api/collections/movements/${target.id}`, {
    method: 'DELETE', token: adminToken
  });
  assert.equal(deleted.status, 403);
});

test('stock balances cannot be written directly', async () => {
  const res = await api('/api/collections/stocks/WH-MUM_SKU-1', {
    method: 'PUT', token: adminToken,
    body: { data: { availableQty: 999999, totalQty: 999999, itemCode: 'SKU-1', warehouseId: 'WH-MUM' } }
  });
  assert.equal(res.status, 403);
  assert.match(res.body.error, /ledger/i);
});

test('audit entries cannot be altered', async () => {
  const logs = await api('/api/collections/auditLogs', { token: adminToken });
  const entry = logs.body.docs[0];
  assert.ok(entry, 'expected audit entries to exist');
  const res = await api(`/api/collections/auditLogs/${entry.id}`, {
    method: 'PATCH', token: adminToken, body: { data: { user: 'somebody else' } }
  });
  assert.equal(res.status, 403);
});

/* --------------------------------------------------------- reconciliation */

test('stock balances agree with the ledger', async () => {
  const res = await api('/api/stock/reconcile', { token: adminToken });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.discrepancies, [], 'ledger and balances must agree');
  assert.ok(res.body.checked > 0);
});

/* ------------------------------------------------------------------- sync */

test('changes feed lets a reconnecting terminal catch up', async () => {
  const before = await api('/api/auth/me', { token: operatorToken });
  const seqBefore = before.body.seq;

  await api('/api/collections/customers/CUST-SYNC', {
    method: 'PUT', token: operatorToken,
    body: { data: { name: 'Sync Test Customer', phone: '+91 90000 00000' } }
  });

  const changes = await api(`/api/sync/changes?since=${seqBefore}`, { token: operatorToken });
  assert.equal(changes.status, 200);
  const hit = changes.body.changes.find(c => c.docId === 'CUST-SYNC');
  assert.ok(hit, 'the new customer must appear in the change feed');
  assert.equal(hit.collection, 'customers');
  assert.equal(hit.data.name, 'Sync Test Customer');
});

test('a disabled operator loses access immediately', async () => {
  const created = await api('/api/users', {
    method: 'POST', token: adminToken,
    body: { name: 'Temp Staff', username: 'temp', role: 'Store Operator', pin: 'temp-pin-2026' }
  });
  const uid = created.body.uid;
  const token = (
    await api('/api/auth/login', { method: 'POST', body: { username: 'temp', pin: 'temp-pin-2026' } })
  ).body.token;

  assert.equal((await api('/api/auth/me', { token })).status, 200);

  await api(`/api/collections/users/${uid}`, {
    method: 'PUT', token: adminToken, body: { data: { status: 'Disabled' }, merge: true }
  });

  assert.equal((await api('/api/auth/me', { token })).status, 401, 'session must stop working at once');
});
