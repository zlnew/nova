import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { firstPushOf, outsiderCommit, pollBox, watchedTip } from './helpers.ts';

test('FR-609.4 a task records its source branch tip as that branch baseline when it is created', async () => {
  const box = await pollBox();
  try {
    const work = await box.work();
    const task = loadTask(box.db, work.task.key);
    assert.equal(task.source_base, box.box.feature, 'the tip the remote held at create is the baseline');

    // The branch has not moved, so the first cycle has nothing to compare and records nothing.
    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0);
    assert.equal(watchedTip(box, task.source), box.box.feature);

    // A later tip nobody in Nova pushed is outside work, measured from the create-time tip.
    const pushed = outsiderCommit(box, task.source, { 'src/ok.txt': 'somebody else\n' }, 'not Nova');
    const next = await pollWatchedBranches(box.deps());
    assert.equal(next.outside.length, 1);
    const row = listOutsideWork(box.db)[0];
    assert.ok(row !== undefined);
    assert.equal(row.from_sha, box.box.feature);
    assert.equal(row.to_sha, pushed);
    assert.deepEqual(row.commits.map((commit) => commit.sha), [pushed]);
  } finally {
    await box.close();
  }
});

test('FR-609.4 a branch that did not exist starts absent, so its first push is outside work', async () => {
  const box = await pollBox();
  try {
    const task = await box.box.create({ source: 'feature/absent' });
    assert.equal(task.source_base, null, 'a branch the remote did not have records that it did not exist');

    // Nothing is there yet, so nothing is recorded and no baseline is written for an absent branch.
    await pollWatchedBranches(box.deps());
    assert.equal(listOutsideWork(box.db).length, 0);

    const pushed = firstPushOf(box, 'feature/absent');
    await pollWatchedBranches(box.deps());
    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.branch, 'feature/absent');
    assert.equal(row.kind, 'push');
    assert.equal(row.from_sha, box.box.main, 'the target tip is subtracted when the branch had no baseline');
    assert.equal(row.to_sha, pushed);
    assert.deepEqual(row.commits.map((commit) => commit.sha), [pushed]);
  } finally {
    await box.close();
  }
});

test('FR-609.4 any other watched branch baseline is its tip when it was first watched', async () => {
  const box = await pollBox();
  try {
    box.box.approveConfig({
      rules: [{ source: ['feature/*'], target: ['main', 'build/*'], merger: 'owner', profile: 'standard' }],
    });

    // The branch appears under the rule's target glob: the cycle that first sees it compares it
    // with its own tip, so nothing it already holds is reported as work nobody accounted for.
    const first = firstPushOf(box, 'build/one', { 'build.txt': 'build\n' }, 'the branch appears');
    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(watchedTip(box, 'build/one'), first);

    // From then on it is compared with that tip, and a later push is outside work.
    outsiderCommit(box, 'build/one', { 'build.txt': 'build two\n' }, 'work by somebody else');
    await pollWatchedBranches(box.deps());
    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.from_sha, first);
    assert.equal(rows[0]?.branch, 'build/one');
  } finally {
    await box.close();
  }
});

test('FR-609.4 the first push of an absent branch is not outside work when Nova made it', async () => {
  const box = await pollBox();
  try {
    const task = await box.box.create({ source: 'feature/absent' });
    assert.equal(task.source_base, null);
    const work = await box.work({ task });
    // Nova's own push is what makes the branch, so the head the cycle finds there is Nova's.
    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));

    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0, "the branch was made by Nova's own push");
    assert.equal(watchedTip(box, 'feature/absent'), work.commit);
  } finally {
    await box.close();
  }
});
