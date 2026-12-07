import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork, notReverifiedRequirements } from '../../src/poller/outside.ts';
import { ulid } from '../../src/store/id.ts';
import { foreignCommit } from '../stale/helpers.ts';
import { landedTask, outsiderCommit, pollBox, publishedWork, pushOf, watchedTip } from './helpers.ts';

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

test('FR-609.1 a head Nova force-pushed with a lease is not outside work', async () => {
  const box = await pollBox();
  try {
    const first = await box.box.create({ source: 'feature/owned' });
    const one = await box.work({ task: first });
    assert.equal((await pushOf(box, one)).kind, 'pushed');
    // The watch has seen Nova's own push, so the rewritten head is compared with it.
    await pollWatchedBranches(box.deps());
    assert.equal(watchedTip(box, one.task.source), one.commit);

    // The branch is free again, and the next attempt branches from the target: its commit does
    // not descend from what the branch holds, so Nova replaces the head with a lease.
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(one.task.id);
    const task = await box.box.create({ source: 'feature/owned' });
    const two = await box.work({ task, from: 'target' });
    const forced = await pushOf(box, two);
    assert.deepEqual(forced, { kind: 'pushed', created: true, forced: true }, JSON.stringify(forced));

    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0, 'Nova itself rewrote the head');
    assert.equal(watchedTip(box, 'feature/owned'), two.commit);
  } finally {
    await box.close();
  }
});

test('FR-609.1 a push nobody answered counts as Nova own while the branch holds it', async () => {
  const box = await pollBox();
  try {
    const work = await box.work();
    // The push landed and its answer was lost: the row stays an intent, and the branch holds the
    // commit, so the head the cycle finds there is the one Nova pushed.
    box.git(['push', '--quiet', 'origin', `${work.commit}:refs/heads/${work.task.source}`]);
    box.sync();
    box.db
      .prepare(
        "INSERT INTO pushes (id, repo_id, branch, sha, created_branch, state, created_at) VALUES (?, ?, ?, ?, 1, 'intent', ?)",
      )
      .run(ulid(new Date(box.clock.now()).getTime()), box.box.repoId, work.task.source, work.commit, new Date(box.clock.now()).toISOString());

    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0);
    assert.equal(watchedTip(box, work.task.source), work.commit);
  } finally {
    await box.close();
  }
});

test('FR-609.1 a tip the clone cannot read is skipped, and its tip is not written down', async () => {
  const box = await pollBox();
  try {
    const work = await box.work();
    assert.equal(watchedTip(box, work.task.source), undefined);
    // The remote reports a head whose object nobody has, as a force-push between the listing and
    // the fetch leaves: the fetch cannot bring it, so nothing can be judged about it.
    writeFileSync(
      join(box.box.remotes, 'app.git', 'refs', 'heads', work.task.source),
      `${'0123456789'.repeat(4)}\n`,
    );

    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0);
    assert.equal(watchedTip(box, work.task.source), undefined, 'a branch that could not be read notes no tip');
    assert.ok(report.problems.length > 0, 'the branch that could not be read is reported');
  } finally {
    await box.close();
  }
});
