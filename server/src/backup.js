#!/usr/bin/env node
/**
 * Database backup.
 *
 * Takes a consistent copy of the live database while the server keeps running
 * (SQLite's own online backup, not a file copy — copying a WAL database with
 * the file system can capture a torn state), then prunes old copies.
 *
 *   node src/backup.js                       # writes into ./backups
 *   node src/backup.js --out D:\\StockflowBackups
 *   node src/backup.js --keep 30
 *
 * A warehouse PC is a single point of failure, so put at least one copy on
 * something that is not that PC: a USB drive, a network share, or a cloud
 * folder that syncs. This script writes plain .db files, so any sync client
 * can pick them up.
 */

import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, statSync, unlinkSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same reasoning as db.js: anchored to the server folder so that the backup
// always finds the database the server is actually using.
const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const dbPath = process.env.STOCKFLOW_DB
  ? resolve(process.env.STOCKFLOW_DB)
  : resolve(SERVER_DIR, 'data', 'stockflow.db');

const outDir = resolve(arg('--out', process.env.STOCKFLOW_BACKUP_DIR || resolve(SERVER_DIR, 'backups')));
const keep = Number(arg('--keep', process.env.STOCKFLOW_BACKUP_KEEP || 30));

if (!existsSync(dbPath)) {
  console.error(`No database found at ${dbPath}. Nothing to back up.`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const target = join(outDir, `stockflow-${stamp}.db`);

const db = new Database(dbPath, { readonly: true });

try {
  await db.backup(target);
  const size = statSync(target).size;
  console.log(`Backup written: ${target} (${(size / 1024 / 1024).toFixed(2)} MB)`);

  // Verify the copy opens and its integrity check passes. A backup nobody has
  // ever opened is a guess, not a backup.
  const check = new Database(target, { readonly: true });
  const integrity = check.pragma('integrity_check', { simple: true });
  const stocks = check.prepare('SELECT COUNT(*) AS n FROM stocks').get().n;
  const movements = check.prepare('SELECT COUNT(*) AS n FROM movements').get().n;
  check.close();

  // Opening the copy leaves -wal/-shm sidecars beside it. They are empty and
  // harmless, but a backup folder should hold one file per backup so that
  // restoring is unambiguous.
  for (const suffix of ['-wal', '-shm']) {
    try {
      if (existsSync(target + suffix)) unlinkSync(target + suffix);
    } catch {
      /* leaving a stray sidecar is not worth failing the backup over */
    }
  }

  if (integrity !== 'ok') {
    console.error(`The backup failed its integrity check: ${integrity}`);
    process.exit(1);
  }
  console.log(`Verified: integrity ok, ${stocks} stock rows, ${movements} ledger entries.`);
} catch (err) {
  console.error('Backup failed:', err.message);
  process.exit(1);
} finally {
  db.close();
}

// Prune, keeping the newest `keep` copies.
try {
  const backups = readdirSync(outDir)
    .filter(f => /^stockflow-.*\.db$/.test(f))
    .map(f => ({ file: f, time: statSync(join(outDir, f)).mtimeMs }))
    .sort((a, b) => b.time - a.time);

  const stale = backups.slice(keep);
  for (const entry of stale) unlinkSync(join(outDir, entry.file));
  if (stale.length > 0) {
    console.log(`Removed ${stale.length} backup(s) older than the newest ${keep}.`);
  }
  console.log(`${Math.min(backups.length, keep)} backup(s) retained in ${outDir}.`);
} catch (err) {
  console.warn('Could not prune old backups:', err.message);
}
