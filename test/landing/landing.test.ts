import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MergeMethod } from '../../src/config/model.ts';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import type { LandingVerdict } from '../../src/landing/landing.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { latestDoneRun } from '../../src/runner/current.ts';
import { cleanUpdate, outsiderCommit } from '../poller/helpers.ts';
import { prRow } from '../stale/helpers.ts';
import {
  apiOf,
  landingRow,
  mergingBox,
  numberFor,
  pollOf,
  publishedOf,
  remoteTip,
  remoteTree,
  taskOf,
  verifiedWork,
} from './helpers.ts';

/** The landing verdict the store recorded for one task. */
function verdictOf(a: ReturnType<typeof taskOf>): LandingVerdict | null {
  return a.landing;
}

test('FR-608.1 a merge, a squash and a rebase each land the tree a run verified, and the task completes', async () => {
  for (const method of ['merge', 'squash', 'rebase'] as MergeMethod[]) {
    const box = await mergingBox({ merger: 'nova', method });
    try {
      const work = await verifiedWork(box);
      // A cycle before the merge, so the watch knows where the target stood when it moved.
      await pollOf(box);
      const run = latestDoneRun(box.db, String(prRow(box.db, work.task.id)['id']));
      assert.ok(run !== undefined);

      const merged = await runMergeQueue(box.deps());
      assert.equal(merged.filter((entry) => entry.kind === 'merged').length, 1, method);
      const pull = box.repo.pulls[0];
      assert.ok(pull !== undefined);
      const landed = pull.merge_commit_sha;
      assert.ok(landed !== null, `${method} makes a commit of its own`);

      // The merge really moved the target: the bare remote holds it, so the trees below are the
      // trees a clone reads, not a sha only the fake knows.
      assert.equal(remoteTip(box), landed);
      assert.equal(remoteTree(box, landed), run.merge_tree);

      const report = await pollOf(box);
      const row = landingRow(box.db, work);
      assert.equal(row['verdict'], 'verified', JSON.stringify(row));
      assert.equal(row['merge_commit_sha'], landed);
      assert.equal(row['landed_tree'], run.merge_tree);
      assert.equal(row['verified_tree'], run.merge_tree);

      const task = taskOf(box, work);
      assert.equal(task.state, 'COMPLETED', `${method} completes the task`);
      assert.equal(verdictOf(task), 'verified');
      // Nova's own merge is accounted work on the target, never outside work.
      assert.deepEqual(report.outside, []);
      assert.deepEqual(listOutsideWork(box.db), []);
    } finally {
      await box.close();
    }
  }
});

test('FR-608.1 a landing whose tree differs from the verified one is reported as unverified content', async () => {
  const box = await mergingBox({ merger: 'nova', method: 'squash' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    const run = latestDoneRun(box.db, String(prRow(box.db, work.task.id)['id']));
    assert.ok(run !== undefined);

    // The head moves to content no run judged, and the owner merges that.
    const head = outsiderCommit(box, work.task.source, { 'src/ok.txt': 'content no run judged\n' }, 'unjudged');
    const answer = await apiOf(box).mergePull(numberFor(box, work), { sha: head, merge_method: 'squash' });
    assert.equal(answer.ok, true, JSON.stringify(answer));

    const report = await pollOf(box);
    const row = landingRow(box.db, work);
    assert.equal(row['verdict'], 'unverified', JSON.stringify(row));
    assert.equal(row['verified_tree'], run.merge_tree, 'what the run judged is still recorded');
    assert.notEqual(row['landed_tree'], run.merge_tree, 'what landed is not what was judged');

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(verdictOf(task), 'unverified');
    assert.deepEqual(report.outside, [], 'the landing is the merge, not a push by somebody else');
  } finally {
    await box.close();
  }
});

test('FR-608.1 equal trees do not make a stale run verified: the head moved after the verdict', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    const run = latestDoneRun(box.db, String(prRow(box.db, work.task.id)['id']));
    assert.ok(run !== undefined);

    // GitHub's "update branch": the head is a merge commit of the old head and the target, and no
    // run has judged it yet (FR-609.1). Its tree is the merge result the run would build.
    const updated = cleanUpdate(box, work.task.source);
    assert.notEqual(updated, work.commit);
    await pollOf(box);
    assert.equal(String(prRow(box.db, work.task.id)['head_sha']), updated, 'the watch recorded the new head');

    const answer = await apiOf(box).mergePull(numberFor(box, work), { sha: updated, merge_method: 'squash' });
    assert.equal(answer.ok, true, JSON.stringify(answer));

    await pollOf(box);
    const row = landingRow(box.db, work);
    assert.equal(row['verdict'], 'unverified', JSON.stringify(row));
    assert.equal(row['landed_tree'], run.merge_tree, 'the trees did match, so the trees are not the reason');
    assert.equal(row['verified_tree'], null, 'a run that no longer describes the pull request compares with nothing');

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(verdictOf(task), 'unverified');
  } finally {
    await box.close();
  }
});

test('FR-608.2 a head pushed onto its target lands by direct push, completes, and is listed for the owner', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    const run = latestDoneRun(box.db, String(prRow(box.db, work.task.id)['id']));
    assert.ok(run !== undefined);
    const head = publishedOf(box, work);

    // The owner pushes the verified head onto the target instead of merging it: GitHub reports the
    // head itself as the merge commit, which is what a direct push looks like (contracts C2).
    box.git(['push', '--quiet', 'origin', `${head}:refs/heads/main`]);
    box.sync();
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined);
    assert.equal(pull.merged, true);
    assert.equal(pull.merge_commit_sha, head);

    const report = await pollOf(box);
    const row = landingRow(box.db, work);
    assert.equal(row['verdict'], 'verified', JSON.stringify(row));
    assert.equal(row['landed_tree'], run.merge_tree);

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(verdictOf(task), 'verified');

    // The push is outside work as well, and the landing keeps it off the plain push list.
    assert.deepEqual(report.outside, []);
    const outside = listOutsideWork(box.db);
    assert.equal(outside.length, 1, JSON.stringify(outside));
    const entry = outside[0];
    assert.ok(entry !== undefined);
    assert.equal(entry.kind, 'direct_push');
    assert.equal(entry.branch, 'main');
    assert.equal(entry.to_sha, head);
    assert.equal(entry.from_sha, run.target_tip, 'the range is what the push carried onto the target');

    const listed = needsDecisions(box.db).filter((item) => item.subject === entry.id);
    assert.equal(listed.length, 1, JSON.stringify(needsDecisions(box.db)));
    assert.equal(listed[0]?.kind, 'outside.direct_push');
    assert.match(listed[0]?.cause ?? '', /landed by direct push/);
  } finally {
    await box.close();
  }
});

test('FR-608.2 a direct push of a head no run judged completes with the verdict of the comparison', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);

    // The branch moves, and the head nobody judged is pushed onto the target.
    const head = outsiderCommit(box, work.task.source, { 'src/ok.txt': 'pushed without a merge\n' }, 'unjudged');
    box.git(['push', '--quiet', 'origin', `${head}:refs/heads/main`]);
    box.sync();

    await pollOf(box);
    const row = landingRow(box.db, work);
    assert.equal(row['verdict'], 'unverified', JSON.stringify(row));

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(verdictOf(task), 'unverified');
    const outside = listOutsideWork(box.db);
    assert.equal(outside.filter((entry) => entry.kind === 'direct_push').length, 1, JSON.stringify(outside));
  } finally {
    await box.close();
  }
});
