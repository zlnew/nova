import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import {
  PRAGMA_SETTINGS,
  isInTransaction,
  migrate,
  openDatabase,
  readSchemaVersion,
  withTx,
} from '../../src/store/db.ts';
import { isNovaError } from '../../src/store/errors.ts';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from '../../src/store/migrations.ts';
import { AT, sandbox, type Sandbox } from './helpers.ts';

const INSERT_WORKSPACE = 'INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)';

function count(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as Record<string, unknown>;
  return Number(row.count);
}

function pragmaValue(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  assert.ok(row, `PRAGMA ${name} returned no row`);
  return Object.values(row)[0];
}

describe('store/db', () => {
  let box: Sandbox;
  let dbPath = '';
  let db: DatabaseSync;

  before(() => {
    box = sandbox();
    dbPath = box.path('nova.db');
    db = openDatabase(dbPath);
  });

  after(() => {
    try {
      db.close();
    } finally {
      box.dispose();
    }
  });

  it('opens in WAL mode with the documented pragmas', () => {
    assert.equal(String(pragmaValue(db, 'journal_mode')).toLowerCase(), 'wal');
    assert.equal(Number(pragmaValue(db, 'synchronous')), 1, 'synchronous = NORMAL');
    assert.equal(Number(pragmaValue(db, 'foreign_keys')), 1);
    assert.equal(Number(pragmaValue(db, 'busy_timeout')), 5000);
    assert.deepEqual(PRAGMA_SETTINGS, {
      journal_mode: 'WAL',
      synchronous: 'NORMAL',
      foreign_keys: 'ON',
      busy_timeout: 5000,
      recursive_triggers: 'ON',
    });
    assert.equal(Number(pragmaValue(db, 'recursive_triggers')), 1);
  });

  it('creates the state directory when it is missing', () => {
    const nested = openDatabase(box.path('deep', 'nested', 'nova.db'));
    try {
      assert.equal(readSchemaVersion(nested), LATEST_SCHEMA_VERSION);
    } finally {
      nested.close();
    }
  });

  it('records the applied migration once with an ISO timestamp', () => {
    const rows = db
      .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
      .all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, MIGRATIONS.length);
    assert.equal(rows[0]?.version, 1);
    assert.equal(rows[0]?.name, '0001_init');
    assert.equal(rows[rows.length - 1]?.version, LATEST_SCHEMA_VERSION);
    const appliedAt = String(rows[0]?.applied_at);
    assert.equal(new Date(appliedAt).toISOString(), appliedAt);
    assert.equal(readSchemaVersion(db), LATEST_SCHEMA_VERSION);
  });

  it('is idempotent when the same file is opened twice', () => {
    const second = openDatabase(dbPath);
    try {
      assert.equal(count(second, 'schema_migrations'), MIGRATIONS.length);
      assert.equal(readSchemaVersion(second), LATEST_SCHEMA_VERSION);
    } finally {
      second.close();
    }
  });

  it('migrate() is a no-op on a current database', () => {
    assert.deepEqual(migrate(db), { applied: [], version: LATEST_SCHEMA_VERSION });
  });

  it('commits a write transaction and reports the transaction state', () => {
    assert.equal(isInTransaction(db), false);
    const result = withTx(db, (tx) => {
      assert.equal(isInTransaction(tx), true);
      tx.prepare(INSERT_WORKSPACE).run('01JWORKSPACECOMMIT00000001', 'commit-ws', '/tmp/commit-ws', AT);
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.equal(isInTransaction(db), false);
    assert.equal(count(db, 'workspaces'), 1);
  });

  it('rolls a failing transaction back and rethrows the original error', () => {
    const boom = new Error('boom');
    assert.throws(
      () =>
        withTx(db, (tx) => {
          tx.prepare(INSERT_WORKSPACE).run('01JWORKSPACEROLLBACK000001', 'rollback-ws', '/tmp/rollback-ws', AT);
          throw boom;
        }),
      (error: unknown) => error === boom,
    );
    assert.equal(isInTransaction(db), false);
    assert.equal(count(db, 'workspaces'), 1);
  });

  it('nests transactions with savepoints so an inner failure keeps the outer work', () => {
    withTx(db, (tx) => {
      tx.prepare(INSERT_WORKSPACE).run('01JWORKSPACEOUTER00000001', 'outer-ws', '/tmp/outer-ws', AT);
      assert.throws(() =>
        withTx(tx, (inner) => {
          inner.prepare(INSERT_WORKSPACE).run('01JWORKSPACEINNER00000001', 'inner-ws', '/tmp/inner-ws', AT);
          throw new Error('inner boom');
        }),
      );
      assert.equal(isInTransaction(tx), true, 'outer transaction still open');
    });
    assert.equal(count(db, 'workspaces'), 2);
    const inner = db.prepare('SELECT COUNT(*) AS count FROM workspaces WHERE name = ?').get('inner-ws') as Record<
      string,
      unknown
    >;
    assert.equal(Number(inner.count), 0);
  });

  it('refuses a database written by a newer binary', () => {
    const futurePath = box.path('future', 'nova.db');
    const future = openDatabase(futurePath);
    future
      .prepare('INSERT INTO schema_migrations (version, name, applied_at, created_at) VALUES (?, ?, ?, ?)')
      .run(99, '0099_future', AT, AT);
    future.close();

    assert.throws(
      () => openDatabase(futurePath),
      (error: unknown) => {
        assert.ok(isNovaError(error), 'expected a NovaError');
        assert.equal(error.code, 'INTERNAL');
        assert.equal(error.exitCode, 1);
        assert.match(error.message, /newer/i);
        assert.match(error.hint ?? '', /upgrade/i);
        return true;
      },
    );
  });
});
