/**
 * What a change the owner accepted means for the merge queue.
 *
 * A profile that asks the owner to review a passing change settles its run as `review`, which
 * leaves the owner's gate open. Accepting it through `task review` closes that gate; the run row
 * keeps the verdict it was written with, so the queue has to read the acceptance rather than the
 * word on the row, and merge what the owner accepted (FR-410.2, FR-606.1).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { publishReviewOutcomes, publishSubmission } from '../../src/publish/publish.ts';
import { latestDoneRun, runIsPassing } from '../../src/runner/current.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import { commitReview, disclosed, foreignCommit, prepareReview, prRow } from '../stale/helpers.ts';

/** A repo whose rule hands merges into `main` to Nova, on a profile that asks for a review. */
async function reviewedMergeBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.box.approveConfig({
    checks: { unit: { run: 'test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: true, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
    rules: [{ source: ['feature/*'], target: ['main'], merger: 'nova', profile: 'standard', method: 'squash' }],
  });
  box.trust('main', 'L1');
  return box;
}

/** One change whose gates all passed and whose pull request waits for the owner's review. */
async function waitingForReview(box: PublishBox): Promise<SubmittedWork> {
  const work = await box.work();
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  const verified = await box.verify(work.claimed);
  assert.equal(
    verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
    'review',
    JSON.stringify(verified.finished),
  );
  await disclosed(box, work);
  return work;
}

test('FR-410.2 FR-606.1 a review the owner accepted is what the merge queue merges', async () => {
  const box = await reviewedMergeBox();
  try {
    const work = await waitingForReview(box);
    assert.equal(loadTask(box.db, work.task.key).state, 'REVIEW');

    // The owner accepts the content that is on the pull request now.
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED');
    assert.equal(prRow(box.db, work.task.id)['state'], 'verified');

    // The acceptance is a verdict, and the queue waits for the disclosure of it like any other:
    // the head still carries the pending status the review asked for.
    const held = await runMergeQueue(box.deps());
    assert.deepEqual(held.map((entry) => entry.kind), ['queued', 'waiting'], JSON.stringify(held));
    assert.equal(box.repo.pulls[0]?.merged, false, 'nothing is merged before Nova says it is verified');

    const posted = await publishReviewOutcomes(box.deps());
    assert.equal(posted.length, 1, JSON.stringify(posted));

    const entries = await runMergeQueue(box.deps());
    assert.deepEqual(
      entries.map((entry) => entry.kind),
      ['merged'],
      JSON.stringify(entries),
    );
    assert.equal(box.repo.pulls[0]?.merged, true, 'the pull request was merged on GitHub');
  } finally {
    await box.close();
  }
});

test('FR-410.3 an accepted review of content the pull request has since changed counts for nothing', async () => {
  const box = await reviewedMergeBox();
  try {
    const work = await waitingForReview(box);
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));
    const pr = prRow(box.db, work.task.id);
    const run = latestDoneRun(box.db, String(pr['id']));
    assert.ok(run !== undefined);
    const reviewed = {
      id: String(pr['id']),
      review_head: pr['review_head'] === null || pr['review_head'] === undefined ? null : String(pr['review_head']),
      head_sha: String(pr['head_sha']),
    };

    assert.equal(runIsPassing(box.db, run, reviewed), true, 'the review covers what the pull request holds');

    // Somebody else puts different content on the branch: the review is about the bytes the
    // owner read, and these are not them.
    const other = foreignCommit(box, work.task.source, { 'other.txt': 'somebody else entirely\n' });
    assert.equal(runIsPassing(box.db, run, { ...reviewed, head_sha: other }), false);
  } finally {
    await box.close();
  }
});
