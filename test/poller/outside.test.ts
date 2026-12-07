import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork, notReverifiedRequirements } from '../../src/poller/outside.ts';
import { foreignCommit } from '../stale/helpers.ts';
import { landedTask, outsiderCommit, pollBox, publishedWork, watchedTip } from './helpers.ts';

test('FR-609.1 a push Nova made is not outside work', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0, 'the push Nova made carried the branch itself');
    assert.equal(watchedTip(box, work.task.source), work.commit);
  } finally {
    await box.close();
  }
});

test('FR-609.2 outside work records its commits and author, its touched requirements and a decision', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    // A task that completed earlier cited FR-101, and the change it landed is the same file the
    // outside commit changes.
    landedTask(box, ['FR-101'], work.commit);

    const pushed = outsiderCommit(box, work.task.source, { 'src/ok.txt': 'somebody else\n' }, 'work by somebody else');
    const report = await pollWatchedBranches(box.deps());
    assert.equal(report.outside.length, 1);

    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.branch, work.task.source);
    assert.equal(row.kind, 'push');
    assert.equal(row.from_sha, work.commit, 'the recorded change starts at the tip the watch last saw');
    assert.equal(row.to_sha, pushed);
    assert.deepEqual(row.commits.map((commit) => commit.sha), [pushed]);
    assert.deepEqual(row.commits.map((commit) => commit.author), ['Somebody Else']);
    assert.deepEqual(row.commits.map((commit) => commit.subject), ['work by somebody else']);
    assert.deepEqual(row.files, ['src/ok.txt']);
    assert.deepEqual(row.touched, ['FR-101'], 'the requirement a completed task cited on that file');
    assert.equal(row.ack_decision_id, null);

    assert.deepEqual(notReverifiedRequirements(box.db, box.box.repoId), ['FR-101']);

    const items = needsDecisions(box.db).filter((item) => item.subject === row.id);
    assert.equal(items.length, 1, 'the change is listed under "needs your decision"');
    assert.equal(items[0]?.kind, 'outside.push');
    assert.match(items[0]?.cause ?? '', /Somebody Else/, 'the list names the author');
    assert.match(items[0]?.cause ?? '', /FR-101/, 'the list names what is not re-verified');
    assert.match(items[0]?.cause ?? '', new RegExp(row.id), 'the list says how to acknowledge it');

    // The same change is not recorded again on the next cycle.
    const again = await pollWatchedBranches(box.deps());
    assert.deepEqual(again.outside, []);
    assert.equal(listOutsideWork(box.db).length, 1);
    assert.equal(watchedTip(box, work.task.source), pushed);
  } finally {
    await box.close();
  }
});

test('FR-609.1 a branch whose history was rewritten is outside work, and the whole change is recorded', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    await pollWatchedBranches(box.deps());
    const before = watchedTip(box, work.task.source);
    assert.equal(before, work.commit);

    // A commit built on the target and force-pushed onto the branch: the tip the watch knew is
    // no longer part of the branch at all.
    const rewritten = foreignCommit(box, work.task.source);
    const report = await pollWatchedBranches(box.deps());
    assert.equal(report.outside.length, 1);
    const row = listOutsideWork(box.db)[0];
    assert.ok(row !== undefined);
    assert.equal(row.kind, 'rewrite');
    assert.equal(row.from_sha, work.commit);
    assert.equal(row.to_sha, rewritten);
    assert.ok(row.commits.some((commit) => commit.sha === rewritten), 'the commit that replaced the branch is recorded');
    assert.equal(watchedTip(box, work.task.source), rewritten);
  } finally {
    await box.close();
  }
});
