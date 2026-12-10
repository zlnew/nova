import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ensurePull } from '../../src/publish/pr.ts';
import { publishOutcome, publishSubmission } from '../../src/publish/publish.ts';
import { findManagedPr } from '../../src/runner/queue.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { newestStatus, prRow, targetCommit } from '../stale/helpers.ts';
import { apiOf, landingRow, mergingBox, numberFor, ownerMerge, pollOf, publishedOf, taskOf, verifiedWork } from './helpers.ts';

/** Deletes one branch on the remote, as GitHub's "delete head branch" does after a merge. */
function deleteBranch(box: Awaited<ReturnType<typeof mergingBox>>, branch: string): void {
  box.git(['push', '--quiet', 'origin', `:refs/heads/${branch}`]);
  box.sync();
}

/** The branch one task's pull request came from, as the remote calls it. */
function sourceOf(box: Awaited<ReturnType<typeof mergingBox>>, taskId: string): string {
  return String(prRow(box.db, taskId)['source']);
}

/** True when the remote still holds one branch. */
function branchOnRemote(box: Awaited<ReturnType<typeof mergingBox>>, branch: string): boolean {
  try {
    box.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

test('a pull request merged while its run is still going is not published for', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    // A run the worker has claimed and is judging: nothing about its verdict exists yet.
    const work = await box.work();
    const branch = sourceOf(box, work.task.id);
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const number = numberFor(box, work);

    // The owner merges it on GitHub while the gates are still running, and GitHub deletes the
    // branch. Nothing local knows about the merge, and no verdict of this run exists yet.
    const merged = await apiOf(box).mergePull(number, { sha: work.commit, merge_method: 'squash' });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    deleteBranch(box, branch);

    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'skipped', JSON.stringify(settled));

    assert.equal(numberFor(box, work), number, 'the row still names the pull request GitHub merged');
    assert.equal(box.repo.pulls.filter((pull) => pull.state === 'open').length, 0, 'no second pull request was opened');
    assert.equal(branchOnRemote(box, branch), false, 'the branch a merge deleted was not pushed back');
  } finally {
    await box.close();
  }
});

test('a restart forgets nothing: a merged pull request is not verified again, pushed for or opened again', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const branch = sourceOf(box, work.task.id);
    const number = numberFor(box, work);
    const head = publishedOf(box, work);
    // The target moves, so the evidence of the run no longer describes the pull request, and the
    // owner merges it before anything reads it again.
    targetCommit(box);
    await ownerMerge(box, work, 'squash');
    deleteBranch(box, branch);
    const before = newestStatus(box, head)?.state;

    // The steps a restarted service takes first: the stale check that queues a run, and the
    // publication of a run it queued. Nothing is remembered from before the restart.
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), [], 'nothing is queued for a merged pull request');
    assert.equal(taskOf(box, work).state, 'VERIFIED', 'the task waits for the landing, not for a run');
    assert.equal(newestStatus(box, head)?.state, before, 'no pending status was posted on the merged head');

    const submitted = await publishSubmission(box.deps(), work.claimed);
    assert.equal(submitted.kind, 'skipped', JSON.stringify(submitted));
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'skipped', JSON.stringify(settled));

    assert.equal(numberFor(box, work), number, 'the row still names the pull request GitHub merged');
    assert.equal(box.repo.pulls.filter((pull) => pull.state === 'open').length, 0, 'no second pull request was opened');
    assert.equal(branchOnRemote(box, branch), false, 'the branch a merge deleted was not pushed back');

    // The read that answers recognises the landing, which is what decides the task. The verdict
    // is unverified here only because the target moved under the run before the merge.
    await pollOf(box);
    const landing = landingRow(box.db, work);
    assert.equal(taskOf(box, work).state, 'COMPLETED');
    assert.equal(taskOf(box, work).landing, landing['verdict']);
  } finally {
    await box.close();
  }
});

test('a pull request whose read did not answer is not verified again, and is once the read answers', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const head = publishedOf(box, work);
    // The target moves, so the evidence of the run no longer describes the pull request.
    targetCommit(box);
    const state = String(prRow(box.db, work.task.id)['state']);

    // The read of the pull request does not answer: nothing is done on a guess.
    box.fake.fail({ match: `/repos/acme/app/pulls/${String(numberFor(box, work))}`, status: 422, times: 1 });
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), [], 'nothing is queued on a guess');
    assert.equal(String(prRow(box.db, work.task.id)['state']), state, 'the pull request keeps its state');
    assert.equal(taskOf(box, work).state, 'VERIFIED');
    assert.equal(newestStatus(box, head)?.state, 'success', 'no pending status was posted on an unread head');

    // The next read answers, and a moved target asks for the change to be judged again (FR-604.1).
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((entry) => entry.key === work.task.key)?.requeued, true, JSON.stringify(entries));
    assert.equal(newestStatus(box, head)?.state, 'pending');
  } finally {
    await box.close();
  }
});

test('a pull request GitHub still has open is published for', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await box.work();
    const submitted = await publishSubmission(box.deps(), work.claimed);
    assert.equal(submitted.kind, 'published', JSON.stringify(submitted));
    const number = numberFor(box, work);

    // A second attempt finds the same pull request and keeps it: the read says it is open.
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));
    assert.equal(numberFor(box, work), number, 'the same pull request is kept');
    assert.equal(box.repo.pulls.filter((pull) => pull.state === 'open').length, 1);
  } finally {
    await box.close();
  }
});

test('a pull request closed on GitHub is not opened again before any cycle recorded the close', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const number = numberFor(box, work);

    const closed = await apiOf(box).patchPull(number, { state: 'closed' });
    assert.equal(closed.ok, true, JSON.stringify(closed));

    const submitted = await publishSubmission(box.deps(), work.claimed);
    assert.equal(submitted.kind, 'skipped', JSON.stringify(submitted));
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'skipped', JSON.stringify(settled));

    assert.equal(numberFor(box, work), number, 'the row still names the pull request the owner closed');
    assert.equal(box.repo.pulls.length, 1, 'no second pull request was opened');
  } finally {
    await box.close();
  }
});

test('FR-608.1 a merge that lands after the step asked about the pull request opens no second one', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const number = numberFor(box, work);
    const row = findManagedPr(box.db, work.claimed.pr.id);
    assert.ok(row !== undefined);

    // The step has already been told the pull request is open. The owner's merge lands before it
    // looks the pull request up, and a squash leaves the branch ahead of the target, so GitHub
    // would accept another pull request for it.
    const merged = await apiOf(box).mergePull(number, { sha: work.commit, merge_method: 'squash' });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    const ensured = await ensurePull({ db: box.db, api: apiOf(box), pr: row, body: 'b', section: 's', title: 't' });

    assert.equal(ensured.ok, false, JSON.stringify(ensured));
    assert.ok('gone' in ensured, 'the step has nothing left to do');
    assert.equal(box.repo.pulls.length, 1, 'no second pull request was opened');
    assert.equal(numberFor(box, work), number, 'the row still names the pull request GitHub merged');
  } finally {
    await box.close();
  }
});
