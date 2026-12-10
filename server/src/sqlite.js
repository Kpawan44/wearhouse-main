/**
 * SQLite access through Node's built-in `node:sqlite`.
 *
 * The server previously used better-sqlite3, a native addon. That turned out
 * to be the single most fragile thing about installing on a Windows PC:
 *
 *   - npm now blocks package install scripts by default, so the addon's
 *     binary was never built and the server died on startup with
 *     "Could not locate the bindings file".
 *   - Even unblocked, it needs a prebuilt binary matching the exact Node
 *     version, and there is none for a Node release newer than the package.
 *     The fallback is compiling from source, which demands Visual Studio
 *     build tools on a warehouse PC.
 *
 * Node ships SQLite itself, so there is nothing to build, nothing to download
 * and no install script to approve. `npm install` cannot fail this way again.
 *
 * This module presents the small slice of the better-sqlite3 API the server
 * used, so the rest of the code is unchanged.
 */

// node:sqlite prints an ExperimentalWarning on import. It is accurate but
// alarming in a warehouse console, and the feature is the one Node offers, so
// the notice is suppressed around the import rather than shown at every start.
const originalEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const text = typeof warning === 'string' ? warning : warning?.message || '';
  if (/SQLite is an experimental feature/i.test(text)) return undefined;
  return originalEmitWarning.call(process, warning, ...rest);
};

let DatabaseSync;
let sqliteBackup;
try {
  const mod = await import('node:sqlite');
  DatabaseSync = mod.DatabaseSync;
  sqliteBackup = mod.backup;
} catch (err) {
  process.emitWarning = originalEmitWarning;
  throw new Error(
    `This server needs Node 22.5 or newer, which includes SQLite built in. ` +
      `This is Node ${process.version}. Install the current LTS from https://nodejs.org and try again. ` +
      `(${err.message})`
  );
} finally {
  process.emitWarning = originalEmitWarning;
}

if (!DatabaseSync) {
  throw new Error(
    `Node ${process.version} has no built-in SQLite. Install Node 22.5 or newer from https://nodejs.org.`
  );
}

let savepointCounter = 0;

export default class Database {
  /**
   * @param {string} path  Database file.
   * @param {{ readonly?: boolean }} [options]
   */
  constructor(path, options = {}) {
    this.db = new DatabaseSync(path, {
      // better-sqlite3 spells this `readonly`; node:sqlite spells it `readOnly`.
      readOnly: Boolean(options.readonly ?? options.readOnly)
    });
    this.name = path;
    this.open = true;
    this.txDepth = 0;
  }

  /**
   * Runs a PRAGMA.
   *
   * An assignment such as `journal_mode = WAL` is executed; a query such as
   * `integrity_check` returns its rows, or its single value with
   * `{ simple: true }`, matching how better-sqlite3 behaved.
   */
  pragma(statement, { simple = false } = {}) {
    const sql = `PRAGMA ${statement}`;
    if (statement.includes('=')) {
      this.db.exec(sql);
      return undefined;
    }
    const rows = this.db.prepare(sql).all();
    if (simple) {
      const first = rows[0];
      return first ? Object.values(first)[0] : undefined;
    }
    return rows;
  }

  exec(sql) {
    this.db.exec(sql);
    return this;
  }

  prepare(sql) {
    return this.db.prepare(sql);
  }

  /**
   * Wraps a function so its statements commit together or not at all.
   *
   * Nested calls use savepoints, so an inner transaction rolling back does not
   * discard the outer one's work — the behaviour better-sqlite3 provided and
   * that the stock operations rely on.
   */
  transaction(fn) {
    const self = this;
    return function runInTransaction(...args) {
      const nested = self.txDepth > 0;
      const savepoint = `sp_${++savepointCounter}`;

      if (nested) self.db.exec(`SAVEPOINT ${savepoint}`);
      else self.db.exec('BEGIN');
      self.txDepth++;

      let result;
      try {
        result = fn.apply(this, args);
      } catch (err) {
        self.txDepth--;
        try {
          if (nested) self.db.exec(`ROLLBACK TO ${savepoint}`);
          else self.db.exec('ROLLBACK');
        } catch {
          // A rollback that itself fails must not mask the original error.
        }
        throw err;
      }

      // A transaction cannot span an await: the connection is synchronous, so
      // other work would interleave inside it. Fail loudly rather than commit
      // a half-finished operation.
      if (result && typeof result.then === 'function') {
        self.txDepth--;
        try {
          if (nested) self.db.exec(`ROLLBACK TO ${savepoint}`);
          else self.db.exec('ROLLBACK');
        } catch {
          /* see above */
        }
        throw new TypeError(
          'A transaction function must be synchronous. It returned a promise, which would ' +
            'leave the transaction open across an await.'
        );
      }

      self.txDepth--;
      if (nested) self.db.exec(`RELEASE ${savepoint}`);
      else self.db.exec('COMMIT');
      return result;
    };
  }

  /** Online backup to another file, consistent even while the server writes. */
  backup(destination) {
    return sqliteBackup(this.db, destination);
  }

  close() {
    if (this.open) {
      this.db.close();
      this.open = false;
    }
  }
}
