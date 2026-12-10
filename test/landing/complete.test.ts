import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { WAIVER_GRANT_KIND } from '../../src/waivers/names.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { claimRun, resumeNeedsApproval } from '../../src/runner/queue.ts';
import { hideRemote, prRow } from '../stale/helpers.ts';
import type { PublishBox } from '../publish/helpers.ts';
import { landingRows, mergingBox, ownerMerge, pollOf, taskOf, verifiedWork } from './helpers.ts';

/** The transitions one task recorded, oldest first, as the store holds them. */
function transitionsOf(box: PublishBox, key: string): string[] {
  const rows = box.db
    .prepare("SELECT data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq")
    .all(key) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row['data_json']));
}

test('FR-411.1 a task completes only after the landing is recognised, and a verified run is what makes it verified', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    // Every gate passed, the pull request is open, and nothing landed: the task is verified, and
    // it is not history.
    assert.equal(taskOf(box, work).state, 'VERIFIED');
    assert.equal(taskOf(box, work).landing, null);
    await pollOf(box);
    assert.equal(taskOf(box, work).state, 'VERIFIED', 'an open pull request completes nothing');
    assert.deepEqual(landingRows(box.db), []);

    const landed = await ownerMerge(box, work);
    const report = await pollOf(box);
    assert.deepEqual(report.problems, []);

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED', 'the landing is what makes it history');
    assert.equal(task.landing, 'verified');

    const rows = landingRows(box.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.['merge_commit_sha'], landed);
    assert.equal(rows[0]?.['verdict'], 'verified');

    // The completion is a transition the state table allowed, with the landing it recognised.
    const last = transitionsOf(box, work.task.key).at(-1) ?? '';
    assert.match(last, /"to":"COMPLETED"/);
    assert.match(last, /"by":"service"/);
    assert.match(last, /"landing":"verified"/);
  } finally {
    await box.close();
  }
});

test('FR-411.1 a gate that failed with no waiver leaves the landing unverified, however the tree compares', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    // The work also carries a `nova.yaml` nobody approved: only a waiver can pass that gate.
    const work = await box.work({
      files: { 'src/ok.txt': 'ok\n', 'nova.yaml': 'version: 1\n# a config nobody approved\n' },
    });
    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));
    const failed = await box.verify(work.claimed);
    assert.equal(failed.finished.kind === 'done' ? failed.finished.outcome : failed.finished.kind, 'needs_approval');
    assert.equal(taskOf(box, work).state, 'NEEDS_APPROVAL', 'a gate nobody waived stops the task before VERIFIED');

    // The owner waives the gate, and the change is judged again with the waiver in place.
    box.clock.advance(1000);
    const at = new Date(box.clock.now());
    const prepared = prepareDecision(
      box.box.kinds,
      box.db,
      {
        kind: WAIVER_GRANT_KIND,
        subject: work.task.key,
        input: {
          task: work.task.key,
          gate: 'config-change',
          rationale: 'the config change is the point of the change',
          risk: 'the config binds differently for this change only',
        },
        now: at,
      },
      box.box.env,
    );
    commitDecision(box.box.kinds, box.db, { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: at }, box.box.env);

    const resumed = resumeNeedsApproval(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.deepEqual(resumed.resumed, [work.task.key]);
    const again = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(again !== null);
    const judged = await box.verify(again);
    assert.equal(judged.finished.kind === 'done' ? judged.finished.outcome : judged.finished.kind, 'verified');
    assert.equal(taskOf(box, work).state, 'VERIFIED', 'a live waiver for the failing gate is what VERIFIED needs');

    await ownerMerge(box, work);
    await pollOf(box);

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(task.landing, 'verified', 'the waived gate was PASS evidence the run stood behind');
    assert.equal(landingRows(box.db)[0]?.['verdict'], 'verified');
  } finally {
    await box.close();
  }
});

test('FR-411.1 a pull request closed without merging completes nothing', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined);
    pull.state = 'closed';
    pull.updated_at = new Date(box.clock.now()).toISOString();

    const report = await pollOf(box);
    assert.deepEqual(report.problems, []);

    assert.equal(taskOf(box, work).state, 'VERIFIED', 'nothing landed, so nothing completed');
    assert.equal(String(prRow(box.db, work.task.id)['state']), 'closed', 'the row records what GitHub holds');
    assert.deepEqual(landingRows(box.db), []);
    const closed = box.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'pull.closed'").get() as Record<string, unknown>;
    assert.equal(Number(closed['n']), 1);

    // And it is read no more: a closed pull request is not one a cycle keeps looking at.
    const again = await pollOf(box);
    assert.deepEqual(again.reads, []);
  } finally {
    await box.close();
  }
});

test('FR-608.1 a refused merge that GitHub later holds completes the task, and the refusal is no longer listed', async () => {
  const box = await mergingBox({ merger: 'nova', method: 'squash' });
  try {
    const work = await verifiedWork(box);
    box.fake.fail({
      match: '/merge',
      status: 405,
      body: { message: 'Pull Request is not mergeable' },
      times: 1,
    });
    const refused = await runMergeQueue(box.deps());
    assert.equal(refused.filter((entry) => entry.kind === 'refused').length, 1, JSON.stringify(refused));
    assert.equal(needsDecisions(box.db).filter((item) => item.kind === 'merge.refused').length, 1);

    // The owner merges the pull request on GitHub after all.
    await ownerMerge(box, work);
    await pollOf(box);

    assert.equal(taskOf(box, work).state, 'COMPLETED');
    assert.equal(taskOf(box, work).landing, 'verified');
    assert.deepEqual(
      needsDecisions(box.db).filter((item) => item.kind === 'merge.refused'),
      [],
      'a merge that happened is not a merge to read about',
    );
    const queue = box.db.prepare('SELECT state FROM merge_queue').all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      queue.map((row) => row['state']),
      ['failed'],
      'the refused row stays as the record of the attempt',
    );
  } finally {
    await box.close();
  }
});

test('FR-608.1 a cycle that could not read the merge commit leaves the merge for the next one, and recognises it once', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    await ownerMerge(box, work);

    // The host is unreachable for one cycle, so the commit the merge names cannot be read: the
    // read is reported and not consumed, and nothing is completed on a comparison nobody made.
    const restore = hideRemote(box);
    let blocked: Awaited<ReturnType<typeof pollOf>>;
    try {
      blocked = await pollOf(box);
    } finally {
      restore();
    }
    assert.ok(blocked.problems.length > 0, JSON.stringify(blocked));
    assert.equal(taskOf(box, work).state, 'VERIFIED');
    assert.deepEqual(landingRows(box.db), []);

    // A service that starts again over the same store reads the merge again — the etag of the
    // answer it could not use was never stored — and recognises it.
    const report = await pollOf(box);
    assert.deepEqual(report.problems, []);
    assert.equal(taskOf(box, work).state, 'COMPLETED');
    assert.equal(landingRows(box.db).length, 1);

    // And once only: a further cycle finds a pull request recorded as merged and writes nothing.
    const before = box.db.prepare('SELECT COUNT(*) AS n FROM events').get() as Record<string, unknown>;
    await pollOf(box);
    const after = box.db.prepare('SELECT COUNT(*) AS n FROM events').get() as Record<string, unknown>;
    assert.equal(Number(after['n']), Number(before['n']), 'a landing is recorded once');
    assert.equal(landingRows(box.db).length, 1);
  } finally {
    await box.close();
  }
});
