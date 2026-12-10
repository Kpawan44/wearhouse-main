/**
 * Database layer.
 *
 * SQLite in WAL mode. For a warehouse LAN this is the right choice over a
 * client/server database: one file to back up, no separate service to keep
 * alive, and genuine ACID transactions with real CHECK constraints — which is
 * exactly what the Firestore version could not enforce.
 *
 * Writers are serialised by SQLite itself, so two terminals dispatching the
 * same SKU at the same instant cannot interleave and oversell.
 */

import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Anchored to the server folder rather than the working directory.
 *
 * Resolving against process.cwd() meant `npm run server` from the repo root
 * and `npm run init-admin` from server/ opened two different database files —
 * you would create an operator and then be told the account does not exist.
 */
const DEFAULT_DB_PATH = process.env.STOCKFLOW_DB
  ? resolve(process.env.STOCKFLOW_DB)
  : resolve(SERVER_DIR, 'data', 'stockflow.db');

/** Collections stored as JSON documents rather than typed columns. */
export const DOC_COLLECTIONS = new Set([
  'products',
  'warehouses',
  'suppliers',
  'customers',
  'inwards',
  'outwards',
  'transfers',
  'adjustments',
  'auditLogs',
  'notifications',
  'exceptions',
  'inventoryExceptions',
  'reconciliationReports',
  'settings'
]);

/** Collections that are append-only: no update, no delete, ever. */
export const APPEND_ONLY = new Set(['movements', 'auditLogs']);

let db;

export function getDb() {
  if (!db) throw new Error('Database not initialised. Call initDb() first.');
  return db;
}

export function initDb(dbPath = DEFAULT_DB_PATH) {
  mkdirSync(dirname(dbPath), { recursive: true });
  db = new Database(dbPath);

  // WAL lets readers continue while a write is in progress, which matters when
  // a dozen terminals are polling the ledger during a dispatch.
  db.pragma('journal_mode = WAL');
  // FULL rather than NORMAL: a warehouse PC loses power, and a stock ledger
  // that silently loses its last few transactions is worse than a slow commit.
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  // Wait rather than fail instantly when another terminal holds the write lock.
  db.pragma('busy_timeout = 10000');

  migrate();
  return db;
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- ------------------------------------------------------------------ users
    -- PINs are stored as a scrypt hash with a per-user salt. The plaintext
    -- never touches the database.
    CREATE TABLE IF NOT EXISTS users (
      uid          TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      email        TEXT,
      username     TEXT,
      role         TEXT NOT NULL CHECK (role IN ('Super Admin','Store Operator','Viewer')),
      warehouse_id TEXT,
      status       TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Disabled')),
      pin_hash     TEXT,
      pin_salt     TEXT,
      must_change_pin INTEGER NOT NULL DEFAULT 0,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
      ON users(lower(email)) WHERE email IS NOT NULL AND email <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username
      ON users(lower(username)) WHERE username IS NOT NULL AND username <> '';

    -- --------------------------------------------------------------- sessions
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      uid        TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      issued_at  INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      device     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);

    -- ----------------------------------------------------------------- stocks
    -- Typed columns, not JSON: these invariants are the whole point of moving
    -- off Firestore. A negative bucket or a total that disagrees with its parts
    -- is rejected by the database itself, whatever the application does.
    CREATE TABLE IF NOT EXISTS stocks (
      id             TEXT PRIMARY KEY,
      warehouse_id   TEXT NOT NULL,
      warehouse_name TEXT,
      item_code      TEXT NOT NULL,
      item_name      TEXT,
      barcode        TEXT,
      available_qty  REAL NOT NULL DEFAULT 0 CHECK (available_qty  >= 0),
      reserved_qty   REAL NOT NULL DEFAULT 0 CHECK (reserved_qty   >= 0),
      in_transit_qty REAL NOT NULL DEFAULT 0 CHECK (in_transit_qty >= 0),
      damaged_qty    REAL NOT NULL DEFAULT 0 CHECK (damaged_qty    >= 0),
      total_qty      REAL NOT NULL DEFAULT 0 CHECK (total_qty      >= 0),
      updated_at     TEXT NOT NULL,
      CHECK (abs(total_qty - (available_qty + reserved_qty + in_transit_qty + damaged_qty)) < 0.000001),
      UNIQUE (warehouse_id, item_code)
    );
    CREATE INDEX IF NOT EXISTS idx_stocks_item ON stocks(item_code);

    -- -------------------------------------------------------------- movements
    -- The stock ledger. Append-only; enforced by triggers below so that even a
    -- direct sqlite3 session cannot quietly rewrite history.
    CREATE TABLE IF NOT EXISTS movements (
      id               TEXT PRIMARY KEY,
      date             TEXT NOT NULL,
      time             TEXT,
      item_code        TEXT NOT NULL,
      item_name        TEXT,
      warehouse_id     TEXT NOT NULL,
      warehouse_name   TEXT,
      qty              REAL NOT NULL,
      transaction_type TEXT NOT NULL,
      reference_number TEXT,
      user             TEXT,
      remarks          TEXT,
      created_at       TEXT NOT NULL,
      seq              INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_movements_item ON movements(item_code, warehouse_id);
    CREATE INDEX IF NOT EXISTS idx_movements_ref  ON movements(reference_number);
    CREATE INDEX IF NOT EXISTS idx_movements_date ON movements(date);

    CREATE TRIGGER IF NOT EXISTS movements_no_update
      BEFORE UPDATE ON movements
      BEGIN SELECT RAISE(ABORT, 'movements is append-only: stock ledger entries cannot be modified'); END;
    CREATE TRIGGER IF NOT EXISTS movements_no_delete
      BEFORE DELETE ON movements
      BEGIN SELECT RAISE(ABORT, 'movements is append-only: stock ledger entries cannot be deleted'); END;

    -- ------------------------------------------------------- generic documents
    -- Everything the app treats as a loose document. Keeping these as JSON is
    -- what lets the existing 8,800-line client keep working unchanged.
    CREATE TABLE IF NOT EXISTS docs (
      collection TEXT NOT NULL,
      id         TEXT NOT NULL,
      data       TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (collection, id)
    );
    CREATE INDEX IF NOT EXISTS idx_docs_collection ON docs(collection);

    CREATE TRIGGER IF NOT EXISTS audit_logs_no_update
      BEFORE UPDATE ON docs WHEN OLD.collection = 'auditLogs'
      BEGIN SELECT RAISE(ABORT, 'auditLogs is append-only: entries cannot be modified'); END;
    CREATE TRIGGER IF NOT EXISTS audit_logs_no_delete
      BEFORE DELETE ON docs WHEN OLD.collection = 'auditLogs'
      BEGIN SELECT RAISE(ABORT, 'auditLogs is append-only: entries cannot be deleted'); END;

    -- ------------------------------------------------------------ idempotency
    -- A UNIQUE primary key is the claim. Unlike the Firestore version this
    -- needs no lease, no heartbeat and no stale-lock takeover: the database
    -- grants the key to exactly one caller.
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key          TEXT PRIMARY KEY,
      status       TEXT NOT NULL CHECK (status IN ('in_flight','completed','failed')),
      uid          TEXT,
      result       TEXT,
      error        TEXT,
      created_at   INTEGER NOT NULL,
      completed_at INTEGER
    );

    -- --------------------------------------------------------------- change log
    -- Every mutation appends here with a monotonic sequence number. Live
    -- terminals get pushed the entry over WebSocket; a terminal that was
    -- offline asks for everything after the last sequence it saw. That is how
    -- multi-user catch-up works without Firestore.
    CREATE TABLE IF NOT EXISTS change_log (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      collection TEXT NOT NULL,
      doc_id     TEXT NOT NULL,
      op         TEXT NOT NULL CHECK (op IN ('set','update','delete')),
      data       TEXT,
      uid        TEXT,
      at         INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_change_log_seq ON change_log(seq);

    -- ------------------------------------------------------------ auth attempts
    CREATE TABLE IF NOT EXISTS auth_attempts (
      identifier   TEXT PRIMARY KEY,
      count        INTEGER NOT NULL DEFAULT 0,
      last_attempt INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0
    );
  `);

  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES ('version', '1')
     ON CONFLICT(key) DO NOTHING`
  ).run();
}

/* ---------------------------------------------------------------- change log */

const insertChange = () =>
  getDb().prepare(
    `INSERT INTO change_log (collection, doc_id, op, data, uid, at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

/**
 * Records a mutation and returns its sequence number.
 * Must be called inside the same transaction as the mutation itself, so a
 * change is never announced for a write that later rolled back.
 */
export function recordChange(collection, docId, op, data, uid) {
  const info = insertChange().run(
    collection,
    docId,
    op,
    data === undefined || data === null ? null : JSON.stringify(data),
    uid || null,
    Date.now()
  );
  return info.lastInsertRowid;
}

export function changesSince(seq, limit = 5000) {
  return getDb()
    .prepare(
      `SELECT seq, collection, doc_id AS docId, op, data, at
         FROM change_log WHERE seq > ? ORDER BY seq ASC LIMIT ?`
    )
    .all(seq, limit)
    .map(row => ({ ...row, data: row.data ? JSON.parse(row.data) : null }));
}

export function currentSeq() {
  const row = getDb().prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM change_log`).get();
  return row.seq;
}

/**
 * Trims the change log, keeping the most recent entries. The log is a catch-up
 * buffer, not the record of truth — `movements` and `auditLogs` are that — so
 * pruning it is safe. A terminal offline for longer than the retained window
 * simply does a full reload instead of a delta.
 */
export function pruneChangeLog(keep = 200000) {
  const stmt = getDb().prepare(
    `DELETE FROM change_log WHERE seq <= (SELECT MAX(seq) - ? FROM change_log)`
  );
  return stmt.run(keep).changes;
}

/* ------------------------------------------------------------ doc conversion */

export function stockRowToDoc(row) {
  if (!row) return null;
  return {
    id: row.id,
    warehouseId: row.warehouse_id,
    warehouseName: row.warehouse_name || '',
    itemCode: row.item_code,
    itemName: row.item_name || '',
    barcode: row.barcode || '',
    availableQty: row.available_qty,
    reservedQty: row.reserved_qty,
    inTransitQty: row.in_transit_qty,
    damagedQty: row.damaged_qty,
    totalQty: row.total_qty
  };
}

export function movementRowToDoc(row) {
  if (!row) return null;
  return {
    id: row.id,
    date: row.date,
    time: row.time || '',
    itemCode: row.item_code,
    itemName: row.item_name || '',
    warehouseId: row.warehouse_id,
    warehouseName: row.warehouse_name || '',
    qty: row.qty,
    transactionType: row.transaction_type,
    referenceNumber: row.reference_number || '',
    user: row.user || '',
    remarks: row.remarks || ''
  };
}

export function userRowToDoc(row) {
  if (!row) return null;
  return {
    id: row.uid,
    uid: row.uid,
    name: row.name,
    email: row.email || '',
    username: row.username || '',
    role: row.role,
    warehouseId: row.warehouse_id || '',
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
    // pin_hash and pin_salt are deliberately never serialised to a client.
  };
}
