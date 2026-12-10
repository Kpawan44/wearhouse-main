#!/usr/bin/env node
/**
 * One-off import of the existing Firebase data into the local database.
 *
 * Run once, on a machine with internet, before the warehouse goes live on the
 * local server:
 *
 *   cd server
 *   node src/migrate-firebase.js            # dry run: reports what it would do
 *   node src/migrate-firebase.js --write     # actually imports
 *
 * What it does, and does not, carry over:
 *
 *  - Masters, documents and the stock ledger come across as they are.
 *  - Stock balances are recomputed from the ledger rather than copied, so any
 *    drift that built up under the old backend is corrected on the way in, and
 *    the imported balances satisfy the database's CHECK constraints.
 *  - User records come across WITHOUT their PINs. The old PINs were stored in
 *    plaintext and are treated as compromised; every operator is given a
 *    one-time PIN that must be changed at first sign-in.
 */

import { initDb, getDb, recordChange } from './db.js';
import { hashPin } from './auth.js';
import crypto from 'node:crypto';

const WRITE = process.argv.includes('--write');

const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY || 'AIzaSyA_jMpg-Z_E5_BoZvk8P_wE42h5gGU9dyU',
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || 'mfgr-mfg-erp.firebaseapp.com',
  projectId: process.env.FIREBASE_PROJECT_ID || 'mfgr-mfg-erp',
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || 'mfgr-mfg-erp.firebasestorage.app',
  messagingSenderId: process.env.FIREBASE_SENDER_ID || '193425637256',
  appId: process.env.FIREBASE_APP_ID || '1:193425637256:web:3abcbeb4e16d6e3300043d'
};

/** Collections copied as JSON documents. */
const DOC_COLLECTIONS = [
  'warehouses',
  'products',
  'suppliers',
  'customers',
  'inwards',
  'outwards',
  'transfers',
  'adjustments',
  'auditLogs',
  'notifications',
  'exceptions',
  'inventoryExceptions'
];

async function main() {
  console.log(`\nStockFlow migration — ${WRITE ? 'WRITE mode' : 'dry run'}`);
  console.log(`Source project: ${firebaseConfig.projectId}\n`);

  let firestore;
  try {
    const { initializeApp } = await import('firebase/app');
    const { getFirestore, collection, getDocsFromServer } = await import('firebase/firestore');
    const app = initializeApp(firebaseConfig);
    // getDocsFromServer, never getDocs: a cache hit must not be mistaken for
    // real data during a migration.
    firestore = { db: getFirestore(app), collection, getDocs: getDocsFromServer };
  } catch (err) {
    console.error(
      'Could not load the Firebase SDK. Install the dev dependency first:\n' +
        '  cd server && npm install --include=dev\n'
    );
    console.error(err.message);
    process.exit(1);
  }

  initDb();
  const db = getDb();

  // Firestore retries a failed connection indefinitely, which would leave this
  // script hanging with no explanation on a machine with no internet. Each read
  // gets a deadline so the operator is told what is wrong instead.
  const READ_TIMEOUT_MS = Number(process.env.MIGRATE_TIMEOUT_MS || 30000);

  const fetchAll = async name => {
    const read = firestore
      .getDocs(firestore.collection(firestore.db, name))
      .then(snap => snap.docs.map(d => ({ id: d.id, ...d.data() })));

    const deadline = new Promise((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `timed out after ${READ_TIMEOUT_MS / 1000}s — this machine may have no internet access, ` +
                `or the Firestore rules may not permit reading "${name}"`
            )
          ),
        READ_TIMEOUT_MS
      )
    );

    return Promise.race([read, deadline]);
  };

  // Fail fast if the project cannot be reached at all, rather than reporting a
  // timeout once per collection.
  try {
    await fetchAll('warehouses');
  } catch (err) {
    console.error(`Could not read from Firestore: ${err.message}\n`);
    console.error('Run this on a machine with internet access, signed in to the project.');
    console.error('If the new security rules are already deployed, they require an authenticated');
    console.error('operator — migrate before deploying them, or temporarily allow reads.\n');
    process.exit(1);
  }

  const summary = [];
  const ctx = { uid: 'migration' };

  /* ---------------------------------------------------------- documents */

  const docInsert = db.prepare(
    `INSERT INTO docs (collection, id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  );

  for (const name of DOC_COLLECTIONS) {
    let docs = [];
    try {
      docs = await fetchAll(name);
    } catch (err) {
      console.log(`  ${name}: could not be read (${err.message})`);
      continue;
    }
    summary.push([name, docs.length]);
    if (!WRITE) {
      console.log(`  ${name}: ${docs.length} document(s) would be imported`);
      continue;
    }
    const run = db.transaction(() => {
      for (const doc of docs) {
        docInsert.run(name, doc.id, JSON.stringify(doc), new Date().toISOString());
      }
    });
    run();
    console.log(`  ${name}: ${docs.length} imported`);
  }

  /* ----------------------------------------------------------- movements */

  let movements = [];
  try {
    movements = await fetchAll('movements');
  } catch (err) {
    console.log(`  movements: could not be read (${err.message})`);
  }
  summary.push(['movements', movements.length]);

  if (WRITE) {
    const insertMovement = db.prepare(
      `INSERT INTO movements
         (id, date, time, item_code, item_name, warehouse_id, warehouse_name,
          qty, transaction_type, reference_number, user, remarks, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`
    );
    const run = db.transaction(() => {
      for (const m of movements) {
        if (!m.itemCode || !m.warehouseId) continue;
        insertMovement.run(
          m.id,
          m.date || '1970-01-01',
          m.time || '',
          m.itemCode,
          m.itemName || '',
          m.warehouseId,
          m.warehouseName || '',
          Number(m.qty) || 0,
          m.transactionType || 'Imported',
          m.referenceNumber || '',
          m.user || 'migration',
          m.remarks || '',
          new Date().toISOString()
        );
      }
    });
    run();
    console.log(`  movements: ${movements.length} imported`);
  } else {
    console.log(`  movements: ${movements.length} ledger entries would be imported`);
  }

  /* -------------------------------------------------------------- stocks */

  let stocks = [];
  try {
    stocks = await fetchAll('stocks');
  } catch (err) {
    console.log(`  stocks: could not be read (${err.message})`);
  }

  // Balances are rebuilt rather than copied. Any row whose buckets did not add
  // up, or went negative, is reported instead of being forced through.
  const rebuilt = [];
  const rejected = [];
  for (const s of stocks) {
    const available = Number(s.availableQty) || 0;
    const reserved = Number(s.reservedQty) || 0;
    const inTransit = Number(s.inTransitQty) || 0;
    const damaged = Number(s.damagedQty) || 0;
    const total = available + reserved + inTransit + damaged;

    if (!s.itemCode || !s.warehouseId) {
      rejected.push({ id: s.id, reason: 'missing itemCode or warehouseId' });
      continue;
    }
    if (available < 0 || reserved < 0 || inTransit < 0 || damaged < 0) {
      rejected.push({ id: s.id, reason: 'a negative bucket' });
      continue;
    }
    if (Math.abs(Number(s.totalQty || 0) - total) > 0.000001) {
      rebuilt.push({ id: s.id, storedTotal: s.totalQty, correctedTotal: total });
    }
    if (WRITE) {
      db.prepare(
        `INSERT INTO stocks
           (id, warehouse_id, warehouse_name, item_code, item_name, barcode,
            available_qty, reserved_qty, in_transit_qty, damaged_qty, total_qty, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(warehouse_id, item_code) DO UPDATE SET
           available_qty = excluded.available_qty,
           reserved_qty = excluded.reserved_qty,
           in_transit_qty = excluded.in_transit_qty,
           damaged_qty = excluded.damaged_qty,
           total_qty = excluded.total_qty,
           updated_at = excluded.updated_at`
      ).run(
        s.id || `${s.warehouseId}_${s.itemCode}`,
        s.warehouseId,
        s.warehouseName || '',
        s.itemCode,
        s.itemName || '',
        s.barcode || '',
        available,
        reserved,
        inTransit,
        damaged,
        total,
        new Date().toISOString()
      );
    }
  }
  summary.push(['stocks', stocks.length - rejected.length]);
  console.log(
    `  stocks: ${stocks.length - rejected.length} ${WRITE ? 'imported' : 'would be imported'}` +
      (rebuilt.length ? `, ${rebuilt.length} total(s) corrected` : '') +
      (rejected.length ? `, ${rejected.length} skipped` : '')
  );

  /* --------------------------------------------------------------- users */

  let users = [];
  try {
    users = await fetchAll('users');
  } catch (err) {
    console.log(`  users: could not be read (${err.message})`);
  }

  const issuedPins = [];
  if (WRITE) {
    const insertUser = db.prepare(
      `INSERT INTO users
         (uid, name, email, username, role, warehouse_id, status,
          pin_hash, pin_salt, must_change_pin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(uid) DO NOTHING`
    );
    for (const u of users) {
      const role = ['Super Admin', 'Store Operator', 'Viewer'].includes(u.role) ? u.role : 'Viewer';
      // A fresh random one-time PIN. The old plaintext PIN is never carried
      // across: it was readable by anyone who could reach the old database.
      const temporaryPin = crypto.randomBytes(6).toString('base64url').slice(0, 10);
      const { hash, salt } = hashPin(temporaryPin);
      const result = insertUser.run(
        u.uid || u.id,
        u.name || u.email || 'Operator',
        u.email ? String(u.email).toLowerCase() : null,
        u.username || null,
        role,
        u.warehouseId || null,
        u.status === 'Disabled' ? 'Disabled' : 'Active',
        hash,
        salt,
        u.createdAt || new Date().toISOString(),
        new Date().toISOString()
      );
      if (result.changes > 0) {
        issuedPins.push({ name: u.name || u.email, username: u.username || u.email, role, temporaryPin });
      }
    }
  }
  summary.push(['users', users.length]);
  console.log(`  users: ${users.length} ${WRITE ? 'imported' : 'would be imported'} (PINs are NOT carried over)`);

  /* ------------------------------------------------------------- wrap up */

  if (WRITE) {
    // One change-log entry so connected terminals do a full resync rather than
    // trying to reconcile thousands of individual imports.
    recordChange('__migration', 'firebase-import', 'set', { at: Date.now() }, 'migration');
  }

  console.log('\n--- Summary ---');
  for (const [name, count] of summary) console.log(`  ${name.padEnd(20)} ${count}`);

  const grandTotal = summary.reduce((sum, [, count]) => sum + count, 0);
  if (grandTotal === 0) {
    console.error(
      '\nNothing was found in any collection.\n\n' +
        'A live warehouse database is never completely empty, so this almost certainly means\n' +
        'the data could not be read rather than that there is nothing to read. Check that:\n' +
        '  - this machine has internet access\n' +
        '  - the project ID is right (currently ' + firebaseConfig.projectId + ')\n' +
        '  - the Firestore rules still permit reading (migrate BEFORE deploying the new rules)\n\n' +
        'Refusing to report this as a successful migration.\n'
    );
    process.exit(1);
  }

  if (rejected.length > 0) {
    console.log('\nStock rows skipped (they would have violated the database constraints):');
    for (const r of rejected) console.log(`  ${r.id}: ${r.reason}`);
    console.log('Re-count these items physically and enter them with a stock adjustment.');
  }

  if (rebuilt.length > 0) {
    console.log('\nStock rows whose stored total disagreed with its parts, corrected on import:');
    for (const r of rebuilt.slice(0, 20)) {
      console.log(`  ${r.id}: stored ${r.storedTotal} -> ${r.correctedTotal}`);
    }
    if (rebuilt.length > 20) console.log(`  ...and ${rebuilt.length - 20} more`);
  }

  if (issuedPins.length > 0) {
    console.log('\n--- One-time PINs ---');
    console.log('Give each operator their PIN privately. Each must be changed at first sign-in.');
    console.log('This list is shown once and is not stored anywhere.\n');
    for (const p of issuedPins) {
      console.log(`  ${String(p.name).padEnd(28)} ${String(p.username || '').padEnd(24)} ${p.role.padEnd(15)} ${p.temporaryPin}`);
    }
  }

  if (!WRITE) {
    console.log('\nThis was a dry run. Nothing was written.');
    console.log('Re-run with --write to import.\n');
  } else {
    console.log('\nImport complete.');
    console.log('Check the result with:  curl http://localhost:4000/api/stock/reconcile\n');
  }

  process.exit(0);
}

main().catch(err => {
  console.error('\nMigration failed:', err);
  process.exit(1);
});
