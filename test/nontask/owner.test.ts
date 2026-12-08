import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { withNonTaskHeads } from '../../src/nontask/manage.ts';
import { pollCycle } from '../../src/poller/cycle.ts';
import { readOpenPullRequests } from '../../src/poller/reads.ts';
import { publishReviewOutcomes } from '../../src/publish/publish.ts';
import { isRefused } from '../specs/helpers.ts';
import { nontaskBox, type NeedsDecision, type NonTaskBox, type PrAnswer } from './helpers.ts';

/** A release that Nova merges into either of two targets, so a retarget stays in Nova's hands. */
const TWO_TARGETS = [
  { source: ['release/*'], target: ['main'], merger: 'nova', profile: 'standard', method: 'squash' },
  { source: ['release/*'], target: ['stable'], merger: 'nova', profile: 'standard', method: 'squash' },
  { source: ['topic/*'], target: ['main'], merger: 'owner', profile: 'standard' },
];

/** The repo as the needs list writes it. */
function repoName(box: NonTaskBox): string {
  return `${box.box.repo.owner}/${box.box.repo.name}`;
}

/** The fake's pull request for one pair of branches, as the tests retarget it. */
function pullOf(box: NonTaskBox, head: string, base: string) {
  const pull = box.box.repo.pulls.find((entry) => entry.head_ref === head && entry.base_ref === base);
  assert.ok(pull !== undefined, `GitHub holds a pull request from ${head} to ${base}`);
  return pull;
}

/** A branch at a commit another branch already holds, so a retarget keeps the evidence current. */
function branchAt(box: NonTaskBox, name: string, from: string): void {
  box.box.git(['branch', name, from]);
  box.box.git(['push', '--quiet', 'origin', name]);
  box.sync();
}

/** Opens one release pull request through the real decision, and verifies it. */
async function decidedRelease(box: NonTaskBox, head: string, base: string): Promise<PrAnswer> {
  const number = pullOf(box, head, base).number;
  const first = await box.ask('pr.adopt', { repo: box.box.box.repoId, number });
  assert.ok('decision_required' in first, 'the rule names Nova, so the owner decides');
  const committed = box.decide(first as NeedsDecision);
  const done = await box.ask('pr.adopt', { repo: box.box.box.repoId, number, decision_id: committed.decision_id });
  assert.ok(!('decision_required' in done));
  const adopted = done as PrAnswer;
  await box.verify(adopted.id);
  await box.publish(adopted.id);
  return adopted;
}

test('FR-602.2 a retargeted pull request is seen from the pull read, loses the decision for its old target, and is not merged', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    box.bareClone();
    box.branch('release/one', { 'src/ok.txt': 'ok\n' }, { from: 'main' });
    box.branch('stable', { 'stable.txt': 'stable\n' }, { from: 'main' });
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'a release', body: '' });
    const adopted = await decidedRelease(box, 'release/one', 'main');
    assert.equal(box.row(adopted.id).target, 'main');
    assert.notEqual(box.row(adopted.id).decision_id, null);

    // Somebody retargets it on GitHub, to a target the rule also names Nova for.
    pull.base_ref = 'stable';
    const deps = box.deps();
    await readOpenPullRequests(deps, withNonTaskHeads(deps, undefined));

    const row = box.row(adopted.id);
    assert.equal(row.target, 'stable', 'the read recorded the new target');
    assert.equal(row.source, 'release/one');
    assert.equal(row.decision_id, null, 'the decision was about the old target');

    // The owner is told to merge it, and Nova does not: the queue is not given it at all.
    const items = needsDecisions(box.box.db, box.box.box.env);
    assert.ok(
      items.some((item) => item.kind === 'merge.owner' && item.subject === `${repoName(box)}#${String(pull.number)}`),
      `the owner sees it: ${JSON.stringify(items.map((item) => item.kind))}`,
    );
    await runMergeQueue(deps);
    assert.equal(pull.merged, false, 'a decision for one target never merges another');
    const queue = box.box.db.prepare('SELECT COUNT(*) AS count FROM merge_queue').get() as Record<string, unknown>;
    assert.equal(Number(queue['count']), 0);
  } finally {
    await box.close();
  }
});

test('FR-602.2 the merge turn reads the pull request again, so a source changed without a poll read is never merged', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    box.bareClone();
    box.branch('release/one', { 'src/ok.txt': 'ok\n' }, { from: 'main' });
    box.branch('release/two', { 'src/ok.txt': 'other\n' }, { from: 'main', message: 'another release' });
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'a release', body: '' });
    const adopted = await decidedRelease(box, 'release/one', 'main');

    // The source branch is swapped on GitHub, and no poll cycle has read it yet.
    pull.head_ref = 'release/two';
    const entries = await runMergeQueue(box.deps());
    assert.equal(pull.merged, false, 'the stored row is not merged under a source it does not describe');
    assert.ok(
      entries.some((entry) => /now joins|does not describe|changed/i.test(entry.cause)),
      `the turn says why: ${JSON.stringify(entries)}`,
    );
    assert.equal(box.row(adopted.id).source, 'release/one', 'the merge turn wrote nothing');
  } finally {
    await box.close();
  }
});

test('FR-602.2 a decided adoption refuses when GitHub\'s source or target differs from what the owner decided', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    box.branch('release/one', { 'src/ok.txt': 'ok\n' }, { from: 'main' });
    box.branch('stable', { 'stable.txt': 'stable\n' }, { from: 'main' });
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'a release', body: '' });
    const first = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    assert.ok('decision_required' in first);
    const committed = box.decide(first as NeedsDecision);

    // GitHub's pull request is retargeted between the decision and the call that materialises it.
    pull.base_ref = 'stable';
    await assert.rejects(
      () => box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number, decision_id: committed.decision_id }),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.match((error as Error).message, /decision|changed|differs/i);
        return true;
      },
    );
    const row = box.box.db.prepare('SELECT target, head_sha FROM managed_prs WHERE decision_id = ?').get(committed.decision_id) as
      | Record<string, unknown>
      | undefined;
    assert.equal(String(row?.['target']), 'main', 'the decided target is what the row keeps');
    assert.equal(row?.['head_sha'], null, 'nothing was materialised');
  } finally {
    await box.close();
  }
});

test('FR-602.2 a verified pull request with no decision is not queued, and is listed as the owner\'s to merge', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    box.bareClone();
    const head = box.branch('release/one', { 'src/ok.txt': 'ok\n' }, { from: 'main' });
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'a release', body: '' });
    const now = new Date('2026-12-05T03:00:00.000Z').toISOString();
    box.box.db
      .prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                  state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
         VALUES (?, ?, ?, 'release/one', 'main', NULL, 0, 'nova', 'standard', 'squash', 'verified', ?, ?, NULL, 0, NULL, NULL, NULL, ?)`,
      )
      .run('PRNODEC000000000000000001', box.box.box.repoId, pull.number, head, head, now);
    box.box.db
      .prepare(
        `INSERT INTO runs (id, pr_id, head, published, target_tip, merge_result, merge_tree, spec_digests_json, config_digest, state, outcome, created_at)
         VALUES ('RUNNODEC00000000000000001', 'PRNODEC000000000000000001', ?, NULL, ?, ?, NULL, '{}', 'cfg', 'done', 'verified', ?)`,
      )
      .run(head, box.box.git(['rev-parse', 'main']), head, now);

    await runMergeQueue(box.deps());
    const queue = box.box.db.prepare('SELECT COUNT(*) AS count FROM merge_queue').get() as Record<string, unknown>;
    assert.equal(Number(queue['count']), 0, 'a merge Nova may not make is not queued');
    assert.equal(pull.merged, false);
    const items = needsDecisions(box.box.db, box.box.box.env);
    assert.ok(
      items.some((item) => item.kind === 'merge.owner' && item.subject === `${repoName(box)}#${String(pull.number)}`),
      `the owner sees it: ${JSON.stringify(items.map((item) => item.kind))}`,
    );
  } finally {
    await box.close();
  }
});

test('FR-602.2 a non-task pull request waiting for an approval or a review is listed for the owner', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    const now = new Date('2026-12-05T04:00:00.000Z').toISOString();
    const insert = box.box.db.prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
       VALUES (?, ?, ?, 'release/one', 'main', NULL, 0, 'owner', 'standard', '', ?, 'abc', 'abc', NULL, 0, NULL, NULL, NULL, ?)`,
    );
    insert.run('PRWAIT0000000000000000001', box.box.box.repoId, 701, 'needs_approval', now);
    insert.run('PRWAIT0000000000000000002', box.box.box.repoId, 702, 'review', now);
    insert.run('PRWAIT0000000000000000003', box.box.box.repoId, 703, 'verified', now);

    const items = needsDecisions(box.box.db, box.box.box.env);
    const kinds = new Map(items.map((item) => [item.subject, item.kind]));
    const prefix = `${repoName(box)}#`;
    assert.equal(kinds.get(`${prefix}701`), 'pr.needs_approval');
    assert.equal(kinds.get(`${prefix}702`), 'pr.review');
    assert.equal(kinds.get(`${prefix}703`), 'merge.owner');
    for (const item of items) assert.ok((item.cause ?? '') !== '', 'each item says what to do');
  } finally {
    await box.close();
  }
});

test('FR-602.2 a pull request retargeted onto another target the rule lets Nova merge needs a new decision', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    box.bareClone();
    box.branch('release/one', { 'src/ok.txt': 'ok\n' }, { from: 'main' });
    branchAt(box, 'stable', 'main');
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'a release', body: '' });
    const adopted = await decidedRelease(box, 'release/one', 'main');
    assert.notEqual(box.row(adopted.id).decision_id, null);

    pull.base_ref = 'stable';
    const deps = box.deps();
    await readOpenPullRequests(deps, withNonTaskHeads(deps, undefined));
    assert.equal(box.row(adopted.id).decision_id, null);
    await runMergeQueue(deps);
    assert.equal(pull.merged, false, 'the old decision does not cover the new target');

    // The owner decides again, through the command line and the decision machinery.
    const again = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    assert.ok('decision_required' in again, 'the new target needs its own decision');
    const committed = box.decide(again as NeedsDecision);
    const done = await box.ask('pr.adopt', {
      repo: box.box.box.repoId,
      number: pull.number,
      decision_id: committed.decision_id,
    });
    assert.ok(!('decision_required' in done));
    assert.equal(box.row(adopted.id).decision_id, committed.decision_id, 'the decision is attached to the one row');

    const entries = await runMergeQueue(deps);
    assert.ok(entries.some((entry) => entry.kind === 'merged'), `the new decision lets it merge: ${JSON.stringify(entries)}`);
    assert.equal(pull.merged, true);
    assert.equal(pull.base_ref, 'stable');
    const rows = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;
    assert.equal(Number(rows['count']), 1, 'one row for one pull request');
  } finally {
    await box.close();
  }
});

/** A verified release whose line went pending: a hand-posted status met a target that could not be read. */
async function pendingAfterForeign(box: NonTaskBox) {
  const clone = box.bareClone();
  box.branch('release/one', { 'src/ok.txt': 'ok\n' }, { from: 'main' });
  const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'a release', body: '' });
  const adopted = await decidedRelease(box, 'release/one', 'main');
  const head = String(box.row(adopted.id).head_sha);
  const last = () => box.box.repo.statuses.get(head)?.at(-1)?.state;
  assert.equal(last(), 'success');

  box.box.repo.status({ sha: head, state: 'success', context: 'nova/verify', description: 'L1 verified #7:0123456789ab', creator: 'owner' });
  const url = box.box.git(['-C', clone, 'remote', 'get-url', 'origin']);
  box.box.git(['-C', clone, 'remote', 'set-url', 'origin', '/nonexistent/app.git']);
  await pollCycle(box.deps());
  box.box.git(['-C', clone, 'remote', 'set-url', 'origin', url]);
  assert.equal(last(), 'pending', 'the verdict could not be checked, so it is not claimed');
  return { pull, last };
}

test('FR-609.3 a pull request with no task is claimed verified again once its verdict can be checked', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    const { pull, last } = await pendingAfterForeign(box);
    await publishReviewOutcomes(box.deps());
    assert.equal(last(), 'success', 'the next step posts what its record says');
    await runMergeQueue(box.deps());
    assert.equal(pull.merged, true, 'and Nova merges it');
  } finally {
    await box.close();
  }
});

test('FR-609.3 a pull request with no task is not claimed again after its target moved', async () => {
  const box = await nontaskBox(TWO_TARGETS);
  try {
    const { last } = await pendingAfterForeign(box);
    box.branch('main', { 'moved.txt': 'moved\n' }, { from: 'main', message: 'the target moves' });
    await publishReviewOutcomes(box.deps());
    assert.equal(last(), 'pending', 'a verdict for the old target is not posted');
  } finally {
    await box.close();
  }
});
