import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { withTx } from '../../src/store/db.ts';
import {
  listOutsideWork,
  outsideRowsNaming,
  recordOutsideWork,
  retireOutsideWork,
  withoutCommits,
} from '../../src/poller/outside.ts';
import { outsiderCommit } from './helpers.ts';
import { landingRow, mergingBox, numberFor, ownerMerge, pollOf, taskOf, verifiedWork } from '../landing/helpers.ts';
import { prRow } from '../stale/helpers.ts';

test('FR-609.1 a merge the watch could not recognise yet is not left as outside work', async () => {
  const box = await mergingBox({ merger: 'nova', method: 'merge' });
  try {
    const work = await verifiedWork(box);
    // A cycle before the merge, so the watch knows where the target stood when it moved.
    await pollOf(box);

    const entries = await runMergeQueue(box.deps());
    assert.equal(entries.filter((entry) => entry.kind === 'merged').length, 1, JSON.stringify(entries));

    // The read of the pull request after the merge does not answer, so the walk cannot know the
    // target moved with a merge: it records the merge as somebody else's work.
    box.fake.fail({ match: '/repos/acme/app/pulls/1', status: 422, times: 1 });
    const blind = await pollOf(box);
    assert.equal(blind.outside.length, 1, JSON.stringify(blind.outside));
    assert.equal(listOutsideWork(box.db).length, 1, 'the walk recorded the target moving');

    // The next read answers. The landing it recognises is the account of that commit, so the row
    // the walk wrote goes in the same transaction.
    await pollOf(box);
    assert.deepEqual(listOutsideWork(box.db), [], 'the merge is not work the owner has to acknowledge');
    assert.equal(landingRow(box.db, work)['verdict'], 'verified', 'the landing is still compared and kept');
    assert.equal(taskOf(box, work).state, 'COMPLETED');
  } finally {
    await box.close();
  }
});

test('FR-609.2 a direct push under a landing is recorded, and the landing does not hide it', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);

    // Somebody pushes straight to the target, and a landing goes on top of that push before the
    // next cycle reads anything: the tip the walk meets is the merge, not the push.
    const pushed = outsiderCommit(box, 'main', { 'src/pushed.txt': 'pushed without a merge\n' }, 'pushed straight to the target');
    const merged = await ownerMerge(box, work, 'squash');
    assert.notEqual(merged, pushed);

    const report = await pollOf(box);
    assert.equal(report.outside.length, 1, JSON.stringify(report.outside));
    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const entry = rows[0];
    assert.ok(entry !== undefined);
    assert.equal(entry.branch, 'main');
    assert.equal(entry.kind, 'push');
    assert.deepEqual(entry.commits.map((commit) => commit.sha), [pushed], 'the push below the landing is what was recorded');
    assert.equal(entry.to_sha, merged, 'the row ends at the tip the branch holds');
    assert.deepEqual(entry.files, ['src/pushed.txt'], 'the row lists what the push changed, not what the landing above it did');

    // The landing itself is still recognised — and it is unverified, because the push the target
    // took before it is content no run judged. What the walk must not do is hide the push.
    assert.equal(landingRow(box.db, work)['verdict'], 'unverified');
    assert.equal(taskOf(box, work).state, 'COMPLETED');
    assert.equal(String(prRow(box.db, work.task.id)['state']), 'merged');
  } finally {
    await box.close();
  }
});

test('FR-609.1 a landing retires only the commit it made, and the push it was made on stays', async () => {
  const box = await mergingBox({ merger: 'owner', method: 'merge' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);

    // Somebody pushes straight to the target, and the owner merges the pull request on top of
    // that push: the merge commit GitHub makes has the push as its first parent.
    const pushed = outsiderCommit(box, 'main', { 'src/pushed.txt': 'pushed without a merge\n' }, 'pushed straight to the target');
    const merged = await ownerMerge(box, work, 'merge');
    assert.notEqual(merged, pushed);

    // The read of the pull request does not answer, so the walk records one row carrying both
    // the merge GitHub made and the push it was made on.
    box.fake.fail({ match: '/repos/acme/app/pulls/1', status: 422, times: 1 });
    const blind = await pollOf(box);
    assert.equal(blind.outside.length, 1, JSON.stringify(blind.outside));
    const before = listOutsideWork(box.db);
    assert.equal(before.length, 1, JSON.stringify(before));
    assert.deepEqual(before[0]?.commits.map((commit) => commit.sha), [merged, pushed], 'one row, both commits');

    // The read that answers recognises the landing. Only the commit the landing made is retired:
    // the push it was made on is still work the owner has to see, with its own files.
    await pollOf(box);
    const after = listOutsideWork(box.db);
    assert.equal(after.length, 1, JSON.stringify(after));
    const entry = after[0];
    assert.ok(entry !== undefined);
    assert.equal(entry.kind, 'push');
    assert.deepEqual(entry.commits.map((commit) => commit.sha), [pushed], 'the push is kept, the landing commit is not reported');
    assert.equal(entry.to_sha, pushed, 'the row ends at what is still reported');
    assert.deepEqual(entry.files, ['src/pushed.txt'], 'and lists the files of that push only');
    assert.equal(landingRow(box.db, work)['verdict'], 'unverified', 'the landing is still compared and kept');
    assert.equal(taskOf(box, work).state, 'COMPLETED');
  } finally {
    await box.close();
  }
});

test('FR-609.1 a rewrite is not unmade by retiring the landing commit from it', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const at = new Date(box.clock.now());
    const landing = 'a'.repeat(40);
    const pushed = 'b'.repeat(40);
    const commit = (sha: string, subject: string) => ({ sha, author: 'Somebody Else', email: 'somebody@example.test', subject });
    const repoId = box.box.repoId;

    // A rewrite the branch took, and a push row with nothing but the landing commit in it.
    const rewrite = recordOutsideWork(
      box.db,
      {
        repo_id: repoId,
        branch: 'main',
        from_sha: 'c'.repeat(40),
        to_sha: landing,
        commits: [commit(landing, 'the merge'), commit(pushed, 'a push')],
        files: ['src/pushed.txt'],
        touched: [],
        kind: 'rewrite',
      },
      at,
    );
    const onlyLanding = recordOutsideWork(
      box.db,
      {
        repo_id: repoId,
        branch: 'main',
        from_sha: 'c'.repeat(40),
        to_sha: landing,
        commits: [commit(landing, 'the merge')],
        files: [],
        touched: [],
        kind: 'push',
      },
      at,
    );

    // A row that ends above the landing, with an outsider commit on top of it, carries the
    // landing's commit all the same.
    const above = 'd'.repeat(40);
    const endsAbove = recordOutsideWork(
      box.db,
      {
        repo_id: repoId,
        branch: 'main',
        from_sha: 'c'.repeat(40),
        to_sha: above,
        commits: [commit(above, 'a push on top'), commit(landing, 'the merge')],
        files: ['src/pushed.txt'],
        touched: [],
        kind: 'push',
      },
      at,
    );

    // The row is found by the commit it names, not only by the tip it ends at.
    assert.deepEqual(
      outsideRowsNaming(box.db, repoId, 'main', landing).map((row) => row.id).sort(),
      [onlyLanding.id, rewrite.id, endsAbove.id].sort(),
    );

    const plan = withoutCommits(rewrite, new Set([landing]));
    assert.deepEqual(plan.commits.map((entry) => entry.sha), [pushed], 'what the rewrite still reports');
    assert.equal(plan.remove, false, 'a rewrite is the fact that the branch no longer held where it was: it stays');
    const empty = withoutCommits(onlyLanding, new Set([landing]));
    assert.equal(empty.remove, true, 'a push with nothing left in it goes');

    // Applying it leaves the rewrite with the commit that is not the landing's, and removes the
    // row that has nothing left.
    withTx(box.db, (tx) =>
      retireOutsideWork(
        tx,
        [
        {
          id: rewrite.id,
          kind: 'rewrite',
          from_sha: rewrite.from_sha,
          to_sha: pushed,
          commits: plan.commits,
          files: ['src/pushed.txt'],
          touched: [],
          remove: false,
        },
        {
          id: onlyLanding.id,
          kind: 'push',
          from_sha: onlyLanding.from_sha,
          to_sha: landing,
          commits: empty.commits,
          files: onlyLanding.files,
          touched: onlyLanding.touched,
          remove: true,
        },
      ],
        at,
      ),
    );
    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 2, JSON.stringify(rows));
    const kept = rows.find((row) => row.id === rewrite.id);
    assert.ok(kept !== undefined, 'the rewrite is still reported');
    assert.equal(kept.kind, 'rewrite');
    assert.deepEqual(kept.commits.map((entry) => entry.sha), [pushed]);
    assert.ok(rows.some((row) => row.id === endsAbove.id), 'the row that ends above the landing is still reported');
  } finally {
    await box.close();
  }
});

/** Verified work on a branch that already held two commits, so a rebase of it is a chain. */
async function workOnTwoCommits(box: Awaited<ReturnType<typeof mergingBox>>) {
  const task = await box.box.create({ source: 'feature/two', target: 'main' });
  box.git(['fetch', '--quiet', 'origin']);
  box.git(['checkout', '--quiet', '-B', task.source, 'origin/main']);
  const identity = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];
  box.box.write('src/first.txt', 'the first commit\n');
  box.git(['add', 'src/first.txt']);
  box.git([...identity, 'commit', '--quiet', '-m', 'feat: a first commit']);
  box.box.write('src/second.txt', 'the second commit\n');
  box.git(['add', 'src/second.txt']);
  box.git([...identity, 'commit', '--quiet', '-m', 'feat: a second commit']);
  box.git(['push', '--quiet', 'origin', task.source]);
  box.sync();
  return verifiedWork(box, 'verified', { task });
}

test('FR-609.1 a rebase landing of more than one commit is not outside work', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await workOnTwoCommits(box);
    await pollOf(box);

    const merged = await ownerMerge(box, work, 'rebase');
    assert.notEqual(merged, '', 'GitHub made the rebase commit');

    const report = await pollOf(box);
    assert.deepEqual(report.outside.filter((entry) => entry.branch === 'main'), [], 'a rebase landing carries its own commits');
    assert.deepEqual(
      listOutsideWork(box.db).filter((entry) => entry.branch === 'main'),
      [],
      'nothing on the target is outside work',
    );
    assert.equal(landingRow(box.db, work)['merge_commit_sha'], merged);
  } finally {
    await box.close();
  }
});

test('FR-609.1 a rebase landing recorded while its read failed is retired whole', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await workOnTwoCommits(box);
    await pollOf(box);
    await ownerMerge(box, work, 'rebase');

    box.fake.fail({ match: `/repos/acme/app/pulls/${String(numberFor(box, work))}`, status: 422, times: 1 });
    await pollOf(box);
    const before = listOutsideWork(box.db).filter((entry) => entry.branch === 'main');
    assert.equal(before.length, 1, JSON.stringify(before));
    assert.ok((before[0]?.commits.length ?? 0) > 1, 'the walk recorded the whole chain');

    await pollOf(box);
    assert.deepEqual(
      listOutsideWork(box.db).filter((entry) => entry.branch === 'main'),
      [],
      'every commit of the rebase is the landing',
    );
  } finally {
    await box.close();
  }
});

test('FR-609.2 a push under a rebase landing of several commits stays reported, alone', async () => {
  for (const readFails of [false, true]) {
    const box = await mergingBox({ merger: 'owner' });
    try {
      const work = await workOnTwoCommits(box);
      await pollOf(box);
      const pushed = outsiderCommit(box, 'main', { 'src/pushed.txt': 'pushed without a merge\n' }, 'pushed straight to the target');
      await ownerMerge(box, work, 'rebase');

      if (readFails) {
        box.fake.fail({ match: `/repos/acme/app/pulls/${String(numberFor(box, work))}`, status: 422, times: 1 });
        await pollOf(box);
      }
      await pollOf(box);
      const rows = listOutsideWork(box.db).filter((entry) => entry.branch === 'main');
      assert.equal(rows.length, 1, `readFails=${String(readFails)} ${JSON.stringify(rows)}`);
      assert.deepEqual(rows[0]?.commits.map((commit) => commit.sha), [pushed], `readFails=${String(readFails)}`);
      assert.deepEqual(rows[0]?.files, ['src/pushed.txt'], `readFails=${String(readFails)}`);
    } finally {
      await box.close();
    }
  }
});
