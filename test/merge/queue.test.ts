import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import type { GitHubLimiter } from '../../src/publish/limiter.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { claimRun } from '../../src/runner/queue.ts';
import { loadTask } from '../../src/tasks/store.ts';
import type { PublishBox, SubmittedWork } from '../publish/helpers.ts';
import { disclosed, foreignCommit, prRow, runRow, targetCommit } from '../stale/helpers.ts';
import {
  decisionEnvOf,
  entryOf,
  hotfixTask,
  mergeRequests,
  mergingBox,
  queueEntry,
  queueRows,
  startLostAnswerProxy,
  twoTargetBox,
  verifiedWork,
} from './helpers.ts';

/** The evidence row a gate keeps when a live waiver made the run pass: the failure is still there. */
function recordFailingGate(box: PublishBox, runId: string, gate: string): void {
  const at = new Date(box.clock.now()).toISOString();
  box.db
    .prepare(
      `INSERT INTO evidence (id, run_id, gate, check_name, command, exit_code, result, findings_json, tests_blob, artifacts_json,
                             started_at, ended_at, created_at)
       VALUES (?, ?, ?, NULL, NULL, 1, 'FAIL', '[]', NULL, '[]', ?, ?, ?)`,
    )
    .run(`${runId}:${gate}:fail`, runId, gate, at, at, at);
}

/** The queue row of one pull request, as the store holds it. */
function queueRowOf(box: PublishBox, work: SubmittedWork): Record<string, unknown> {
  const pr = prRow(box.db, work.task.id);
  const row = box.db.prepare('SELECT * FROM merge_queue WHERE pr_id = ?').get(String(pr['id'])) as
    | Record<string, unknown>
    | undefined;
  assert.ok(row !== undefined, `no queue row for ${work.task.key}`);
  return row;
}

/** The merged pull request the fake GitHub holds, when exactly one of them was merged. */
function mergedPull(box: PublishBox) {
  const merged = box.repo.pulls.filter((pull) => pull.merged);
  assert.equal(merged.length, 1, `expected one merged pull request, got ${JSON.stringify(merged.map((pull) => pull.number))}`);
  return merged[0] as (typeof merged)[number];
}

test('FR-606.1 a verified pull request whose rule names Nova is queued, and one is merged at a time per target', async () => {
  const box = await mergingBox();
  try {
    // Two changes that hold the same file with the same content: the target really does move to
    // what the first merge landed, and the second has nothing to conflict with in it.
    const first = await verifiedWork(box, 'verified', { files: { 'src/ok.txt': 'ok\n' } });
    const second = await verifiedWork(box, 'verified', { files: { 'src/ok.txt': 'ok\n' } });
    assert.equal(queueRows(box.db).length, 0, 'nothing is queued before a cycle runs');

    const entries = await runMergeQueue(box.deps());
    assert.equal(entries.filter((entry) => entry.kind === 'queued').length, 2, JSON.stringify(entries));
    assert.equal(entries.filter((entry) => entry.kind === 'merged').length, 1, JSON.stringify(entries));
    assert.equal(mergeRequests(box).length, 1, 'one merge, though two pull requests were ready');

    const rows = queueRows(box.db);
    assert.equal(rows.length, 2);
    const done = rows.filter((row) => row['state'] === 'done');
    const waiting = rows.filter((row) => row['state'] === 'waiting');
    assert.equal(done.length, 1);
    assert.equal(waiting.length, 1, 'the second pull request keeps its place in line');

    const pull = mergedPull(box);
    assert.equal(pull.merge_method, 'squash', 'the method the rule names');
    assert.equal(done[0]?.['attempt'], 'done');
    assert.equal(done[0]?.['result_sha'], pull.merge_commit_sha, 'the commit GitHub made is recorded');
    assert.equal(box.repo.branches.get('main'), pull.merge_commit_sha, 'and it is the target tip');
    // The landing is recognised by its own step, so the task is still where the run left it.
    assert.equal(loadTask(box.db, first.task.key).state, 'VERIFIED');

    // The merge moved the target, so the entry behind it is judged again on the new tip before
    // it goes, as every cycle does before the queue acts on its evidence (FR-606.2, FR-408.1).
    // The merged pull request is left to the landing step, which is what records it as merged; a
    // change the target already holds cannot be judged again on top of itself.
    box.db.prepare("UPDATE managed_prs SET state = 'merged' WHERE id = ?").run(String(prRow(box.db, first.task.id)['id']));
    const requeued = await reverifyStalePullRequests(box.deps());
    assert.equal(requeued.filter((entry) => entry.requeued).length, 1, JSON.stringify(requeued));
    const judged = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(judged !== null);
    const judgedRun = await box.verify(judged);
    assert.equal(judgedRun.finished.kind === 'done' ? judgedRun.finished.outcome : judgedRun.finished.kind, 'verified');
    await disclosed(box, { ...second, claimed: judged });

    // The next cycle takes the entry that was behind it.
    const again = await runMergeQueue(box.deps());
    assert.equal(again.filter((entry) => entry.kind === 'merged').length, 1, JSON.stringify(again));
    assert.equal(mergeRequests(box).length, 2);
    assert.equal(queueRows(box.db).filter((row) => row['state'] === 'done').length, 2);
    assert.equal(loadTask(box.db, second.task.key).state, 'VERIFIED');
  } finally {
    await box.close();
  }
});

test('FR-606.2 a target that moved under a queued merge is verified again before it is merged', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    queueEntry(box, work);

    // The target moves after the verdict named it: the evidence describes an older tip.
    targetCommit(box);
    const held = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'nothing is merged on evidence that moved');
    assert.match(entryOf(held, 'waiting').cause, /the evidence is stale: the target moved/);
    assert.equal(queueRows(box.db)[0]?.['state'], 'waiting', 'the entry keeps its place');

    const requeued = await reverifyStalePullRequests(box.deps());
    assert.equal(requeued.length, 1);
    assert.equal(requeued[0]?.requeued, true, 'the change is judged again before any merge');

    const next = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(next !== null, 'a run is waiting for the moved target');
    const again = await box.verify(next);
    assert.equal(again.finished.kind === 'done' ? again.finished.outcome : again.finished.kind, 'verified');
    await disclosed(box, { ...work, claimed: next });

    const before = runRow(box.db, work.claimed.run.id).published;
    const after = runRow(box.db, next.run.id).published;
    assert.notEqual(after, before, 'the new run published the merge of the moved target');

    const merged = await runMergeQueue(box.deps());
    assert.equal(entryOf(merged, 'merged').sha, mergedPull(box).merge_commit_sha);
    assert.equal(queueRowOf(box, work)['result_sha'], mergedPull(box).merge_commit_sha);
  } finally {
    await box.close();
  }
});

test('FR-606.3 a head that moved under a queued merge is refused by the head the merge names, not merged', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    queueEntry(box, work);

    // Somebody pushes onto the branch itself: the verified head is no longer what the branch holds,
    // and the merge call names the head it verified, so GitHub refuses it.
    foreignCommit(box, work.task.source);
    const entries = await runMergeQueue(box.deps());
    assert.equal(box.repo.pulls.every((pull) => !pull.merged), true, 'the head nobody verified is not merged');
    const refused = entryOf(entries, 'refused');
    assert.match(refused.cause, /409/);
    assert.match(refused.cause, /Head branch was modified/);
    const row = queueRowOf(box, work);
    assert.equal(row['state'], 'failed');
    assert.match(String(row['reason']), /409/);
  } finally {
    await box.close();
  }
});

test('FR-606.3 a merge GitHub refuses is recorded with its reason and listed under needs your decision', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    // A check nobody posts: GitHub refuses the merge with 405 and its own message.
    box.repo.protect('main', { required_contexts: ['ci/build'], strict: false, enforce_admins: true });

    const entries = await runMergeQueue(box.deps());
    const refused = entryOf(entries, 'refused');
    assert.match(refused.cause, /405/);
    assert.match(refused.cause, /ci\/build/);

    const row = queueRowOf(box, work);
    assert.equal(row['state'], 'failed');
    assert.equal(row['attempt'], 'done');
    assert.match(String(row['reason']), /GitHub answered 405/);
    assert.equal(box.repo.pulls.every((pull) => !pull.merged), true, 'no merge was made');

    const needed = needsDecisions(box.db, decisionEnvOf(box)).filter((item) => item.kind === 'merge.refused');
    assert.equal(needed.length, 1, JSON.stringify(needsDecisions(box.db, decisionEnvOf(box))));
    assert.equal(needed[0]?.pr, `https://github.com/acme/app/pull/${String(box.repo.pulls[0]?.number)}`);
    assert.match(needed[0]?.cause ?? '', /GitHub refused Nova's merge into main/);
    assert.match(needed[0]?.cause ?? '', /ci\/build/);

    // A refusal is not retried: the owner decides what happens to the pull request now.
    await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 1);
  } finally {
    await box.close();
  }
});

test('FR-606.1 only a verified pull request is merged: one waiting on the owner, or cancelled, is not', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    queueEntry(box, work);

    // A change the owner has been asked to look at is not one a merge may act on.
    box.db.prepare("UPDATE tasks SET state = 'REVIEW'").run();
    const waiting = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0);
    assert.match(entryOf(waiting, 'waiting').cause, /REVIEW/);

    // A cancelled task's pull request is never merged, and leaves the queue for good.
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED'").run();
    const dropped = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0);
    assert.match(entryOf(dropped, 'dropped').cause, /CANCELLED/);
    assert.equal(queueRows(box.db).length, 0);
  } finally {
    await box.close();
  }
});

test('FR-606.1 a gate a waiver held up blocks the merge once nothing covers it any more', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    // The row a waived gate keeps: the run verified while the waiver was live, and the failure is
    // still in the evidence once it expires and nothing covers the gate any more.
    recordFailingGate(box, work.claimed.run.id, 'test-integrity');
    queueEntry(box, work);

    const held = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'a gate a waiver no longer covers is a failing gate again');
    assert.match(entryOf(held, 'waiting').cause, /a waiver no longer covers test-integrity/);
    assert.equal(queueRows(box.db)[0]?.['state'], 'waiting');
  } finally {
    await box.close();
  }
});

test('FR-606.1 one entry whose handling throws is recorded, and the other targets still merge', async () => {
  const box = await twoTargetBox();
  try {
    await verifiedWork(box);
    const hotfix = await hotfixTask(box);
    await verifiedWork(box, 'verified', { task: hotfix });

    let turns = 0;
    const given = box.limiter;
    const falling: GitHubLimiter = {
      beforeCreate: (signal, deadlineAt) => {
        turns += 1;
        if (turns === 1) return Promise.reject(new Error('the write budget fell over'));
        return given.beforeCreate(signal, deadlineAt);
      },
      noteCreated: () => given.noteCreated(),
      noteResponse: (status, retryAfter) => given.noteResponse(status, retryAfter),
    };

    const entries = await runMergeQueue(box.deps({ limiter: falling }));
    const merged = entries.filter((entry) => entry.kind === 'merged');
    assert.equal(merged.length, 1, JSON.stringify(entries));
    assert.equal(merged[0]?.target, 'develop', 'the target that could merge did');
    const failed = entries.filter((entry) => entry.kind === 'failed');
    assert.equal(failed.length, 1, JSON.stringify(entries));
    assert.equal(failed[0]?.target, 'main');
    assert.match(failed[0]?.cause ?? '', /the write budget fell over/);
    assert.equal(mergeRequests(box).length, 1);

    // The cause is kept on the entry that failed, so the queue says what happened to it.
    const stuck = queueRows(box.db).find((row) => row['target'] === 'main');
    assert.match(String(stuck?.['reason']), /the write budget fell over/);

    // And the entry it belonged to is settled by reading the pull request back, then merged once.
    const after = await runMergeQueue(box.deps());
    assert.equal(entryOf(after, 'reconciled').target, 'main');
    assert.equal(mergeRequests(box).length, 2, 'one read-back, then one merge');
    assert.equal(queueRows(box.db).filter((row) => row['state'] === 'done').length, 2);
  } finally {
    await box.close();
  }
});

test('FR-606.3 the merge is a content-creating call, so it takes its turn from the process limiter', async () => {
  const box = await mergingBox();
  try {
    await verifiedWork(box);
    const turns: string[] = [];
    const given = box.limiter;
    const counting: GitHubLimiter = {
      beforeCreate: (signal, deadlineAt) => {
        turns.push('write');
        return given.beforeCreate(signal, deadlineAt);
      },
      noteCreated: () => given.noteCreated(),
      noteResponse: (status, retryAfter) => given.noteResponse(status, retryAfter),
    };

    const merged = await runMergeQueue(box.deps({ limiter: counting }));
    assert.equal(entryOf(merged, 'merged') !== undefined, true);
    assert.deepEqual(turns, ['write'], 'the merge waited for the budget every write pays');
  } finally {
    await box.close();
  }
});

test('FR-606.1 an entry that cannot merge now gives way, so one target is never wedged by it', async () => {
  const box = await mergingBox();
  try {
    const stuck = await verifiedWork(box, 'verified', { files: { 'src/ok.txt': 'ok\n' } });
    const other = await verifiedWork(box, 'verified', { files: { 'src/ok.txt': 'ok\n' } });
    queueEntry(box, stuck);
    // The first entry's task went back to the agent: it cannot merge, and it must not hold the
    // verified pull request behind it.
    box.db.prepare("UPDATE tasks SET state = 'BLOCKED' WHERE id = ?").run(stuck.task.id);

    const entries = await runMergeQueue(box.deps());
    const merged = entryOf(entries, 'merged');
    assert.equal(merged.number, box.repo.pulls[1]?.number, 'the entry that could merge did');
    assert.equal(mergeRequests(box).length, 1);

    const stuckRow = queueRows(box.db).find((row) => row['pr_id'] === String(prRow(box.db, stuck.task.id)['id']));
    assert.equal(stuckRow?.['state'], 'waiting', 'the entry that gave way keeps its place');
    assert.match(String(stuckRow?.['reason']), /BLOCKED/);

    // Once it can merge again it does, out of the one row it always had.
    box.db.prepare("UPDATE tasks SET state = 'VERIFIED' WHERE id = ?").run(stuck.task.id);
    // The merge of the other pull request moved the target, so its evidence is judged again on the
    // tip it would now merge into, as the cycle does before the queue acts (FR-606.2). The pull
    // request that landed is recorded by the landing step, which this test stands in for.
    box.db.prepare("UPDATE managed_prs SET state = 'merged' WHERE id = ?").run(String(prRow(box.db, other.task.id)['id']));
    const requeued = await reverifyStalePullRequests(box.deps());
    assert.equal(requeued.filter((entry) => entry.requeued).length, 1, JSON.stringify(requeued));
    const judged = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(judged !== null);
    const judgedRun = await box.verify(judged);
    assert.equal(judgedRun.finished.kind === 'done' ? judgedRun.finished.outcome : judgedRun.finished.kind, 'verified');
    await disclosed(box, { ...stuck, claimed: judged });

    const after = await runMergeQueue(box.deps());
    assert.equal(entryOf(after, 'merged').number, box.repo.pulls[0]?.number);
    assert.equal(queueRows(box.db).length, 2, 'the entry was never queued twice');
  } finally {
    await box.close();
  }
});

test('FR-606.2 an entry being verified again keeps its place, and the ones behind it wait', async () => {
  const box = await mergingBox();
  try {
    const first = await verifiedWork(box);
    queueEntry(box, first);
    targetCommit(box);
    await verifiedWork(box);
    const requeued = await reverifyStalePullRequests(box.deps());
    assert.equal(requeued.filter((entry) => entry.requeued).length, 1);

    const held = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'a merge is not made past the change being judged again');
    assert.match(entryOf(held, 'waiting').cause, /verified again/);

    // The run it waits for comes out verified, and the entry it belongs to goes first.
    const next = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
    assert.ok(next !== null);
    const again = await box.verify(next);
    assert.equal(again.finished.kind === 'done' ? again.finished.outcome : again.finished.kind, 'verified');
    await disclosed(box, { ...first, claimed: next });

    const ordered = await runMergeQueue(box.deps());
    assert.equal(entryOf(ordered, 'merged').number, box.repo.pulls[0]?.number, 'the entry that kept its place goes first');
    assert.equal(mergeRequests(box).length, 1);
  } finally {
    await box.close();
  }
});

test('FR-606.3 a merge call the answer never came back from is not asked again, and is not listed as refused', async () => {
  const box = await mergingBox();
  const proxy = await startLostAnswerProxy(box.fake.url, { status: 504 });
  try {
    const work = await verifiedWork(box);
    // From here the merge reaches GitHub and the answer to it does not reach Nova.
    box.env['NOVA_GITHUB_API'] = proxy.url;

    const entries = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 1, 'a 504 does not say the merge was not taken, so it is not sent again');
    assert.equal(box.repo.pulls.filter((pull) => pull.merged).length, 1, 'GitHub had taken it');
    assert.equal(entryOf(entries, 'waiting').cause.includes('outcome is unknown'), true, JSON.stringify(entries));
    assert.equal(queueRows(box.db)[0]?.['attempt'], 'calling', 'the intent stays open for the read-back');

    const refused = needsDecisions(box.db, decisionEnvOf(box)).filter((item) => item.kind === 'merge.refused');
    assert.deepEqual(refused, [], 'a lost answer is not a refusal GitHub gave');

    // The next cycle reads the pull request back and records the commit, without a second call.
    box.env['NOVA_GITHUB_API'] = box.fake.url;
    const after = await runMergeQueue(box.deps());
    assert.equal(entryOf(after, 'reconciled').sha, box.repo.pulls[0]?.merge_commit_sha);
    assert.equal(mergeRequests(box).length, 1);
    assert.equal(queueRows(box.db)[0]?.['state'], 'done');
    assert.equal(queueRows(box.db)[0]?.['result_sha'], box.repo.pulls[0]?.merge_commit_sha);
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED', 'the landing is recognised by its own step');
  } finally {
    await proxy.close();
    await box.close();
  }
});

test('FR-701.3 a closed pull request GitHub never merged is dropped, not put back in line', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    const id = queueEntry(box, work);
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined);
    // Closed on GitHub by hand while Nova's call was out: there is nothing left to merge.
    pull.state = 'closed';
    box.db.prepare("UPDATE merge_queue SET state = 'merging', attempt = 'calling' WHERE id = ?").run(id);

    const entries = await runMergeQueue(box.deps());
    assert.equal(entries.filter((entry) => entry.kind === 'reconciled').length, 0, JSON.stringify(entries));
    assert.match(entryOf(entries, 'dropped').cause, /closed/);
    assert.equal(queueRows(box.db).length, 0);
    assert.equal(prRow(box.db, work.task.id)['state'], 'closed', 'what GitHub holds is recorded');
    assert.equal(mergeRequests(box).length, 0);
  } finally {
    await box.close();
  }
});

test('FR-701.3 a merge call a restart found in flight is settled by reading the pull request, never sent twice', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    const id = queueEntry(box, work);
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined);
    // The service died between the call and its answer, and GitHub had merged.
    box.repo.merge(pull, 'squash');
    box.db.prepare("UPDATE merge_queue SET state = 'merging', attempt = 'calling' WHERE id = ?").run(id);

    const entries = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'the call is not sent again');
    const reconciled = entryOf(entries, 'reconciled');
    assert.equal(reconciled.sha, pull.merge_commit_sha);
    const row = queueRows(box.db)[0];
    assert.equal(row?.['state'], 'done');
    assert.equal(row?.['result_sha'], pull.merge_commit_sha);

    // And a cycle after that has nothing left to merge.
    await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0);
  } finally {
    await box.close();
  }
});

test('FR-701.3 a merge call that did not land goes back in line and is merged once', async () => {
  const box = await mergingBox();
  try {
    const work = await verifiedWork(box);
    const id = queueEntry(box, work);
    box.db.prepare("UPDATE merge_queue SET state = 'merging', attempt = 'calling' WHERE id = ?").run(id);

    const entries = await runMergeQueue(box.deps());
    assert.equal(entryOf(entries, 'reconciled').cause, 'the merge call did not land; the entry waits again');
    assert.equal(mergeRequests(box).length, 1, 'nothing was merged before the call, so it is merged now');
    assert.equal(queueRows(box.db)[0]?.['state'], 'done');
    assert.equal(box.repo.pulls.filter((pull) => pull.merged).length, 1);
  } finally {
    await box.close();
  }
});
