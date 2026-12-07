import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { finishRun } from '../../src/runner/evidence.ts';
import { claimRun } from '../../src/runner/queue.ts';
import { loadTask } from '../../src/tasks/store.ts';
import type { GateEvidence } from '../../src/runner/types.ts';
import { checkEvidence, runResult } from '../evidence/helpers.ts';
import type { PublishBox, SubmittedWork } from '../publish/helpers.ts';
import { remoteTip, runRow } from '../stale/helpers.ts';
import { landingRow, mergingBox, ownerMerge, pollOf, publishedOf, taskOf } from './helpers.ts';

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

    // The read that made the change stale answered before the merge landed, so the change is
    // judged again — and this run's target already holds the work it judges.
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((entry) => entry.key === work.task.key)?.requeued, true, JSON.stringify(entries));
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
