import assert from 'node:assert/strict';
import { test } from 'node:test';
import { landingWiringOf } from '../../src/landing/landing.ts';
import { pollCycle } from '../../src/poller/cycle.ts';
import { pullAnswers } from '../../src/poller/reads.ts';
import { publishOutcome, publishSubmission } from '../../src/publish/publish.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { newestStatus, prRow, targetCommit } from '../stale/helpers.ts';
import type { PublishBox } from '../publish/helpers.ts';
import { landingRow, mergingBox, numberFor, ownerMerge, pollOf, publishedOf, taskOf, verifiedWork } from './helpers.ts';

/** The row id of one task's pull request, as the pass is asked about it. */
function prIdOf(box: PublishBox, taskId: string): string {
  return String(prRow(box.db, taskId)['id']);
}

test('a pass records the pull requests its reads could not answer for, and only those', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const prId = prIdOf(box, work.task.id);
    const number = numberFor(box, work);

    const reads = pullAnswers();
    await pollCycle({ ...box.deps(), reads }, landingWiringOf(box.deps()));
    assert.equal(reads.unread(prId), false, 'the read answered, and the pull request is open');

    // A pass whose read of that pull request does not answer leaves it in doubt.
    box.fake.fail({ match: `/repos/acme/app/pulls/${String(number)}`, status: 422, times: 1 });
    await pollCycle({ ...box.deps(), reads }, landingWiringOf(box.deps()));
    assert.equal(reads.unread(prId), true, 'an answer that never came leaves it in doubt');

    // The next answer settles the doubt again.
    await pollCycle({ ...box.deps(), reads }, landingWiringOf(box.deps()));
    assert.equal(reads.unread(prId), false, 'the read that answers settles it');
  } finally {
    await box.close();
  }
});

test('a pull request whose read did not answer is not verified again', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const prId = prIdOf(box, work.task.id);
    const head = publishedOf(box, work);
    // The target moves, so the evidence of the run no longer describes the pull request.
    targetCommit(box);
    const before = String(prRow(box.db, work.task.id)['state']);

    // The read of it did not answer: the pull request is left alone and read again next time.
    const blind = pullAnswers();
    blind.settle([prId]);
    assert.deepEqual(await reverifyStalePullRequests({ ...box.deps(), reads: blind }), [], 'nothing is queued on a guess');
    assert.equal(String(prRow(box.db, work.task.id)['state']), before, 'the pull request keeps its state');
    assert.equal(taskOf(box, work).state, 'VERIFIED');
    assert.equal(newestStatus(box, head)?.state, 'success', 'no pending status was posted on an unread head');

    // A pass whose read found it open verifies it again, as a moved target asks (FR-604.1).
    const read = pullAnswers();
    read.settle([]);
    const entries = await reverifyStalePullRequests({ ...box.deps(), reads: read });
    assert.equal(entries.find((entry) => entry.key === work.task.key)?.requeued, true, JSON.stringify(entries));
    assert.equal(newestStatus(box, head)?.state, 'pending');
  } finally {
    await box.close();
  }
});

test('a merged pull request whose read did not answer is not published for, so no second one is opened', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const number = numberFor(box, work);
    const head = publishedOf(box, work);
    const branch = String(prRow(box.db, work.task.id)['source']);

    await ownerMerge(box, work, 'squash');
    // GitHub's "delete head branch": the branch a merged pull request came from is gone.
    box.git(['push', '--quiet', 'origin', `:refs/heads/${branch}`]);
    box.sync();

    // The read of it did not answer: it may be merged, so nothing is done for it.
    const blind = pullAnswers();
    blind.settle([String(prRow(box.db, work.task.id)['id'])]);
    const published = await publishSubmission({ ...box.deps(), reads: blind }, work.claimed);
    assert.equal(published.kind, 'skipped', JSON.stringify(published));
    const settled = await publishOutcome({ ...box.deps(), reads: blind }, work.claimed);
    assert.equal(settled.kind, 'skipped', JSON.stringify(settled));

    assert.equal(numberFor(box, work), number, 'the row still names the pull request the task has');
    assert.equal(box.repo.pulls.filter((pull) => pull.state === 'open').length, 0, 'no second pull request was opened');
    assert.throws(
      () => box.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]),
      'the branch a merge deleted was not pushed back',
    );
    assert.equal(newestStatus(box, head)?.state, 'success', 'nothing was posted on the merged head');

    // The read answers on the next pass, and the landing it recognises is what completes the task.
    await pollOf(box);
    assert.equal(landingRow(box.db, work)['verdict'], 'verified');
    assert.equal(taskOf(box, work).state, 'COMPLETED');
  } finally {
    await box.close();
  }
});
