/**
 * The disclosure that follows a run: it has a deadline of its own, and the pool's stop ends it.
 *
 * The verdict is written before it starts, so a step that gives up here loses nothing — the next
 * cycle discloses what this one did not. What it may not do is hold a worker slot for the length
 * of a pause GitHub asked for, or outlive the service that is stopping.
 */
import type { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONTENT_INTERVAL_MS, createLimiter, MIN_PAUSE_MS, type LimiterClock } from '../../src/publish/limiter.ts';
import { createRunPool, type RunPool } from '../../src/runner/queue.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import type { TaskRow } from '../../src/tasks/store.ts';
import { submitTask } from '../../src/tasks/submit.ts';
import { waitFor } from '../process/helpers.ts';
import { publishBox, publishClock, type PublishBox } from '../publish/helpers.ts';
import { memoryLogger, type MemoryLogger } from '../service/helpers.ts';
import { commitIn, layoutOfBox } from '../submit/helpers.ts';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A clock whose spacing waits end at once and whose longer waits are held open.
 *
 * The limiter's own second between writes costs nothing here, while a pause GitHub asked for
 * lasts until something ends it — which is what a stop has to be able to do.
 */
function heldClock(start: number): LimiterClock & { readonly waits: number[] } {
  const waits: number[] = [];
  return {
    now: () => start,
    waits,
    sleep: (ms, signal) => {
      waits.push(ms);
      if (ms <= CONTENT_INTERVAL_MS) return Promise.resolve();
      return new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
}

/** The repository whose check waits for this test, so a run can be held inside its gates. */
function gated(box: PublishBox): { readonly release: () => void } {
  const gate = join(mkdtempSync(join(tmpdir(), 'nova-after-run-')), 'go');
  box.box.approveConfig({
    checks: {
      unit: { run: `while [ ! -f ${gate} ]; do sleep 0.05; done; test -f src/ok.txt`, timeout_seconds: 60, proves: 'the work adds its file', report: 'none' },
    },
    profiles: {
      standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
  return { release: () => writeFileSync(gate, '') };
}

/** Claims a fresh task, commits on top of its source branch, submits it, and leaves the run queued. */
async function submit(box: PublishBox): Promise<TaskRow> {
  const task = await box.box.create();
  box.git(['fetch', '--quiet', 'origin']);
  box.git(['checkout', '--quiet', '-B', task.source, `origin/${task.source}`]);
  const lease = claimTask(box.db, { key: task.key, agent: 'claude', fallback_agent: 'nova', route: 'mcp', env: box.box.env });
  const commit = commitIn(box.box, { 'src/ok.txt': 'ok\n' });
  await submitTask(box.db, {
    key: task.key,
    lease_id: lease.lease_id,
    commit,
    summary: 'the work',
    route: 'mcp',
    env: box.box.env,
    layout: layoutOfBox(box.box),
    git: box.box.git,
  });
  return task;
}

/** The pool the service would run, with the clock this test controls. */
function poolOf(box: PublishBox, clock: LimiterClock): { readonly pool: RunPool; readonly log: MemoryLogger } {
  const log = memoryLogger();
  const pool = createRunPool({
    db: box.db,
    log,
    layout: box.layout,
    blobs: box.blobs,
    env: box.env,
    parallel: 1,
    decisions: box.box.env,
    publish: box.deps({ clock, limiter: createLimiter(clock), now: () => new Date(clock.now()) }),
  });
  return { pool, log };
}

/** How many statuses GitHub has taken, which is how a test knows the disclosure before a run is done. */
function postedStatuses(db: DatabaseSync): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM statuses WHERE outcome = 'posted'").get() as Record<string, unknown> | undefined;
  return Number(row?.['count'] ?? 0);
}

test('NFR-09.2 the disclosure after a run spends no wait longer than the time it has', async () => {
  const box = await publishBox();
  const gate = gated(box);
  const clock = publishClock();
  const { pool, log } = poolOf(box, clock);
  try {
    await submit(box);
    pool.start();
    // The run is held inside its check, so the two statuses before it are the last ones posted.
    await waitFor(() => postedStatuses(box.db) === 2, 20_000, 'the disclosure before the run');
    // A secondary-limit refusal that names no wait: the limiter's own minute, which is longer
    // than the whole step may take.
    box.fake.fail({ match: '/statuses/', status: 403, times: 1 });
    gate.release();

    await waitFor(() => log.entries.some((entry) => entry.event === 'pr.status_failed'), 20_000, 'the refused disclosure');
    const failed = log.entries.filter((entry) => entry.event === 'pr.status_failed').at(-1);
    assert.match(String(failed?.cause), /outlast/, 'the step gave up at its deadline');
    assert.deepEqual(
      clock.sleeps.filter((ms) => ms >= MIN_PAUSE_MS),
      [],
      `the step spent a wait longer than it has: ${JSON.stringify(clock.sleeps)}`,
    );
  } finally {
    await Promise.race([pool.stop(), delay(2_000)]);
    await box.close();
  }
});

test('NFR-09.2 a stop ends the disclosure after a run at once, not at the end of the pause', async () => {
  const box = await publishBox();
  const gate = gated(box);
  const clock = heldClock(Date.now());
  const { pool, log } = poolOf(box, clock);
  try {
    await submit(box);
    pool.start();
    await waitFor(() => postedStatuses(box.db) === 2, 20_000, 'the disclosure before the run');
    // A pause of five seconds, which is inside the time the step has: only a signal can end it.
    box.fake.fail({ match: '/statuses/', status: 403, headers: { 'retry-after': '5' }, times: 1 });
    gate.release();

    await waitFor(() => clock.waits.includes(5_000), 20_000, 'the disclosure to wait out the pause');
    const stopped = await Promise.race([pool.stop().then(() => true), delay(5_000).then(() => false)]);
    assert.equal(stopped, true, 'the stop waited out the pause GitHub asked for instead of ending it');
    const failed = log.entries.filter((entry) => entry.event === 'pr.status_failed').at(-1);
    assert.match(String(failed?.cause), /stopped/, 'the wait was the stop that ended it');
  } finally {
    await Promise.race([pool.stop(), delay(2_000)]);
    await box.close();
  }
});
