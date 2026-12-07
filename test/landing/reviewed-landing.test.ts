/**
 * What a landing of a change the owner accepted comes to.
 *
 * A review the owner accepted is a pass, so a landing of that content is verified rather than
 * "landed with unverified content": the run's row still says `review`, and the acceptance is
 * what closes the gate (FR-410.2, FR-411.1). A review of content the pull request no longer
 * holds is not an acceptance of what landed (FR-410.3).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishSubmission } from '../../src/publish/publish.ts';
import { latestDoneRun, runIsPassing } from '../../src/runner/current.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { landingRows, ownerMerge, pollOf, taskOf } from '../landing/helpers.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import { commitReview, disclosed, foreignCommit, prepareReview, prRow } from '../stale/helpers.ts';

/** A repo whose rule hands the merge to the owner, on a profile that asks for a review. */
async function reviewedOwnerBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.box.approveConfig({
    checks: { unit: { run: 'test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: true, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
    rules: [{ source: ['feature/*'], target: ['main'], merger: 'owner', profile: 'standard' }],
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

test('FR-411.1 FR-410.2 a landing of the content the owner accepted is verified', async () => {
  const box = await reviewedOwnerBox();
  try {
    const work = await waitingForReview(box);
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED');

    const landed = await ownerMerge(box, work);
    const report = await pollOf(box);
    assert.deepEqual(report.problems, []);

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(task.landing, 'verified', 'the owner accepted what landed');
    assert.equal(landingRows(box.db)[0]?.['merge_commit_sha'], landed);
    assert.equal(landingRows(box.db)[0]?.['verdict'], 'verified');
  } finally {
    await box.close();
  }
});

test('FR-410.3 a landing whose review is about other content is not verified', async () => {
  const box = await reviewedOwnerBox();
  try {
    const work = await waitingForReview(box);
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));
    const pr = prRow(box.db, work.task.id);
    const run = latestDoneRun(box.db, String(pr['id']));
    assert.ok(run !== undefined);
    const reviewHead = pr['review_head'] === null || pr['review_head'] === undefined ? null : String(pr['review_head']);
    assert.notEqual(reviewHead, null);
    assert.equal(runIsPassing(box.db, run, { id: String(pr['id']), review_head: reviewHead, head_sha: String(pr['head_sha']) }), true);

    // A commit that is not what the owner read is pushed onto the branch: the landing compares
    // against the same run, and the review no longer stands for it.
    const other = foreignCommit(box, work.task.source, { 'other.txt': 'somebody else entirely\n' });
    assert.equal(runIsPassing(box.db, run, { id: String(pr['id']), review_head: reviewHead, head_sha: other }), false);
  } finally {
    await box.close();
  }
});
