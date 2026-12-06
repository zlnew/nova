import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRunPool, type RunPool, type RunPoolOptions } from '../../src/runner/queue.ts';
import type { StateLayout } from '../../src/service/home.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { waitFor } from '../process/helpers.ts';
import { memoryLogger, type MemoryLogger } from '../service/helpers.ts';
import { layoutOfBox, submitWork } from '../submit/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import type { SubmittedTask } from '../submit/helpers.ts';

/** A connection whose statements matching `fail` throw, as a store that cannot write does. */
function damaged(db: DatabaseSync, fail: (sql: string) => boolean): DatabaseSync {
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      if (property === 'prepare') {
        return (sql: string): unknown => {
          if (fail(sql)) throw new Error('the store refused the statement');
          return target.prepare(sql);
        };
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  }) as DatabaseSync;
}

function poolOf(box: TaskSandbox, log: MemoryLogger, options: { db?: DatabaseSync; layout?: StateLayout } = {}): RunPool {
  return createRunPool({
    db: options.db ?? box.db,
    log,
    layout: options.layout ?? layoutOfBox(box),
    blobs: createBlobStore(box.blobsRoot),
    env: box.git.env,
    parallel: 1,
    decisions: box.env,
  } satisfies RunPoolOptions);
}

/** The one run the submission queued. */
function onlyRun(box: TaskSandbox): Record<string, unknown> {
  const row = box.db.prepare('SELECT * FROM runs ORDER BY rowid DESC LIMIT 1').get();
  assert.ok(row !== undefined, 'a run was queued');
  return row as Record<string, unknown>;
}

function runState(box: TaskSandbox): unknown {
  return onlyRun(box)['state'];
}

/** Starts a pool, waits for the run to settle, and stops it again. */
async function settled(box: TaskSandbox, submitted: SubmittedTask, pool: RunPool): Promise<void> {
  pool.start();
  try {
    await waitFor(
      () => {
        const state = runState(box);
        return state !== 'queued' && state !== 'running';
      },
      30_000,
      `the run of ${submitted.task.key} to settle`,
    );
  } finally {
    await pool.stop();
  }
}

test('a run whose verification throws is settled, and its task is not left VERIFYING', async () => {
  const box = taskSandbox();
  try {
    const submitted = await submitWork(box);
    // The run folder cannot be made, so the run throws before it reaches a merge result.
    const blocked = join(box.root, 'not-a-directory');
    writeFileSync(blocked, 'x\n');
    const log = memoryLogger();

    await settled(box, submitted, poolOf(box, log, { layout: { ...layoutOfBox(box), runs: blocked } }));

    assert.equal(runState(box), 'interrupted');
    assert.equal(loadTask(box.db, submitted.task.key).state, 'SUBMITTED', 'the task is free for the next run');
    assert.equal(
      log.entries.filter((entry) => entry.event === 'run.failed').length,
      1,
      'the problem is still logged',
    );
  } finally {
    box.close();
  }
});

test('a run whose evidence cannot be written is settled, and its task is not left VERIFYING', async () => {
  const box = taskSandbox();
  try {
    const submitted = await submitWork(box);
    const log = memoryLogger();
    const db = damaged(box.db, (sql) => sql.includes('INSERT INTO evidence'));

    await settled(box, submitted, poolOf(box, log, { db }));

    assert.equal(runState(box), 'interrupted');
    assert.equal(loadTask(box.db, submitted.task.key).state, 'SUBMITTED');
    assert.equal(
      log.entries.filter((entry) => entry.event === 'run.settle_failed').length,
      1,
      'the problem is still logged',
    );
    assert.equal(
      box.db.prepare('SELECT COUNT(*) AS count FROM evidence').get()?.['count'],
      0,
      'a run whose evidence did not land records no verdict',
    );
  } finally {
    box.close();
  }
});

test('a fallback that fails too is logged, and the pool keeps working', async () => {
  const box = taskSandbox();
  try {
    const submitted = await submitWork(box);
    const log = memoryLogger();
    const db = damaged(
      box.db,
      (sql) => sql.includes('INSERT INTO evidence') || sql.includes("SET state = 'interrupted'"),
    );

    const pool = poolOf(box, log, { db });
    pool.start();
    try {
      await waitFor(
        () => log.entries.some((entry) => entry.event === 'run.settle_failed'),
        30_000,
        'the run to fail to settle',
      );
      await waitFor(
        () => log.entries.some((entry) => entry.event === 'run.abandon_failed'),
        30_000,
        'the fallback to be logged',
      );
      // The worker is still taking work: the pool was not taken down by the failing write.
      assert.equal(runState(box), 'running', 'the run a broken store could not settle is left for a restart');
    } finally {
      await pool.stop();
    }
    assert.equal(loadTask(box.db, submitted.task.key).state, 'VERIFYING');
  } finally {
    box.close();
  }
});
