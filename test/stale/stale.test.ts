import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkEvidence, runResult } from '../evidence/helpers.ts';
import { finishRun } from '../../src/runner/evidence.ts';
import { claimRun } from '../../src/runner/queue.ts';
import { currencyOf, latestDoneRun } from '../../src/runner/current.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { publishBox } from '../publish/helpers.ts';
import type { GateEvidence } from '../../src/runner/types.ts';
import { SPEC_PATH, SPEC_TEXT } from '../tasks/helpers.ts';
import {
  approveSpecText,
  CITED,
  currencyPr,
  disclosed,
  newestStatus,
  passingRun,
  prRow,
  remoteTip,
  runRow,
  settledRun,
  targetCommit,
  verifyingBox,
  verifyStatuses,
} from './helpers.ts';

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

/** A run of one change that stopped on the test-integrity gate, waiting for the owner. */
async function needsApproval(box: Awaited<ReturnType<typeof publishBox>>) {
  const work = await box.work();
  assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
  // The target tip the run is about, so the only thing that can make it stale later is the move
  // this test makes: the judged columns are written before the evidence that freezes them.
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

test('FR-408.1 evidence is current only for the same head, target tip, spec digests and config digest', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    const run = runRow(box.db, work.claimed.run.id);
    const pr = currencyPr(box.db, work.task.id);
    const tip = remoteTip(box, 'main');
    assert.equal(currencyOf(box.db, { pr, run, cited: CITED, target_tip: tip }).current, true);

    // The head the pull request holds moved.
    const head = currencyOf(box.db, { pr: { ...pr, head_sha: 'a'.repeat(40) }, run, cited: CITED, target_tip: tip });
    assert.equal(head.current, false);
    assert.match(head.cause, /head/);

    // The target moved.
    const target = currencyOf(box.db, { pr, run, cited: CITED, target_tip: 'b'.repeat(40) });
    assert.equal(target.current, false);
    assert.match(target.cause, /target/);

    // A spec version was approved after the run.
    approveSpecText(box.box, SPEC_PATH, `${SPEC_TEXT}\n- FR-101.2 WHEN a list is written, it SHALL hold every requirement. Verify: auto\n`);
    const specs = currencyOf(box.db, { pr, run, cited: CITED, target_tip: tip });
    assert.equal(specs.current, false);
    assert.match(specs.cause, /spec/);

    // And an approved config version that is not the one the run used.
    box.box.approveConfig({ checks: {} });
    const config = currencyOf(box.db, { pr, run, cited: CITED, target_tip: tip });
    assert.equal(config.current, false);
    assert.match(config.cause, /config/);

    // The newest run of the pull request is the one the question is about.
    assert.equal(latestDoneRun(box.db, String(pr['id']))?.id, run.id);
  } finally {
    await box.close();
  }
});

/** A spec the tasks of this repo do not cite, with a requirement of its own. */
const OTHER_SPEC = `---
id: app-v2
phase: 1
---

### FR-900 A requirement nobody cited · business-rule
Source: an owner note
- FR-900.1 WHEN something else happens, it SHALL be listed. Verify: auto
`;

test('FR-408.1 approving a spec the task does not cite leaves its evidence current', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    const run = runRow(box.db, work.claimed.run.id);
    const pr = currencyPr(box.db, work.task.id);
    assert.equal(currencyOf(box.db, { pr, run, cited: CITED, target_tip: remoteTip(box, 'main') }).current, true);

    // A whole new spec version is approved, holding requirements the task never cited.
    approveSpecText(box.box, 'docs/specs/other.md', OTHER_SPEC);

    const tier = currencyOf(box.db, { pr, run, cited: CITED, target_tip: remoteTip(box, 'main') });
    assert.equal(tier.current, true, 'a spec nobody cited is not what the evidence is about');
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), [], 'nothing is verified again');
    assert.equal(newestStatus(box, work.commit)?.state, 'success');
  } finally {
    await box.close();
  }
});

test('FR-408.2 a stale run of a verified pull request is set pending and verified again at the current inputs', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    assert.equal(newestStatus(box, work.commit)?.state, 'success');
    const stale = targetCommit(box);

    const entries = await reverifyStalePullRequests(box.deps());
    const entry = entries.find((item) => item.key === work.task.key);
    assert.ok(entry !== undefined, JSON.stringify(entries));
    assert.equal(entry.requeued, true);
    assert.match(entry.cause, /target/);

    // The status is pending, and says why it is being verified again.
    const pending = newestStatus(box, work.commit);
    assert.ok(pending !== undefined);
    assert.equal(pending.state, 'pending');
    assert.match(pending.description, /re-verifying: the target moved/);

    // A run is waiting for it, and the pull request says so; the task keeps its state until the
    // run takes it.
    const queued = box.db.prepare("SELECT id, head FROM runs WHERE pr_id = ? AND state = 'queued'").all(String(prRow(box.db, work.task.id)['id'])) as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      queued.map((row) => row['head']),
      [work.commit],
    );
    assert.equal(prRow(box.db, work.task.id)['state'], 'queued');
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED');

    // A second cycle finds nothing more to do: re-verification does not start runs of its own.
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), []);

    // The run takes the change at the inputs that bind now, and the evidence it writes is current.
    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null);
    assert.equal(claimed.run.head, work.commit);
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFYING');
    const verified = await box.verify(claimed);
    assert.equal(verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind, 'verified');
    await disclosed(box, { ...work, claimed });

    const run = runRow(box.db, claimed.run.id);
    assert.equal(run.target_tip, stale);
    const tier = currencyOf(box.db, { pr: currencyPr(box.db, work.task.id), run, cited: CITED, target_tip: remoteTip(box, 'main') });
    assert.equal(tier.current, true, tier.cause);

    // Pushing the new merge result did not start another run.
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), []);
    const runs = box.db.prepare("SELECT state FROM runs WHERE pr_id = ? ORDER BY rowid").all(String(run.pr_id)) as Array<Record<string, unknown>>;
    assert.deepEqual(
      runs.map((row) => row['state']),
      ['done', 'done'],
      'the stale check started one run, not a chain of them',
    );
  } finally {
    await box.close();
  }
});

test('FR-408.2 a stale run of a pull request waiting for the owner is verified again as well', async () => {
  const box = await verifyingBox();
  try {
    const work = await needsApproval(box);
    targetCommit(box);

    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((item) => item.key === work.task.key)?.requeued, true);

    const pending = newestStatus(box, work.commit);
    assert.ok(pending !== undefined);
    assert.equal(pending.state, 'pending');
    assert.match(pending.description, /re-verifying: the target moved/);
    assert.equal(prRow(box.db, work.task.id)['state'], 'queued');
  } finally {
    await box.close();
  }
});

test('FR-408.2 a stale run of a pull request in another state keeps its status and starts no run', async () => {
  const box = await verifyingBox();
  try {
    const work = await settledRun(box, 'changes_requested', { files: { 'src/other.txt': 'not the file the check reads\n' } });
    await disclosed(box, work);
    const before = verifyStatuses(box, work.commit);
    assert.equal(before.at(-1)?.state, 'failure');

    targetCommit(box);
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), []);

    assert.equal(verifyStatuses(box, work.commit).length, before.length, 'no status was posted');
    const runs = box.db.prepare("SELECT state FROM runs WHERE pr_id = ?").all(String(prRow(box.db, work.task.id)['id'])) as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      runs.map((row) => row['state']),
      ['done'],
      'no run was queued',
    );
  } finally {
    await box.close();
  }
});

test('FR-408.2 a run whose inputs still bind is left alone', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), [], 'nothing moved, so nothing is verified again');
    assert.deepEqual(await reverifyStalePullRequests(box.deps()), []);
    assert.equal(newestStatus(box, work.commit)?.state, 'success');
  } finally {
    await box.close();
  }
});
