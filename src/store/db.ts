/**
 * SQLite access.
 *
 * Uses the built-in `node:sqlite` driver: no native addon, no install scripts.
 * A connection opens in WAL mode with `foreign_keys` on and a busy timeout, and
 * every schema upgrade runs inside one transaction.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovaError, toNovaError } from './errors.ts';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from './migrations.ts';

/** Pragmas every connection sets; asserted by the store tests. */
export const PRAGMA_SETTINGS = {
  journal_mode: 'WAL',
  synchronous: 'NORMAL',
  foreign_keys: 'ON',
  busy_timeout: 5000,
  // Without it, REPLACE deletes the old row without firing the append-only triggers.
  recursive_triggers: 'ON',
} as const;

/** Transaction nesting depth per connection; only the outer level is a real transaction. */
const transactionDepth = new WeakMap<DatabaseSync, number>();

export interface MigrationResult {
  /** Versions applied by this call, ascending. Empty when already current. */
  applied: number[];
  /** Schema version after the call. */
  version: number;
}

/** True while `withTx` holds a transaction (or savepoint) on this connection. */
export function isInTransaction(db: DatabaseSync): boolean {
  return (transactionDepth.get(db) ?? 0) > 0;
}

/** Highest applied migration recorded in `schema_migrations`; 0 when the table is absent. */
export function readSchemaVersion(db: DatabaseSync): number {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (table === undefined) return 0;
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
    | { version: number | bigint | null }
    | undefined;
  return Number(row?.version ?? 0);
}

/** Opens (creating if needed) a database, applies pragmas, then pending migrations. */
export function openDatabase(file: string): DatabaseSync {
  try {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      applyPragmas(db);
      migrate(db);
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  } catch (error) {
    throw toNovaError(error);
  }
}

function applyPragmas(db: DatabaseSync): void {
  // busy_timeout first, so journal_mode = WAL retries instead of failing under contention.
  db.exec(`PRAGMA busy_timeout = ${PRAGMA_SETTINGS.busy_timeout};`);
  db.exec(`PRAGMA journal_mode = ${PRAGMA_SETTINGS.journal_mode};`);
  db.exec(`PRAGMA synchronous = ${PRAGMA_SETTINGS.synchronous};`);
  db.exec(`PRAGMA foreign_keys = ${PRAGMA_SETTINGS.foreign_keys};`);
  db.exec(`PRAGMA recursive_triggers = ${PRAGMA_SETTINGS.recursive_triggers};`);
}

function assertKnownVersion(version: number): void {
  if (version > LATEST_SCHEMA_VERSION) {
    throw new NovaError(
      'INTERNAL',
      `Database schema version ${version} is newer than this binary supports (${LATEST_SCHEMA_VERSION}).`,
      { hint: 'Upgrade nova before opening this database.' },
    );
  }
}

/**
 * Applies every migration newer than the recorded schema version.
 *
 * A database written by a newer binary is never touched: the caller gets exit
 * code 1 and a hint to upgrade.
 *
 * A migration that rebuilds a referenced table needs foreign keys off while it runs, because
 * the old table is dropped and a new one takes its name; SQLite cannot hold a transaction and a
 * change to that setting at once, so it is turned off around the transaction and every reference
 * is checked inside it before the commit, and it is turned on again afterwards, whatever it was
 * before: every connection this module opens holds foreign keys on.
 */
export function migrate(db: DatabaseSync): MigrationResult {
  const current = readSchemaVersion(db);
  assertKnownVersion(current);

  const pending = MIGRATIONS.filter((migration) => migration.version > current);
  if (pending.length === 0) return { applied: [], version: current };

  const rebuilds = pending.some((migration) => migration.rebuild === true);
  if (rebuilds) {
    if (isInTransaction(db)) {
      throw new NovaError(
        'INTERNAL',
        'A schema migration that rebuilds a table cannot run inside a transaction.',
        { hint: 'Open the database before starting any transaction, as the service does.' },
      );
    }
    db.exec('PRAGMA foreign_keys = OFF;');
  }

  try {
    return withTx(db, (tx) => {
      const liveVersion = readSchemaVersion(tx);
      assertKnownVersion(liveVersion);

      const applied: number[] = [];
      for (const migration of MIGRATIONS) {
        if (migration.version <= liveVersion) continue;
        tx.exec(migration.sql);
        const at = new Date().toISOString();
        tx.prepare('INSERT INTO schema_migrations (version, name, applied_at, created_at) VALUES (?, ?, ?, ?)').run(
          migration.version,
          migration.name,
          at,
          at,
        );
        applied.push(migration.version);
      }

      if (rebuilds) assertReferencesIntact(tx);
      return { applied, version: readSchemaVersion(tx) };
    });
  } finally {
    if (rebuilds) db.exec('PRAGMA foreign_keys = ON;');
  }
}

/** Refuses a migration that left a row pointing at a record that is no longer there. */
function assertReferencesIntact(db: DatabaseSync): void {
  const violations = db.prepare('PRAGMA foreign_key_check').all();
  if (violations.length === 0) return;
  const first = violations[0] as Record<string, unknown>;
  throw new NovaError(
    'INTERNAL',
    `A schema migration left a reference from ${String(first['table'])} to ${String(first['parent'])} unresolved.`,
    { hint: 'The database was not changed; restore it from a backup and try again.' },
  );
}

/**
 * Runs `fn` inside `BEGIN IMMEDIATE ... COMMIT`, rolling back on any throw.
 *
 * Nested calls become savepoints, so an inner failure can be caught without
 * discarding the caller's already-written work.
 */
export function withTx<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T): T {
  const depth = transactionDepth.get(db) ?? 0;

  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    transactionDepth.set(db, 1);
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already be closed by SQLite; the original error wins.
      }
      throw error;
    } finally {
      transactionDepth.delete(db);
    }
  }

  const savepoint = `nova_sp_${depth}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  transactionDepth.set(db, depth + 1);
  try {
    const result = fn(db);
    db.exec(`RELEASE ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      // The savepoint is already gone; the original error wins.
    }
    throw error;
  } finally {
    transactionDepth.set(db, depth);
  }
}
