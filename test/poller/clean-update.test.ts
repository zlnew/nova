import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { reviewCovers } from '../../src/runner/content.ts';
import { loadTask } from '../../src/tasks/store.ts';
import {
  commitReview,
  currencyPr,
  disclosed,
  prRow,
  prepareReview,
  remoteTip,
  reviewBox,
  targetCommit,
} from '../stale/helpers.ts';
import { cleanUpdate, watchedTip } from './helpers.ts';

/** A verified pull request, its owner review accepted, with the target already moved once. */
async function acceptedReview(box: Awaited<ReturnType<typeof reviewBox>>) {
  const work = await box.work();
  assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
  targetCommit(box);
  const reviewed = await box.verify(work.claimed);
  assert.equal(reviewed.finished.kind === 'done' ? reviewed.finished.outcome : reviewed.finished.kind, 'review');
  await disclosed(box, work);
  await pollWatchedBranches(box.deps());
  commitReview(box, prepareReview(box, work.task.key, { decision: 'accept' }));
  return work;
}

test('FR-609.1 a clean update from the target is not outside work, and keeps the accepted review', async () => {
  const box = await reviewBox();
  try {
    const work = await acceptedReview(box);
    const before = prRow(box.db, work.task.id);
    assert.equal(before['head_sha'], remoteTip(box, work.task.source));
    assert.equal(before['review_head'], before['head_sha']);

    const update = cleanUpdate(box, work.task.source);
    const report = await pollWatchedBranches(box.deps());

    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0, 'an update from the target is not somebody else work');
    assert.equal(watchedTip(box, work.task.source), update);

    const after = prRow(box.db, work.task.id);
    assert.equal(after['head_sha'], update, 'the pull request holds the head the branch holds');
    assert.equal(after['content_head'], work.commit, 'the content is the submission, not the update');

    // The review is about the content, which the update did not change.
    const pr = { id: String(after['id']), review_head: String(after['review_head']) };
    assert.equal(reviewCovers(box.db, pr, update), true);
    assert.equal(reviewCovers(box.db, pr, work.commit), true);

    // A clean update is not verification: the new head needs a run of its own.
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((entry) => entry.key === work.task.key)?.requeued, true);
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED', 'the verdict it had is unchanged');
    assert.equal(currencyPr(box.db, work.task.id).head_sha, update);
  } finally {
    await box.close();
  }
});

test('FR-609.1 a merge of the target on the branch that is not git automatic merge is outside work', async () => {
  const box = await reviewBox();
  try {
    const work = await acceptedReview(box);
    // The target moves again, so the two sides really differ and a hand-made merge can hold a
    // tree git would not have chosen.
    targetCommit(box, { 'target.txt': 'a later move\n' }, 'a later move');
    await pollWatchedBranches(box.deps());
    box.git(['fetch', '--quiet', 'origin']);
    const previous = remoteTip(box, work.task.source);
    const target = remoteTip(box, 'main');
    const tree = execFileSync('git', ['-C', box.box.clone, 'rev-parse', `${previous}^{tree}`], {
      encoding: 'utf8',
      env: box.box.git.env,
    }).trim();
    // The same two parents, but a tree git itself would never make: the branch holds two commits
    // merged by somebody who chose the result.
    const commit = box
      .git([
        '-c',
        'user.name=Somebody Else',
        '-c',
        'user.email=somebody@example.test',
        'commit-tree',
        tree,
        '-p',
        previous,
        '-p',
        target,
        '-m',
        'merge the target by hand',
      ])
      .trim();
    box.git(['push', '--quiet', 'origin', `${commit}:refs/heads/${work.task.source}`]);
    box.sync();

    await pollWatchedBranches(box.deps());
    const rows = listOutsideWork(box.db).filter((entry) => entry.branch === work.task.source);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.kind, 'push');
    assert.equal(row.to_sha, commit);
    assert.ok(row.commits.some((entry) => entry.sha === commit));
  } finally {
    await box.close();
  }
});

test('FR-609.1 several clean updates between two polls leave the newest head, not the oldest', async () => {
  const box = await reviewBox();
  try {
    const work = await acceptedReview(box);
    const first = cleanUpdate(box, work.task.source);
    const second = cleanUpdate(box, work.task.source);
    assert.notEqual(first, second);

    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0);

    const after = prRow(box.db, work.task.id);
    assert.equal(after['head_sha'], second, 'the head the branch holds is the newest update');
    assert.equal(after['content_head'], work.commit, 'both updates kept the content they replaced');
    assert.equal(watchedTip(box, work.task.source), second);

    const pr = { id: String(after['id']), review_head: String(after['review_head']) };
    assert.equal(reviewCovers(box.db, pr, second), true);
    assert.equal(reviewCovers(box.db, pr, first), true);
  } finally {
    await box.close();
  }
});
