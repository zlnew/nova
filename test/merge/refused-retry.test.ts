/**
 * When the queue may ask GitHub for a merge, and when a refusal may be tried again.
 *
 * A merge is asked for one verdict: the head a run published, against the target tip it judged.
 * GitHub reads the checks Nova posts, so asking before that status has landed is a refusal Nova
 * caused itself — the merge waits for its own disclosure instead of being refused for it.
 *
 * A refusal is about that one verdict. A later passing run is a verdict GitHub has not been asked
 * about yet, so it gets one attempt of its own — and only one: a second pass over the same run
 * asks nothing again (FR-606.3).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { claimRun } from '../../src/runner/queue.ts';
import type { PublishBox, SubmittedWork } from '../publish/helpers.ts';
import { disclosed, prRow, targetCommit } from '../stale/helpers.ts';
import { decisionEnvOf, entryOf, mergeRequests, mergingBox, queueRows, verifiedWork } from './helpers.ts';

/** The queue row of one pull request, as the store holds it. */
function queueRowOf(box: PublishBox, work: SubmittedWork): Record<string, unknown> | undefined {
  const pr = prRow(box.db, work.task.id);
  return box.db.prepare('SELECT * FROM merge_queue WHERE pr_id = ?').get(String(pr['id'])) as
    | Record<string, unknown>
    | undefined;
}

/** A passing change whose verdict is written and whose disclosure has not happened yet. */
async function verifiedNotDisclosed(box: PublishBox): Promise<SubmittedWork> {
  const work = await box.work();
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  const verified = await box.verify(work.claimed);
  assert.equal(
    verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
    'verified',
    JSON.stringify(verified.finished),
  );
  return work;
}

test('FR-606.3 no merge is asked for before the success of the head it names is posted', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedNotDisclosed(box);

    // The run passed, so the entry is queued; the head carries the status of the queue, not of the
    // verdict. A merge asked for now is one GitHub refuses for a check Nova itself has not posted.
    const held = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'no merge call is made');
    assert.deepEqual(held.map((entry) => entry.kind), ['queued', 'waiting'], JSON.stringify(held));
    assert.match(entryOf(held, 'waiting').cause, /status/);
    assert.equal(queueRowOf(box, work)?.['state'], 'waiting', 'it waits; it is not refused');
    assert.equal(box.repo.pulls[0]?.merged, false);

    // The disclosure lands, and the next pass asks for the merge the head was verified for.
    await disclosed(box, work);
    const entries = await runMergeQueue(box.deps());
    const merged = entryOf(entries, 'merged');
    assert.equal(box.repo.pulls[0]?.merged, true);
    assert.equal(merged.sha, box.repo.pulls[0]?.merge_commit_sha);
    assert.equal(mergeRequests(box).length, 1);
  } finally {
    await box.close();
  }
});

test('FR-606.3 a refusal is about one verdict, so a later passing run gets one more attempt', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    // A check nobody posts: GitHub refuses the merge with 405 and its own message.
    box.repo.protect('main', { required_contexts: ['ci/build'], strict: false, enforce_admins: true });

    const refused = await runMergeQueue(box.deps());
    assert.match(entryOf(refused, 'refused').cause, /405/);
    assert.equal(queueRowOf(box, work)?.['state'], 'failed');
    assert.equal(mergeRequests(box).length, 1);

    // The same verdict is not asked about twice, however many cycles pass.
    await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 1, 'one attempt per run');

    // A run that has not finished yet is not a verdict either: the refusal stands until one is.
    box.repo.protect('main', { required_contexts: [], strict: false, enforce_admins: true });
    targetCommit(box, { 'target-two.txt': 'work on the target\n' });
    const stale = await reverifyStalePullRequests(box.deps());
    assert.equal(stale.find((item) => item.key === work.task.key)?.requeued, true);
    await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 1, 'a run that is still going is not a later verdict');
    assert.equal(queueRowOf(box, work)?.['state'], 'failed');

    // The re-verification passes: that verdict is one GitHub has not been refused for, so the
    // entry goes back in line and the merge is asked for once more.
    const next = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(next !== null, 'a run is waiting for the moved target');
    const again = await box.verify(next);
    assert.equal(again.finished.kind === 'done' ? again.finished.outcome : again.finished.kind, 'verified');
    await disclosed(box, { ...work, claimed: next });

    const retried = await runMergeQueue(box.deps());
    assert.equal(entryOf(retried, 'merged').sha, box.repo.pulls[0]?.merge_commit_sha);
    assert.equal(box.repo.pulls[0]?.merged, true);
    assert.equal(mergeRequests(box).length, 2, 'the refusal, then the verdict behind it');
    assert.deepEqual(
      needsDecisions(box.db, decisionEnvOf(box)).filter((item) => item.kind === 'merge.refused'),
      [],
      'nothing is left for the owner to merge by hand',
    );
    assert.equal(queueRows(box.db).length, 1, 'the entry that was in line is the one that merged');
  } finally {
    await box.close();
  }
});

test('FR-606.3 a later run that did not pass reopens nothing', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    box.repo.protect('main', { required_contexts: ['ci/build'], strict: false, enforce_admins: true });
    const refused = await runMergeQueue(box.deps());
    assert.match(entryOf(refused, 'refused').cause, /405/);

    // The target moves to content the change clashes with, so the re-verification that follows is
    // a judgement of the same change against the target as it stands, and it does not pass. A
    // verdict that failed is not one a merge may act on, so the refusal stays exactly as it was.
    targetCommit(box, { 'src/ok.txt': 'the target holds this now\n' });
    const stale = await reverifyStalePullRequests(box.deps());
    assert.equal(stale.find((item) => item.key === work.task.key)?.requeued, true);
    const next = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(next !== null, 'a run is waiting for the moved target');
    const judged = await box.verify(next);
    assert.notEqual(
      judged.finished.kind === 'done' ? judged.finished.outcome : judged.finished.kind,
      'verified',
      JSON.stringify(judged.finished),
    );

    const after = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 1, 'nothing is asked for a verdict that did not pass');
    assert.equal(
      after.some((entry) => entry.kind === 'merged'),
      false,
    );
    assert.equal(queueRowOf(box, work)?.['state'], 'failed', 'the refusal is still the record of that pull request');
    assert.equal(
      needsDecisions(box.db, decisionEnvOf(box)).filter((item) => item.kind === 'merge.refused').length,
      1,
      'and it is still listed for the owner',
    );
  } finally {
    await box.close();
  }
});
