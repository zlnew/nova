import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { contentHeadOf, reviewCovers } from '../../src/runner/content.ts';
import { claimRun } from '../../src/runner/queue.ts';
import { loadTask } from '../../src/tasks/store.ts';
import {
  allVerifyStatuses,
  commitReview,
  currencyPr,
  disclosed,
  newestStatus,
  prepareReview,
  prRow,
  remoteTip,
  reviewBox,
  runRow,
  targetCommit,
} from './helpers.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { commitIn } from '../submit/helpers.ts';
import { execFileSync } from 'node:child_process';

/** A passing change on a repo that asks the owner to look, waiting in REVIEW. */
async function waitingForReview(box: Awaited<ReturnType<typeof reviewBox>>) {
  const work = await box.work();
  assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
  const verified = await box.verify(work.claimed);
  assert.equal(verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind, 'review');
  await disclosed(box, work);
  return work;
}

test('FR-410.3 an accepted review stays valid when the target moves and the change is verified again', async () => {
  const box = await reviewBox();
  try {
    const work = await waitingForReview(box);
    assert.equal(loadTask(box.db, work.task.key).state, 'REVIEW');
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));

    const accepted = prRow(box.db, work.task.id);
    assert.equal(accepted['state'], 'verified');
    assert.equal(accepted['review_head'], work.commit);
    assert.equal(accepted['content_head'], work.commit);
    const asked = allVerifyStatuses(box).filter((status) => /awaiting owner review/.test(status.description)).length;
    assert.equal(asked, 1, 'the owner was asked once');

    // The target moves, so the same content is verified again — and the owner is not asked a
    // second time for a change they already accepted.
    targetCommit(box);
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((item) => item.key === work.task.key)?.requeued, true);

    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null);
    const verified = await box.verify(claimed);
    assert.equal(verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind, 'verified');
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED');
    assert.equal(prRow(box.db, work.task.id)['review_head'], work.commit, 'the review is still bound to the head it was made on');

    await disclosed(box, { ...work, claimed });

    // The new merge result is published, and the content head still names the submission.
    const run = runRow(box.db, claimed.run.id);
    assert.notEqual(run.published, run.head, 'the second run merged the new target tip into the head');
    assert.equal(prRow(box.db, work.task.id)['content_head'], work.commit);
    assert.equal(contentHeadOf(box.db, String(run.pr_id), String(run.published)), work.commit);

    assert.equal(
      allVerifyStatuses(box).filter((status) => /awaiting owner review/.test(status.description)).length,
      asked,
      'the owner was not asked again',
    );
    assert.equal(newestStatus(box, String(run.published))?.state, 'success');
    assert.deepEqual(
      needsDecisions(box.db).filter((item) => item.subject === work.task.key),
      [],
    );
  } finally {
    await box.close();
  }
});

test('FR-410.3 the accepted review survives the service pushing its own merge result', async () => {
  const box = await reviewBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    // The target moves before the run, so the run has a merge result of its own to publish.
    targetCommit(box);
    const reviewed = await box.verify(work.claimed);
    assert.equal(reviewed.finished.kind === 'done' ? reviewed.finished.outcome : reviewed.finished.kind, 'review');
    await disclosed(box, work);

    const run = runRow(box.db, work.claimed.run.id);
    const merge = String(run.published);
    assert.notEqual(merge, run.head);
    assert.equal(prRow(box.db, work.task.id)['head_sha'], merge, 'the pull request holds the merge result now');

    // The owner accepts what the pull request holds; the review is bound to the content, which is
    // the submission, not to the merge result Nova made in front of it.
    const prepared = prepareReview(box, work.task.key, { decision: 'accept' });
    assert.equal(prepared.shown.facts['head'], merge);
    commitReview(box, prepared);

    const accepted = prRow(box.db, work.task.id);
    assert.equal(accepted['review_head'], merge);
    assert.equal(accepted['content_head'], work.commit);

    // And it covers the change whichever merge result stands in front of it.
    const pr = { ...currencyPr(box.db, work.task.id), review_head: merge };
    assert.equal(reviewCovers(box.db, pr, merge), true);
    assert.equal(reviewCovers(box.db, pr, work.commit), true);
  } finally {
    await box.close();
  }
});

test('FR-410.3 an accepted review lapses when the content the pull request holds changes', async () => {
  const box = await reviewBox();
  try {
    const work = await waitingForReview(box);
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));
    const accepted = { ...prRow(box.db, work.task.id) };

    // Another attempt lands on the branch: content the owner has never seen. It reaches the bare
    // clone the way a submission does.
    const next = commitIn(box.box, { 'src/ok.txt': 'a different change\n' }, 'another attempt');
    execFileSync('git', ['-C', bareClonePath(box.layout.clones, box.box.repoId), 'fetch', '--quiet', box.box.clone, next], {
      env: box.box.git.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    box.db.prepare('UPDATE managed_prs SET head_sha = ? WHERE id = ?').run(next, String(accepted['id']));
    const pr = { ...currencyPr(box.db, work.task.id), review_head: String(accepted['review_head']) };
    assert.equal(reviewCovers(box.db, pr, next), false);

    // So the run that follows asks the owner about it.
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((item) => item.key === work.task.key)?.requeued, true);
    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null);
    assert.equal(claimed.run.head, next);
    const judged = await box.verify(claimed);
    assert.equal(judged.finished.kind === 'done' ? judged.finished.outcome : judged.finished.kind, 'review');
    assert.equal(loadTask(box.db, work.task.key).state, 'REVIEW');
  } finally {
    await box.close();
  }
});

test('FR-410.3 the content head peels every merge result the service pushed, and nothing else', async () => {
  const box = await reviewBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    targetCommit(box);
    const first = await box.verify(work.claimed);
    assert.equal(first.finished.kind === 'done' ? first.finished.outcome : first.finished.kind, 'review');
    await disclosed(box, work);
    commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));

    const prId = String(prRow(box.db, work.task.id)['id']);
    const one = String(runRow(box.db, work.claimed.run.id).published);
    assert.equal(contentHeadOf(box.db, prId, one), work.commit);

    // A second target move, a second merge result on top of the first: the content is still the
    // submission, two merges away.
    targetCommit(box, { 'target.txt': 'a second move\n' }, 'a second move');
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((item) => item.key === work.task.key)?.requeued, true);
    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null);
    const second = await box.verify(claimed);
    assert.equal(second.finished.kind === 'done' ? second.finished.outcome : second.finished.kind, 'verified');
    await disclosed(box, { ...work, claimed });

    const two = String(runRow(box.db, claimed.run.id).published);
    assert.notEqual(two, one);
    assert.equal(remoteTip(box, work.task.source), two);
    assert.equal(contentHeadOf(box.db, prId, two), work.commit);
    assert.equal(contentHeadOf(box.db, prId, work.commit), work.commit);
  } finally {
    await box.close();
  }
});
