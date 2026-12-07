import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishOutcome, publishSubmission } from '../../src/publish/publish.ts';
import { pushFastForward } from '../../src/publish/push.ts';
import { currencyOf, latestDoneRun } from '../../src/runner/current.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import {
  currencyPr,
  disclosed,
  foreignCommit,
  parentsOf,
  passingRun,
  prRow,
  remoteTip,
  runRow,
  targetCommit,
} from './helpers.ts';

/** A passing change whose target moved first, so its merge result is a commit of its own. */
async function runWithMergeResult(box: PublishBox): Promise<SubmittedWork> {
  const work = await box.work();
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  assert.equal(remoteTip(box, work.task.source), work.commit, 'the submission was pushed before the run');
  targetCommit(box);
  const verified = await box.verify(work.claimed);
  assert.equal(verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind, 'verified');
  return work;
}

test('FR-601.2 a passing run pushes its merge result to the task branch as a fast-forward of that head', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const before = runRow(box.db, work.claimed.run.id);
    const merge = String(before.merge_result);
    assert.notEqual(merge, before.head, 'the run merged the target into the head');
    assert.equal(before.published, null, 'nothing is published until the disclosure step runs');
    assert.equal(remoteTip(box, work.task.source), work.commit, 'the branch holds the submitted head');

    await disclosed(box, work);

    const after = runRow(box.db, work.claimed.run.id);
    assert.equal(after.published, merge, 'the run records the merge result as published');
    assert.equal(remoteTip(box, work.task.source), merge, 'the branch holds the merge result now');
    assert.deepEqual(parentsOf(box, merge), [work.commit, String(after.target_tip)], 'the merge result joins the head to the target tip');

    // It is recorded as a push of Nova's own, and one that created no branch.
    const rows = box.db.prepare('SELECT state, created_branch FROM pushes WHERE sha = ?').all(merge) as Array<Record<string, unknown>>;
    assert.deepEqual(
      rows.map((row) => [row['state'], Number(row['created_branch'])]),
      [['done', 0]],
      JSON.stringify(rows),
    );

    // The pull request row follows the branch it belongs to, and its content head is still the submission.
    const pr = prRow(box.db, work.task.id);
    assert.equal(pr['head_sha'], merge);
    assert.equal(pr['content_head'], work.commit);

    // What a person sees is posted on the commit that will land.
    const status = (box.repo.statuses.get(merge) ?? []).filter((entry) => entry.context === 'nova/verify').at(-1);
    assert.ok(status !== undefined, 'the merge result carries a status');
    assert.equal(status.state, 'success');
  } finally {
    await box.close();
  }
});

test('FR-601.2 the push of the merge result does not make the run stale', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    await disclosed(box, work);

    const run = runRow(box.db, work.claimed.run.id);
    const tier = currencyOf(box.db, { pr: currencyPr(box.db, work.task.id), run, target_tip: remoteTip(box, 'main') });
    assert.equal(tier.current, true, tier.cause);
    assert.match(run.published ?? '', /^[0-9a-f]{40}$/);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a merge result equal to the head is not pushed, and the head is what the run publishes', async () => {
  const box = await publishBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);

    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.merge_result, run.head);
    assert.equal(run.published, run.head);
    assert.equal(remoteTip(box, work.task.source), work.commit);
    const pushes = box.db.prepare('SELECT state FROM pushes').all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      pushes.map((row) => row['state']),
      ['done'],
      'only the submission was pushed',
    );

    const tier = currencyOf(box.db, { pr: currencyPr(box.db, work.task.id), run, target_tip: remoteTip(box, 'main') });
    assert.equal(tier.current, true, tier.cause);
  } finally {
    await box.close();
  }
});

test('FR-601.2 the merge result is pushed only as a fast-forward: a branch that moved elsewhere is refused, never forced', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    const foreign = foreignCommit(box, work.task.source);

    const outcome = await publishOutcome(box.deps(), work.claimed);
    assert.equal(outcome.kind, 'push-failed', JSON.stringify(outcome));

    assert.equal(remoteTip(box, work.task.source), foreign, 'somebody else\'s commit is still there');
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.published, null, 'nothing is published when the push did not land');
    // Nothing was even attempted: a branch holding another commit of its own is not pushed at.
    const attempts = box.db.prepare('SELECT state FROM pushes WHERE sha = ?').all(merge) as Array<Record<string, unknown>>;
    assert.deepEqual(attempts, [], 'no attempt is recorded for a push that was never made');
  } finally {
    await box.close();
  }
});

test('FR-601.2 the merge result is never pushed to the default branch or one the config protects', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    const mainBefore = remoteTip(box, 'main');

    const refused = await pushFastForward({
      db: box.db,
      clone: bareClonePath(box.layout.clones, box.box.repoId),
      localPath: box.box.clone,
      repoId: box.box.repoId,
      branch: 'main',
      commit: merge,
      expected: work.commit,
      now: new Date(box.clock.now()),
      taskId: work.task.id,
      env: box.env,
    });
    assert.equal(refused.kind, 'failed', JSON.stringify(refused));
    assert.match(refused.kind === 'failed' ? refused.cause : '', /default branch/);
    assert.equal(remoteTip(box, 'main'), mainBefore, 'the target did not move');
  } finally {
    await box.close();
  }
});

test('FR-601.2 a cancelled task gets no push of its merge result', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(work.task.id);

    const outcome = await publishOutcome(box.deps(), work.claimed);
    assert.equal(outcome.kind, 'skipped', JSON.stringify(outcome));
    assert.equal(remoteTip(box, work.task.source), work.commit, 'the branch holds only the submission');
    assert.equal(runRow(box.db, work.claimed.run.id).published, null);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a step that runs twice after a restart pushes once and keeps the verdict', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    await disclosed(box, work);
    const merge = String(runRow(box.db, work.claimed.run.id).published);

    // A restart loses the fact that the disclosure ran, not the run: the step is run again.
    const again = await publishOutcome(box.deps(), work.claimed);
    assert.equal(again.kind, 'status', JSON.stringify(again));

    const rows = box.db.prepare('SELECT state FROM pushes WHERE sha = ?').all(merge) as Array<Record<string, unknown>>;
    assert.deepEqual(
      rows.map((row) => row['state']),
      ['done'],
      'the merge result was pushed once',
    );
    assert.equal(remoteTip(box, work.task.source), merge);
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.outcome, 'verified', 'the verdict is still there');
    assert.equal(run.published, merge);
    assert.equal(latestDoneRun(box.db, run.pr_id)?.id, run.id);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a merge result withheld from a protected branch leaves the task where it was', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    // The owner protects the task's own branch pattern, so Nova may not push there.
    box.box.approveConfig({ protected_sources: ['feature/**'] });
    const outcome = await publishOutcome(box.deps(), work.claimed);
    assert.equal(outcome.kind, 'push-failed', JSON.stringify(outcome));
    assert.equal(remoteTip(box, work.task.source), work.commit);
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED', 'the run\'s verdict stands');
  } finally {
    await box.close();
  }
});
