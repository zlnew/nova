import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeTaskReports, type ReportDeps } from '../../src/reports/task.ts';
import type { BlobStore } from '../../src/store/blobs.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { transition } from '../../src/tasks/states.ts';
import { memoryLogger } from '../service/helpers.ts';
import { reportBox, reportDeps } from './helpers.ts';

type Box = ReturnType<typeof reportBox>;

const MINUTE = 60_000;

/** The report deps on a clock the test holds, over a store that takes or refuses the bytes. */
function depsAt(box: Box, at: Date, attempts?: { count: number }): ReportDeps {
  const deps = { ...reportDeps(box), now: () => at, log: memoryLogger() };
  const real = deps.blobs;
  if (real === undefined) throw new Error('the sandbox has no blob store');
  if (attempts === undefined) return deps;
  const refusing: BlobStore = {
    root: real.root,
    put: () => {
      attempts.count += 1;
      throw new Error('the blob store is full');
    },
    get: (digest) => real.get(digest),
    path: (digest) => real.path(digest),
  };
  return { ...deps, blobs: refusing };
}

/** The owner unblocks the task and it fails its way back to BLOCKED. */
function moveAgain(box: Box, key: string, at: Date): void {
  const steps = [
    ['READY', 'owner'],
    ['IN_PROGRESS', 'agent'],
    ['SUBMITTED', 'agent'],
    ['VERIFYING', 'service'],
    ['BLOCKED', 'service'],
  ] as const;
  for (const [to, by] of steps) {
    transition(box.db, { key, to, by, actor: by === 'owner' ? 'owner' : 'service', route: 'terminal', now: at });
  }
}

test('FR-501.1 a second failure after the task moved is not retried every cycle', async () => {
  const box = reportBox();
  try {
    const key = box.insertTask('BLOCKED', { reqIds: ['FR-101'] });
    const start = Date.now();
    const attempts = { count: 0 };
    await writeTaskReports(depsAt(box, new Date(start), attempts));
    moveAgain(box, key, new Date(start + MINUTE));
    await writeTaskReports(depsAt(box, new Date(start + 2 * MINUTE), attempts));
    assert.equal(attempts.count, 2, 'the later state is tried once');

    await writeTaskReports(depsAt(box, new Date(start + 3 * MINUTE), attempts));
    await writeTaskReports(depsAt(box, new Date(start + 4 * MINUTE), attempts));
    assert.equal(attempts.count, 2, 'and not again on the next cycles');
  } finally {
    box.close();
  }
});

test('FR-501.1 a completed task whose report failed gets it an hour later, once the store holds', async () => {
  const box = reportBox();
  try {
    const key = box.insertTask('COMPLETED', { reqIds: ['FR-101'] });
    const start = Date.now();
    const attempts = { count: 0 };
    await writeTaskReports(depsAt(box, new Date(start), attempts));
    await writeTaskReports(depsAt(box, new Date(start + 61 * MINUTE), attempts));
    assert.equal(attempts.count, 2, 'tried again after an hour');
    await writeTaskReports(depsAt(box, new Date(start + 62 * MINUTE), attempts));
    assert.equal(attempts.count, 2, 'the failed retry starts a new hour');

    assert.deepEqual(await writeTaskReports(depsAt(box, new Date(start + 122 * MINUTE))), [key]);
    assert.deepEqual(box.db.prepare('SELECT key FROM notices').all(), []);
  } finally {
    box.close();
  }
});

test('FR-501.1 a rewritten report leaves the earlier one named, so its bytes are not strays', async () => {
  const box = reportBox();
  try {
    const key = box.insertTask('BLOCKED', { reqIds: ['FR-101'] });
    const taskId = loadTask(box.db, key).id;
    const start = Date.now();
    await writeTaskReports(depsAt(box, new Date(start)));
    const named = (): string[] =>
      box.db
        .prepare('SELECT md_blob FROM reports WHERE task_id = ? ORDER BY created_at, rowid')
        .all(taskId)
        .map((row) => String((row as Record<string, unknown>)['md_blob']));
    const first = named();
    assert.equal(first.length, 1);

    moveAgain(box, key, new Date(start + MINUTE));
    await writeTaskReports(depsAt(box, new Date(start + 2 * MINUTE)));
    const both = named();
    assert.equal(both.length, 2, 'the report as it stood is kept');
    assert.equal(both[0], first[0]);
    assert.notEqual(both[1], first[0]);
  } finally {
    box.close();
  }
});
