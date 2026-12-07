/**
 * The cycle a merged pull request meets.
 *
 * A pull request lands — Nova's queue made the merge, or the owner did it on GitHub — and the
 * cycle that comes after it has two things to do in one order: recognise the landing, then decide
 * whether anything still needs verifying. A merged pull request has nothing left to verify, so a
 * cycle that verified first would re-queue the change it had just landed and turn the status of
 * its head pending again.
 *
 * The tests below run the service's own cycle: the rows the box wrote are copied into the state
 * directory, and the service is started on it with a short interval.
 */
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { VERSION } from '../../src/cli/version.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import { openDatabase } from '../../src/store/db.ts';
import { call } from '../fake/call.ts';
import type { PublishBox } from '../publish/helpers.ts';
import { waitFor } from '../process/helpers.ts';
import { newestStatus, prRow, runRow } from '../stale/helpers.ts';
import { mergingBox, verifiedWork } from './helpers.ts';

/** How often the service under test looks at the world. */
const POLL_MS = 300;

/** A long enough wait for the cycles below, on a loaded machine. */
const CYCLE_TIMEOUT_MS = 30_000;

/** The statuses of one commit, in the order they were posted. */
function statesOf(box: PublishBox, sha: string): readonly string[] {
  return (box.repo.statuses.get(sha) ?? []).map((status) => status.state);
}

/**
 * Copies the box's rows and the bytes its config was approved in into the state directory, and
 * runs `work` against the store the service is writing.
 */
async function withServiceOn(box: PublishBox, work: (db: DatabaseSync) => Promise<void>): Promise<void> {
  mkdirSync(box.layout.home, { recursive: true, mode: 0o700 });
  cpSync(box.box.blobsRoot, box.layout.blobs, { recursive: true });
  box.db.exec(`VACUUM INTO '${box.layout.database.replaceAll("'", "''")}'`);
  chmodSync(box.layout.home, 0o700);
  let service: RunningService | undefined;
  let db: DatabaseSync | undefined;
  try {
    service = await startService({ version: VERSION, layout: box.layout, env: box.env, pollIntervalMs: POLL_MS });
    db = openDatabase(box.layout.database);
    await work(db);
  } finally {
    db?.close();
    if (service !== undefined) await service.close();
  }
}

/** One row of the store the service is writing, or undefined. */
function row(db: DatabaseSync, sql: string, ...params: string[]): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
}

/** How many runs the store holds for one pull request. */
function runCount(db: DatabaseSync, prId: string): number {
  return Number(row(db, 'SELECT COUNT(*) AS total FROM runs WHERE pr_id = ?', prId)?.['total'] ?? 0);
}

/** The state and landing of one task. */
function taskOf(db: DatabaseSync, taskId: string): { state: string; landing: string | null } {
  const found = row(db, 'SELECT state, landing FROM tasks WHERE id = ?', taskId);
  const landing = found?.['landing'];
  return {
    state: String(found?.['state'] ?? ''),
    landing: landing === null || landing === undefined ? null : String(landing),
  };
}

test('a merge Nova made is recognised before anything is verified again', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    const prId = String(prRow(box.db, work.task.id)['id']);
    const sha = runRow(box.db, work.claimed.run.id).published ?? work.commit;
    assert.equal(newestStatus(box, sha)?.state, 'success', 'the status before the merge');
    const before = statesOf(box, sha);

    await withServiceOn(box, async (db) => {
      await waitFor(
        () => row(db, 'SELECT state FROM merge_queue WHERE pr_id = ?', prId)?.['state'] === 'done',
        CYCLE_TIMEOUT_MS,
        'the merge the rule names Nova for',
      );
      await waitFor(() => taskOf(db, work.task.id).state === 'COMPLETED', CYCLE_TIMEOUT_MS, 'the landing to complete the task');

      // Two more cycles: a merged pull request has nothing left that a cycle could verify.
      await new Promise((resolve) => setTimeout(resolve, 3 * POLL_MS));

      assert.equal(taskOf(db, work.task.id).state, 'COMPLETED');
      assert.equal(taskOf(db, work.task.id).landing, 'verified');
      assert.equal(row(db, 'SELECT verdict FROM landings WHERE pr_id = ?', prId)?.['verdict'], 'verified');
      assert.equal(runCount(db, prId), 1, 'no second run was queued for the merged pull request');
    });

    assert.equal(
      statesOf(box, sha)
        .slice(before.length)
        .includes('pending'),
      false,
      'the status of the merged head was never turned pending again',
    );
  } finally {
    await box.close();
  }
});

test('a merge the owner made is recognised before anything is verified again', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const prId = String(prRow(box.db, work.task.id)['id']);
    const sha = runRow(box.db, work.claimed.run.id).published ?? work.commit;
    const number = box.repo.pulls[0]?.number;
    assert.ok(number !== undefined, 'the pull request was opened');
    assert.equal(newestStatus(box, sha)?.state, 'success', 'the status before the merge');
    const before = statesOf(box, sha);

    // The owner merges on GitHub, which is where a merge by anybody but Nova is made.
    const token = [...box.fake.state.accounts.keys()][0] ?? '';
    const merged = await call(box.fake, `/repos/acme/app/pulls/${String(number)}/merge`, {
      method: 'PUT',
      token,
      body: { sha, merge_method: 'merge' },
    });
    assert.equal(merged.status, 200, merged.text);
    assert.equal(box.repo.pulls[0]?.merged, true);

    await withServiceOn(box, async (db) => {
      await waitFor(
        () => taskOf(db, work.task.id).state === 'COMPLETED',
        CYCLE_TIMEOUT_MS,
        'the landing the owner made to complete the task',
      );

      // A cycle that verified before it recognised the landing would have queued a run and put
      // pending on the head; one that recognises first has nothing left to verify.
      await new Promise((resolve) => setTimeout(resolve, 3 * POLL_MS));

      assert.equal(taskOf(db, work.task.id).landing, 'verified');
      assert.equal(row(db, 'SELECT verdict FROM landings WHERE pr_id = ?', prId)?.['verdict'], 'verified');
      assert.equal(runCount(db, prId), 1, 'no run was queued for the merged pull request');
    });

    assert.equal(
      statesOf(box, sha)
        .slice(before.length)
        .includes('pending'),
      false,
      'the status of the merged head was never turned pending again',
    );
  } finally {
    await box.close();
  }
});

test('a pull request whose merge row says it was merged is not verified again', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);

    // Nova's merge lands, and the landing is not recognised yet: the row of the merge queue is
    // the only thing that says the pull request is done.
    const entries = await runMergeQueue(box.deps());
    assert.deepEqual(entries.map((entry) => entry.kind), ['queued', 'merged'], JSON.stringify(entries));
    const prId = String(prRow(box.db, work.task.id)['id']);
    assert.equal(
      box.db.prepare('SELECT state FROM merge_queue WHERE pr_id = ?').get(prId)?.['state'],
      'done',
      'the merge row says the pull request was merged',
    );

    // The merge moved the target, so the evidence of the run is stale by now.
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), [], 'nothing is queued for a merged pull request');
    assert.equal(newestStatus(box, runRow(box.db, work.claimed.run.id).published ?? work.commit)?.state, 'success');
  } finally {
    await box.close();
  }
});

test('a merge whose read does not answer is recognised afterwards, and nothing is done for it in between', async () => {
  const box = await mergingBox({ merger: 'owner', method: 'squash' });
  try {
    const work = await verifiedWork(box);
    const prId = String(prRow(box.db, work.task.id)['id']);
    const number = box.repo.pulls[0]?.number;
    assert.ok(number !== undefined, 'the pull request was opened');
    const sha = runRow(box.db, work.claimed.run.id).published ?? work.commit;
    const before = statesOf(box, sha);

    // The owner merges on GitHub, and every read of that pull request fails for a while: for the
    // next cycles the service cannot know the pull request is merged.
    const token = [...box.fake.state.accounts.keys()][0] ?? '';
    const merged = await call(box.fake, `/repos/acme/app/pulls/${String(number)}/merge`, {
      method: 'PUT',
      token,
      body: { sha, merge_method: 'squash' },
    });
    assert.equal(merged.status, 200, merged.text);
    box.fake.fail({ match: `/repos/acme/app/pulls/${String(number)}`, status: 422, times: 8 });

    await withServiceOn(box, async (db) => {
      await waitFor(
        () => taskOf(db, work.task.id).state === 'COMPLETED',
        CYCLE_TIMEOUT_MS,
        'the landing the read could not see to complete the task',
      );
      await new Promise((resolve) => setTimeout(resolve, 3 * POLL_MS));

      assert.equal(taskOf(db, work.task.id).landing, 'verified');
      assert.equal(runCount(db, prId), 1, 'the change was not queued to be verified again');
      assert.equal(
        row(db, 'SELECT number FROM managed_prs WHERE id = ?', prId)?.['number'],
        number,
        'the task still names the pull request GitHub merged',
      );
      assert.deepEqual(listOutsideWork(db), [], "Nova's own merge never stays somebody else's work");
    });

    assert.equal(box.repo.pulls.filter((pull) => pull.state === 'open').length, 0, 'no second pull request was opened');
    assert.equal(
      statesOf(box, sha).slice(before.length).includes('pending'),
      false,
      'the status of the merged head was never turned pending again',
    );
  } finally {
    await box.close();
  }
});
