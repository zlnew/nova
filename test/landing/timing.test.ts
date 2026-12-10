import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishSubmission } from '../../src/publish/publish.ts';
import { finishRun } from '../../src/runner/evidence.ts';
import { claimRun, enqueueRun, type RunRow } from '../../src/runner/queue.ts';
import { loadTask } from '../../src/tasks/store.ts';
import type { GateEvidence } from '../../src/runner/types.ts';
import { checkEvidence, runResult } from '../evidence/helpers.ts';
import type { PublishBox, SubmittedWork } from '../publish/helpers.ts';
import { prRow, remoteTip, runRow } from '../stale/helpers.ts';
import { judgedAfterMerge, landingRow, mergingBox, ownerMerge, pollOf, publishedOf, taskOf } from './helpers.ts';

/** The gates of a run whose only failure is the owner's to answer. */
function weakenedTest(): GateEvidence {
  const at = new Date().toISOString();
  return {
    gate: 'test-integrity',
    result: 'FAIL',
    findings: [{ file: 'test/math.test.ts', line: 5, kind: 'expected_changed', text: 'the expected value changed' }],
    summary: 'test/math.test.ts: the expected value changed',
    started_at: at,
    ended_at: at,
    artifacts: [],
  };
}

/** A submitted change whose run stopped on the test-integrity gate, waiting for the owner. */
async function needsApproval(box: PublishBox): Promise<SubmittedWork> {
  const work = await box.work();
  assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
  box.db
    .prepare("UPDATE runs SET target_tip = ? WHERE id = ? AND state = 'running'")
    .run(remoteTip(box, 'main'), work.claimed.run.id);
  const blobs = box.box.env.blobs;
  assert.ok(blobs !== undefined, 'the sandbox has a blob store');
  const result = runResult(work.claimed, {
    checks: [checkEvidence(box.box, 'unit', 'PASS')],
    gates: [weakenedTest()],
  });
  const finished = finishRun(box.db, {
    run_id: work.claimed.run.id,
    result,
    config_digest: work.claimed.config_digest,
    spec_digests: work.claimed.spec_digests,
    blobs,
    owner_review: work.claimed.profile.owner_review,
    now: new Date(box.clock.now()),
    aborted: false,
  });
  assert.equal(finished.kind === 'done' ? finished.outcome : finished.kind, 'needs_approval', JSON.stringify(finished));
  assert.equal(loadTask(box.db, work.task.key).state, 'NEEDS_APPROVAL');
  return work;
}

test('FR-608.1 a run that judged the target after the merge never decides the landing', async () => {
  const box = await mergingBox({ merger: 'owner', method: 'merge' });
  try {
    const work = await needsApproval(box);
    // A cycle before the merge, so the watch knows where the target stood when it moved.
    await pollOf(box);
    assert.notEqual(publishedOf(box, work), '', 'the head the owner merges is a commit');

    const merged = await ownerMerge(box, work, 'merge');
    assert.notEqual(merged, '', 'GitHub made a merge commit');

    // A run was queued for the change before the merge landed — a submission, or a run a restart
    // picked up — and it is claimed after it: what it judges is a target that already holds the
    // work. Nothing a stale check does reaches a merged pull request, so this is the run that
    // finds itself on the far side of the merge.
    enqueueRun(box.db, {
      pr_id: String(prRow(box.db, work.task.id)['id']),
      head: publishedOf(box, work),
      config_digest: work.claimed.config_digest,
      now: new Date(box.clock.now()),
    });
    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null, 'the queued run is claimed');
    const judged = await box.verify(claimed);
    assert.equal(
      judged.finished.kind === 'done' ? judged.finished.outcome : judged.finished.kind,
      'verified',
      'the later run passed: nothing was left for it to compare the work with',
    );
    assert.equal(runRow(box.db, claimed.run.id).target_tip, merged, 'the run judged a target that already held the merge');

    await pollOf(box);
    const row = landingRow(box.db, work);
    assert.equal(row['verdict'], 'unverified', JSON.stringify(row));
    assert.equal(row['verified_tree'], null, 'a run that judged the target after the merge compares with nothing');
    assert.equal(row['landed_tree'], runRow(box.db, claimed.run.id).merge_tree, 'what landed is what that run built');

    const task = taskOf(box, work);
    assert.equal(task.state, 'COMPLETED', 'the landing still completes the task');
    assert.equal(task.landing, 'unverified', 'work that was not verified when it merged does not land verified');
  } finally {
    await box.close();
  }
});

test('FR-608.1 an ancestry answer that could not be read never lets a run decide a landing', async () => {
  const run = { target_tip: 'a'.repeat(40), head: 'b'.repeat(40) } as unknown as RunRow;
  const merge = 'c'.repeat(40);
  // The merge commit is an ancestor of what the run judged: the run happened after the merge.
  assert.equal(
    await judgedAfterMerge({ ancestor: async (a, b) => a === merge && b === run.target_tip }, run, merge),
    true,
  );
  // A target tip that is the merge itself.
  assert.equal(await judgedAfterMerge({ ancestor: async () => false }, { ...run, target_tip: merge }, merge), true);
  // Neither answer could be read: nothing says the run judged before the merge, so it decides nothing.
  assert.equal(await judgedAfterMerge({ ancestor: async () => null }, run, merge), true);
  // A read that answered says the run judged a target the merge is not in.
  assert.equal(await judgedAfterMerge({ ancestor: async () => false }, run, merge), false);
});
