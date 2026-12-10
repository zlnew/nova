import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeTaskReports } from '../../src/reports/task.ts';
import { buildStatus } from '../../src/service/status.ts';
import type { BlobStore } from '../../src/store/blobs.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { transition } from '../../src/tasks/states.ts';
import { memoryLogger, serviceInfo, type MemoryLogger } from '../service/helpers.ts';
import { reportBox, reportDeps } from './helpers.ts';

/** A blob store that refuses every write, as a full or damaged store does; reads still work. */
function refusingStore(attempts: { count: number }, real: BlobStore): BlobStore {
  return {
    root: real.root,
    put: () => {
      attempts.count += 1;
      throw new Error('the blob store is full');
    },
    get: (digest) => real.get(digest),
    path: (digest) => real.path(digest),
  };
}

/** The report write of one task, over a store that cannot take the bytes. */
function failingDeps(box: ReturnType<typeof reportBox>, log: MemoryLogger, attempts: { count: number }) {
  const deps = reportDeps(box);
  if (deps.blobs === undefined) throw new Error('the sandbox has no blob store');
  return { ...deps, blobs: refusingStore(attempts, deps.blobs), log };
}

test('FR-501.1 a report that cannot be written is told to the owner once and not retried every cycle', async () => {
  const box = reportBox();
  try {
    const key = box.insertTask('COMPLETED', { reqIds: ['FR-101'] });
    const taskId = loadTask(box.db, key).id;
    const attempts = { count: 0 };

    const first = memoryLogger();
    assert.deepEqual(await writeTaskReports(failingDeps(box, first, attempts)), [], 'nothing was written');
    assert.equal(attempts.count, 1, 'one attempt');
    assert.deepEqual(
      first.entries.map((entry) => [entry.level, entry.event, entry.task]),
      [['error', 'task.report_failed', key]],
      'the failure is logged once',
    );
    assert.deepEqual(
      box.db.prepare('SELECT key FROM notices ORDER BY key').all().map((row) => String((row as Record<string, unknown>)['key'])),
      [`report.failed:${taskId}`],
      'the failure is recorded once, so it survives a restart',
    );

    // A restart is a fresh logger and a fresh store; the cycle finds nothing owed for the task.
    const second = memoryLogger();
    const again = memoryLogger();
    assert.deepEqual(await writeTaskReports(failingDeps(box, second, attempts)), []);
    assert.deepEqual(await writeTaskReports(failingDeps(box, again, attempts)), []);
    assert.equal(attempts.count, 1, 'the store is not asked again');
    assert.deepEqual([...second.entries], []);
    assert.deepEqual([...again.entries], []);

    // The record is the owner's: it is in the status the service answers, and it stays one row.
    const status = buildStatus(box.db, serviceInfo({ home: box.root }));
    assert.deepEqual(
      status.notices.map((notice) => notice.key),
      [`report.failed:${taskId}`],
      'the owner sees it in "nova status"',
    );
    assert.equal(
      box.db.prepare('SELECT COUNT(*) AS count FROM notices').get()?.['count'],
      1,
      'one notice, not one per cycle',
    );

    // The report is still missing, and the task's own record is untouched by the failure.
    assert.equal(box.db.prepare('SELECT COUNT(*) AS count FROM reports').get()?.['count'], 0);
    assert.equal(box.db.prepare('SELECT state FROM tasks WHERE key = ?').get(key)?.['state'], 'COMPLETED');
  } finally {
    box.close();
  }
});

test('FR-501.1 a task that moves again after a failed report gets one more attempt, and the notice goes when it is written', async () => {
  const box = reportBox();
  try {
    const key = box.insertTask('BLOCKED', { reqIds: ['FR-101'] });
    const taskId = loadTask(box.db, key).id;
    const attempts = { count: 0 };
    // The failure is recorded on the real clock, so the move that earns the second attempt is
    // stamped after it.
    const at = new Date(Date.now() + 60_000);
    assert.deepEqual(await writeTaskReports(failingDeps(box, memoryLogger(), attempts)), []);
    assert.deepEqual(await writeTaskReports(failingDeps(box, memoryLogger(), attempts)), [], 'not retried while nothing moved');
    assert.deepEqual(
      box.db
        .prepare('SELECT key FROM notices ORDER BY key')
        .all()
        .map((row) => String((row as Record<string, unknown>)['key'])),
      [`report.failed:${taskId}`],
      'the failure is recorded',
    );

    // The owner unblocks it and it fails its way back to BLOCKED, so it owes a report of where it
    // stands now: the store is tried once more, and the store holds.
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

    assert.deepEqual(await writeTaskReports(reportDeps(box)), [key], 'the later state is reported');
    assert.deepEqual(
      box.db.prepare('SELECT key FROM notices').all(),
      [],
      'a notice that no longer holds is not left behind',
    );
    assert.equal(
      box.db.prepare('SELECT COUNT(*) AS count FROM reports WHERE task_id = ?').get(taskId)?.['count'],
      1,
    );
  } finally {
    box.close();
  }
});
