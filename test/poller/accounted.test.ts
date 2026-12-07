import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { outsiderCommit } from './helpers.ts';
import { landingRow, mergingBox, ownerMerge, pollOf, taskOf, verifiedWork } from '../landing/helpers.ts';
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

    // The landing itself is still recognised — and it is unverified, because the push the target
    // took before it is content no run judged. What the walk must not do is hide the push.
    assert.equal(landingRow(box.db, work)['verdict'], 'unverified');
    assert.equal(taskOf(box, work).state, 'COMPLETED');
    assert.equal(String(prRow(box.db, work.task.id)['state']), 'merged');
  } finally {
    await box.close();
  }
});
