import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { publishOutcome, publishSubmission, resumePublishing } from '../../src/publish/publish.ts';
import { MAX_MERGE_PUSH_ATTEMPTS } from '../../src/publish/merged.ts';
import { pushFastForward } from '../../src/publish/push.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { claimRun } from '../../src/runner/queue.ts';
import { currencyOf, latestDoneRun } from '../../src/runner/current.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { waitFor } from '../process/helpers.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import {
  CITED,
  currencyPr,
  disclosed,
  foreignCommit,
  hideRemote,
  newestStatus,
  parentsOf,
  passingRun,
  prRow,
  pushMarker,
  remoteHook,
  remoteTip,
  runRow,
  targetCommit,
  verifyStatuses,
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

/** The `pushes` rows one commit has, in the order they were written. */
function pushRows(box: PublishBox, sha: string): Array<Record<string, unknown>> {
  return box.db.prepare('SELECT state FROM pushes WHERE sha = ? ORDER BY rowid').all(sha) as Array<Record<string, unknown>>;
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
    assert.deepEqual(
      pushRows(box, merge).map((row) => [row['state']]),
      [['done']],
      JSON.stringify(pushRows(box, merge)),
    );
    const created = box.db.prepare('SELECT created_branch FROM pushes WHERE sha = ?').get(merge) as Record<string, unknown>;
    assert.equal(Number(created['created_branch']), 0);

    // The pull request row follows the branch it belongs to, and its content head is still the submission.
    const pr = prRow(box.db, work.task.id);
    assert.equal(pr['head_sha'], merge);
    assert.equal(pr['content_head'], work.commit);

    // What a person sees is posted on the commit that will land.
    const status = newestStatus(box, merge);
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
    const tier = currencyOf(box.db, { pr: currencyPr(box.db, work.task.id), run, cited: CITED, target_tip: remoteTip(box, 'main') });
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
    assert.deepEqual(
      pushRows(box, String(run.published)).map((row) => row['state']),
      ['done'],
      'only the submission was pushed',
    );

    const tier = currencyOf(box.db, { pr: currencyPr(box.db, work.task.id), run, cited: CITED, target_tip: remoteTip(box, 'main') });
    assert.equal(tier.current, true, tier.cause);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a branch that moved elsewhere is refused, never forced, and the run settles on the head it judged', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    const foreign = foreignCommit(box, work.task.source);

    const outcome = await publishOutcome(box.deps(), work.claimed);
    assert.equal(outcome.kind, 'status', JSON.stringify(outcome));

    // Somebody else's commit is still there, and no push was attempted: a retry cannot change it.
    assert.equal(remoteTip(box, work.task.source), foreign);
    assert.deepEqual(pushRows(box, merge), [], 'no attempt is recorded for a push that was never made');

    // The verdict is posted where the run judged it, so the pull request is not left pending.
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.published, run.head, 'the run publishes the head it judged');
    assert.equal(newestStatus(box, work.commit)?.state, 'success');
    assert.deepEqual(verifyStatuses(box, merge), [], 'nothing is said about a commit that is not on the branch');

    // And the next cycle does not look at it again.
    assert.deepEqual(await resumePublishing(box.deps()), []);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a push no retry could make settles at once, instead of leaving the pull request pending', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    // The owner protects the task's own branches, so Nova may never move this one.
    box.box.approveConfig({ protected_sources: ['feature/**'] });

    const outcome = await publishOutcome(box.deps(), work.claimed);
    assert.equal(outcome.kind, 'status', JSON.stringify(outcome));

    assert.equal(remoteTip(box, work.task.source), work.commit, 'the branch is untouched');
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.published, run.head);
    assert.equal(newestStatus(box, work.commit)?.state, 'success', 'the verdict is posted on the head the run judged');
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED', 'the run\'s verdict stands');
    assert.deepEqual(await resumePublishing(box.deps()), [], 'a settled pull request is not looked at again');

    // Nothing was attempted, so nothing is recorded, and nothing is said about the commit that
    // never reached the branch.
    assert.deepEqual(pushRows(box, merge), []);
    assert.deepEqual(verifyStatuses(box, merge), []);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a push the remote itself refused is retried, then settles the same way', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    remoteHook(box, 'exit 1');

    for (let attempt = 1; attempt <= MAX_MERGE_PUSH_ATTEMPTS; attempt += 1) {
      const refused = await publishOutcome(box.deps(), work.claimed);
      assert.equal(refused.kind, 'push-failed', JSON.stringify(refused));
      assert.equal(runRow(box.db, work.claimed.run.id).published, null, 'a refusal by the remote is worth another try');
      assert.equal(remoteTip(box, work.task.source), work.commit);
    }
    assert.deepEqual(
      pushRows(box, merge).map((row) => row['state']),
      new Array(MAX_MERGE_PUSH_ATTEMPTS).fill('failed'),
      JSON.stringify(pushRows(box, merge)),
    );

    // Past the maximum it settles: the verdict goes on the head, and the pull request is let go.
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.published, run.head);
    assert.equal(newestStatus(box, work.commit)?.state, 'success');
    assert.deepEqual(await resumePublishing(box.deps()), []);
    assert.equal(box.db.prepare('SELECT COUNT(*) AS count FROM pushes WHERE sha = ?').get(merge)?.['count'], MAX_MERGE_PUSH_ATTEMPTS);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a push that cannot reach the remote never counts toward giving up', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    const restore = hideRemote(box);

    // The cycle after the failure tries it again: a host that is not there is worth waiting for.
    const first = await publishOutcome(box.deps(), work.claimed);
    assert.equal(first.kind, 'push-failed', JSON.stringify(first));
    const retried = await resumePublishing(box.deps());
    assert.equal(retried.length, 1, 'the pull request is still waited on');
    assert.equal(retried[0]?.kind, 'push-failed');

    // As many cycles as it takes: a host that is not there decides nothing, so nothing is counted.
    for (let attempt = 0; attempt <= MAX_MERGE_PUSH_ATTEMPTS + 1; attempt += 1) {
      const failed = await publishOutcome(box.deps(), work.claimed);
      assert.equal(failed.kind, 'push-failed', JSON.stringify(failed));
      assert.equal(runRow(box.db, work.claimed.run.id).published, null);
      assert.deepEqual(pushRows(box, merge), [], 'nothing was attempted, so nothing is recorded');
    }

    // The host comes back: the same step lands the push, with nothing lost on the way.
    restore();
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.published, merge);
    assert.equal(remoteTip(box, work.task.source), merge);
    assert.deepEqual(
      pushRows(box, merge).map((row) => row['state']),
      ['done'],
    );
  } finally {
    await box.close();
  }
});

test('FR-601.2 a push cut off while it is in flight never counts toward giving up', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    const marker = pushMarker(box);
    // The remote has the push in its hands and does not answer before the service stops.
    remoteHook(box, `touch '${marker}'\nsleep 2\nexit 1`);

    for (let attempt = 0; attempt <= MAX_MERGE_PUSH_ATTEMPTS; attempt += 1) {
      rmSync(marker, { force: true });
      const stopping = new AbortController();
      const disclosure = publishOutcome({ ...box.deps(), signal: stopping.signal }, work.claimed);
      await waitFor(() => existsSync(marker), 10_000, 'the push to reach the remote');
      stopping.abort();
      const cut = await disclosure;
      assert.equal(cut.kind, 'push-failed', JSON.stringify(cut));
      assert.equal(runRow(box.db, work.claimed.run.id).published, null, 'nothing was decided');
    }
    assert.equal(
      pushRows(box, merge).filter((row) => row['state'] === 'failed').length,
      0,
      'a push nobody answered is not a refusal',
    );

    remoteHook(box, 'exit 0');
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));
    assert.equal(runRow(box.db, work.claimed.run.id).published, merge);
    assert.equal(remoteTip(box, work.task.source), merge);
  } finally {
    await box.close();
  }
});

test('FR-601.2 a cancel that lands while the merge result is being pushed leaves no verified status', async () => {
  const box = await publishBox();
  try {
    const work = await runWithMergeResult(box);
    const merge = String(runRow(box.db, work.claimed.run.id).merge_result);
    const marker = pushMarker(box);
    // The remote says yes, but not before the test has had the push in flight.
    remoteHook(box, `touch '${marker}'\nsleep 0.5\nexit 0`);

    const disclosure = publishOutcome(box.deps(), work.claimed);
    await waitFor(() => existsSync(marker), 10_000, 'the push to reach the remote');
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(work.task.id);

    const outcome = await disclosure;
    assert.equal(outcome.kind, 'skipped', JSON.stringify(outcome));
    // The change is on the branch, and nothing says it was verified.
    assert.equal(remoteTip(box, work.task.source), merge);
    assert.deepEqual(verifyStatuses(box, merge), []);
    assert.equal(newestStatus(box, work.commit)?.state, 'pending', 'the last word on the head is still the run starting');
  } finally {
    await box.close();
  }
});

test('FR-601.2 an older run that was never published is not retried once a newer run has been', async () => {
  const box = await publishBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    const first = runRow(box.db, work.claimed.run.id);
    // A run written before the merge result was published at all, as an older store holds one.
    box.db.prepare('UPDATE runs SET published = NULL WHERE id = ?').run(first.id);

    // The target moves, so the same change is verified again and its merge result is published.
    targetCommit(box);
    assert.equal((await reverifyStalePullRequests(box.deps())).find((item) => item.key === work.task.key)?.requeued, true);
    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null);
    await box.verify(claimed);
    const settled = await publishOutcome(box.deps(), claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));
    assert.equal(latestDoneRun(box.db, first.pr_id)?.id, claimed.run.id);
    assert.match(String(runRow(box.db, claimed.run.id).published), /^[0-9a-f]{40}$/);

    // The superseded run is left alone, so no cycle spends a request on it.
    assert.deepEqual(await resumePublishing(box.deps()), []);

    // And neither is a pull request nobody can merge any more.
    box.db.prepare('UPDATE runs SET published = NULL WHERE id = ?').run(claimed.run.id);
    box.db.prepare("UPDATE managed_prs SET state = 'merged' WHERE task_id = ?").run(work.task.id);
    assert.deepEqual(await resumePublishing(box.deps()), []);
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
    assert.equal(refused.kind === 'failed' ? refused.refusal : '', 'branch', 'a refusal no retry can change');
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

    assert.deepEqual(
      pushRows(box, merge).map((row) => row['state']),
      ['done'],
      'the merge result was pushed once',
    );
    assert.equal(remoteTip(box, work.task.source), merge);
    const run = runRow(box.db, work.claimed.run.id);
    assert.equal(run.outcome, 'verified', 'the verdict is still there');
    assert.equal(run.published, merge);
  } finally {
    await box.close();
  }
});
