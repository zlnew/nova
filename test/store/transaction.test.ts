import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { runMutation } from '../../src/core/transaction.ts';
import { openDatabase } from '../../src/store/db.ts';
import { AT, sandbox, type Sandbox } from './helpers.ts';

const INSERT_WORKSPACE = 'INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)';

function count(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS count FROM workspaces').get() as Record<string, unknown>;
  return Number(row.count);
}

describe('core/transaction', () => {
  let box: Sandbox;
  let db: DatabaseSync;

  before(() => {
    box = sandbox();
    db = openDatabase(box.path('nova.db'));
  });

  after(() => {
    try {
      db.close();
    } finally {
      box.dispose();
    }
  });

  it('commits the work of a normal mutation', () => {
    const value = runMutation(db, false, (tx) => {
      tx.prepare(INSERT_WORKSPACE).run('01JMUTATIONCOMMIT00000001', 'commit', '/tmp/commit', AT);
      return 'committed';
    });
    assert.equal(value, 'committed');
    assert.equal(count(db), 1);
  });

  it('rolls the work back but still returns its value in a dry run', () => {
    const value = runMutation(db, true, (tx) => {
      tx.prepare(INSERT_WORKSPACE).run('01JMUTATIONDRYRUN00000001', 'dry-run', '/tmp/dry-run', AT);
      return 'would-have-written';
    });
    assert.equal(value, 'would-have-written');
    assert.equal(count(db), 1);
  });

  it('rethrows a failure from a normal mutation and keeps nothing', () => {
    const boom = new Error('boom');
    assert.throws(
      () =>
        runMutation(db, false, (tx) => {
          tx.prepare(INSERT_WORKSPACE).run('01JMUTATIONBOOM0000000001', 'boom', '/tmp/boom', AT);
          throw boom;
        }),
      (error: unknown) => error === boom,
    );
    assert.equal(count(db), 1);
  });

  it('rolls back and rethrows a failure from a dry run', () => {
    const boom = new Error('dry boom');
    assert.throws(
      () =>
        runMutation(db, true, (tx) => {
          tx.prepare(INSERT_WORKSPACE).run('01JMUTATIONDRYBOOM000001', 'dry-boom', '/tmp/dry-boom', AT);
          throw boom;
        }),
      (error: unknown) => error === boom,
    );
    assert.equal(count(db), 1);
  });
});
