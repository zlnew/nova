import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { currencyOf } from '../../src/runner/current.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { claimRun } from '../../src/runner/queue.ts';
import {
  CITED,
  currencyPr,
  disclosed,
  newestStatus,
  passingRun,
  prRow,
  remoteTip,
  runRow,
  targetCommit,
  verifyingBox,
} from './helpers.ts';

test('FR-604.1 a target that moves while a managed pull request into it is open makes the evidence stale', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    const run = runRow(box.db, work.claimed.run.id);
    const pr = currencyPr(box.db, work.task.id);
    assert.equal(currencyOf(box.db, { pr, run, cited: CITED, target_tip: remoteTip(box, 'main') }).current, true);

    // The target moves on the remote; nothing about the pull request changed.
    const moved = targetCommit(box);
    assert.notEqual(moved, run.target_tip);

    const after = currencyOf(box.db, { pr, run, cited: CITED, target_tip: remoteTip(box, 'main') });
    assert.equal(after.current, false);
    assert.equal(after.cause, 'the target moved');

    // What Nova does about it: pending, and verified again at the tip that binds now.
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((item) => item.key === work.task.key)?.requeued, true);
    assert.equal(newestStatus(box, work.commit)?.state, 'pending');
    assert.equal(prRow(box.db, work.task.id)['state'], 'queued');
  } finally {
    await box.close();
  }
});

test('FR-604.1 a pull request whose target did not move is left as it was', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    assert.equal(remoteTip(box, 'main'), runRow(box.db, work.claimed.run.id).target_tip);

    assert.deepEqual(await reverifyStalePullRequests(box.deps()), []);
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED');
    assert.equal(newestStatus(box, work.commit)?.state, 'success');
  } finally {
    await box.close();
  }
});

test('FR-604.1 a target move is read from the remote, so a run made after it is current', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    const moved = targetCommit(box);
    assert.equal((await reverifyStalePullRequests(box.deps())).find((item) => item.key === work.task.key)?.requeued, true);

    const claimed = claimRun(box.db, { now: new Date(box.clock.now()), env: box.box.env });
    assert.ok(claimed !== null);
    const verified = await box.verify(claimed);
    assert.equal(verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind, 'verified');
    await disclosed(box, { ...work, claimed });

    const run = runRow(box.db, claimed.run.id);
    assert.equal(run.target_tip, moved, 'the run judged the tip the remote holds now');
    assert.equal(currencyOf(box.db, { pr: currencyPr(box.db, work.task.id), run, cited: CITED, target_tip: remoteTip(box, 'main') }).current, true);
  } finally {
    await box.close();
  }
});
