import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { claimRun } from '../../src/runner/queue.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { disclosed, newestStatus, runRow, targetCommit } from '../stale/helpers.ts';
import { decisionEnvOf, mergeRequests, mergingBox, queueRows, verifiedWork } from './helpers.ts';

test('FR-607.1 a rule that names the owner lists the verified pull request and Nova never merges it', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    const number = box.repo.pulls[0]?.number;
    assert.ok(number !== undefined, 'the pull request was opened');

    // Nova queues nothing and merges nothing where the rule names the owner.
    const entries = await runMergeQueue(box.deps());
    assert.deepEqual(entries, []);
    assert.equal(queueRows(box.db).length, 0, 'no merge is queued for the owner to make');
    assert.equal(mergeRequests(box).length, 0);

    // Once verified the pull request is listed for the owner, with the link to merge it on GitHub.
    const listed = needsDecisions(box.db, decisionEnvOf(box)).filter((item) => item.kind === 'merge.owner');
    assert.equal(listed.length, 1, JSON.stringify(needsDecisions(box.db, decisionEnvOf(box))));
    assert.equal(listed[0]?.pr, `https://github.com/acme/app/pull/${String(number)}`);
    assert.equal(listed[0]?.subject, `acme/app#${String(number)}`);
    assert.equal(listed[0]?.task, work.task.key);

    // The status is current on the verified head.
    const run = runRow(box.db, work.claimed.run.id);
    const current = newestStatus(box, run.published ?? run.head);
    assert.equal(current?.state, 'success');
    assert.match(current?.description ?? '', /^L1 verified /);

    // It stays current across a re-verification: pending with the reason, then success again.
    targetCommit(box);
    const requeued = await reverifyStalePullRequests(box.deps());
    assert.equal(requeued.length, 1);
    const pending = newestStatus(box, run.published ?? run.head);
    assert.equal(pending?.state, 'pending');
    assert.match(pending?.description ?? '', /re-verifying: the target moved/);

    const next = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(next !== null);
    const again = await box.verify(next);
    assert.equal(again.finished.kind === 'done' ? again.finished.outcome : again.finished.kind, 'verified');
    await disclosed(box, { ...work, claimed: next });
    const reposted = newestStatus(box, runRow(box.db, next.run.id).published ?? next.run.head);
    assert.equal(reposted?.state, 'success');
    assert.match(reposted?.description ?? '', /^L1 verified /);

    // And through all of it Nova merged nothing into the target.
    assert.equal(mergeRequests(box).length, 0);
    assert.equal(queueRows(box.db).length, 0);
    assert.equal(box.repo.pulls.every((pull) => !pull.merged), true);
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED', 'the owner decides when it lands');
  } finally {
    await box.close();
  }
});
