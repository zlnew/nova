import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOVA_START } from '../../src/publish/body.ts';
import { postVerifyStatus } from '../../src/publish/status.ts';
import { createGitHubApi } from '../../src/publish/client.ts';
import { systemClock } from '../../src/publish/limiter.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { readOpenPullRequests } from '../../src/poller/reads.ts';
import { withNonTaskHeads } from '../../src/nontask/manage.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { isRefused } from '../specs/helpers.ts';
import { nontaskBox, NOVA_MERGES, OWNER_MERGES, type NonTaskBox, type NeedsDecision, type PrAnswer } from './helpers.ts';

/** The pulls the fake GitHub holds for one pair of branches. */
function pullsOf(box: NonTaskBox, head: string, base: string) {
  return box.box.repo.pulls.filter((pull) => pull.head_ref === head && pull.base_ref === base);
}

/** The api the fake answers, for a step a test drives itself. */
function apiOf(box: NonTaskBox) {
  const deps = box.deps();
  return {
    deps,
    api: createGitHubApi({
      env: deps.env,
      accounts: deps.accounts,
      account: 'octocat',
      repo: { owner: box.box.repo.owner, name: box.box.repo.name },
      limiter: deps.limiter,
      clock: systemClock,
    }),
  };
}

test('FR-602.2 nova pr open opens a pull request between two existing branches and manages it like a task pull request', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    const tip = box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const answer = await box.ask('pr.open', { repo: box.box.box.repoId, source: 'topic/one', target: 'main' });
    assert.ok(!('decision_required' in answer), 'the rule names the owner, so any caller may ask');
    const opened = answer as PrAnswer;

    const pulls = pullsOf(box, 'topic/one', 'main');
    assert.equal(pulls.length, 1, 'GitHub holds one pull request for the two branches');
    assert.equal(opened.number, pulls[0]?.number);
    assert.equal(opened.source, 'topic/one');
    assert.equal(opened.target, 'main');
    assert.equal(opened.merger, 'owner');
    assert.equal(opened.adopted, false);

    const row = box.row(opened.id);
    assert.equal(row.task_id, null, 'the pull request belongs to no task');
    assert.equal(row.head_sha, tip);
    assert.equal(row.state, 'queued');

    // The profile the matching rule names is what judged it, and the run is a real one.
    const run = box.box.db.prepare('SELECT profile FROM managed_prs WHERE id = ?').get(opened.id) as Record<string, unknown>;
    assert.equal(String(run['profile']), 'standard');
    const verified = await box.verify(opened.id);
    assert.equal(verified.outcome, 'verified');
    assert.equal(box.row(opened.id).state, 'verified');

    // Nothing was written to the branch: opening a pull request is not a push.
    const remoteTip = box.box.git(['ls-remote', 'origin', 'refs/heads/topic/one']).split(/\s+/)[0];
    assert.equal(remoteTip, tip);
  } finally {
    await box.close();
  }
});

test('FR-602.2 asking for a pull request the matching rule lets Nova merge is an owner decision (O11)', async () => {
  const box = await nontaskBox(NOVA_MERGES);
  try {
    box.branch('release/one', { 'src/ok.txt': 'ok\n' });
    const first = await box.ask('pr.open', { repo: box.box.box.repoId, source: 'release/one', target: 'main' });
    assert.ok('decision_required' in first, 'the rule names Nova, so the owner decides');
    const needs = first as NeedsDecision;
    assert.equal(needs.decision_required.kind, 'pr.open');
    assert.equal(needs.decision_required.subject, 'release/one -> main');

    // Nothing is written and nothing is opened before the decision is committed.
    const before = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;
    assert.equal(Number(before['count']), 0);
    assert.equal(pullsOf(box, 'release/one', 'main').length, 0);

    const committed = box.decide(needs);
    const done = await box.ask('pr.open', {
      repo: box.box.box.repoId,
      source: 'release/one',
      target: 'main',
      decision_id: committed.decision_id,
    });
    assert.ok(!('decision_required' in done));
    const opened = done as PrAnswer;
    assert.equal(opened.decision_id, committed.decision_id);
    assert.equal(opened.merger, 'nova');
    assert.equal(pullsOf(box, 'release/one', 'main').length, 1);
  } finally {
    await box.close();
  }
});

test('FR-602.2 nova pr adopt manages an existing open pull request and only replaces its marked section', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    const tip = box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({
      head: 'topic/one',
      base: 'main',
      title: 'a person wrote this title',
      body: '# What this is\n\nkeep every word\n',
    });
    const answer = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    assert.ok(!('decision_required' in answer));
    const adopted = answer as PrAnswer;

    const row = box.row(adopted.id);
    assert.equal(row.adopted, true);
    assert.equal(row.task_id, null);
    assert.equal(row.number, pull.number);
    assert.equal(row.head_sha, tip);
    assert.equal(row.decision_id, null, 'the rule names the owner, so no decision was needed');

    await box.verify(adopted.id);
    const published = await box.publish(adopted.id);
    assert.equal(published.kind, 'status', JSON.stringify(published));

    const after = box.box.repo.pulls.find((entry) => entry.number === pull.number);
    assert.ok(after !== undefined);
    assert.equal(after.title, 'a person wrote this title', 'the title is the author\'s');
    assert.ok(after.body.startsWith('# What this is\n\nkeep every word'), 'what the person wrote is untouched');
    assert.ok(after.body.includes(NOVA_START), 'the marked section was added');
    assert.match(after.body, /checks \(unit\): PASS/);
  } finally {
    await box.close();
  }
});

test('FR-602.2 adopting a pull request a live task holds is refused, and no second row is written', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'topic/one', base: 'main', title: 'a task holds this', body: '' });
    const key = box.box.box.insertTask('IN_PROGRESS');
    const task = box.box.db.prepare('SELECT id FROM tasks WHERE key = ?').get(key) as Record<string, unknown>;
    box.box.db
      .prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                  state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
         VALUES (?, ?, ?, 'topic/one', 'main', ?, 0, 'owner', 'standard', 'squash', 'queued', ?, ?, NULL, 0, NULL, NULL, NULL, ?)`,
      )
      .run('PRTASK0000000000000000000', box.box.box.repoId, pull.number, String(task['id']), pull.head_sha, pull.head_sha, new Date().toISOString());

    await assert.rejects(
      () => box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number }),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.match((error as Error).message, /already managed/i);
        return true;
      },
    );
    const rows = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;
    assert.equal(Number(rows['count']), 1, 'the task\'s row is the only one');
  } finally {
    await box.close();
  }
});

test('FR-602.2 adopting the same pull request twice manages it once', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'topic/one', base: 'main', title: 'adopt me', body: 'text\n' });
    await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    await assert.rejects(
      () => box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number }),
      (error: unknown) => {
        assert.ok(isRefused(error));
        return true;
      },
    );
    const rows = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;
    assert.equal(Number(rows['count']), 1);
  } finally {
    await box.close();
  }
});

test('FR-602.2 a pull request from a fork is not adopted', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'topic/one', base: 'main', title: 'from elsewhere', body: '', head_repo: 'someone/app' });
    await assert.rejects(
      () => box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number }),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.match((error as Error).message, /fork/i);
        return true;
      },
    );
    const rows = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;
    assert.equal(Number(rows['count']), 0);
  } finally {
    await box.close();
  }
});

test('FR-602.2 a pull request no rule covers is the owner\'s to merge: any caller may ask, and Nova merges it never', async () => {
  const box = await nontaskBox([{ source: ['release/*'], target: ['main'], merger: 'nova', profile: 'standard', method: 'squash' }]);
  try {
    box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'topic/one', base: 'main', title: 'wrong base for the rules', body: '' });
    const answer = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    assert.ok(!('decision_required' in answer), 'no rule names Nova, so no decision is needed');
    const adopted = answer as PrAnswer;
    assert.equal(adopted.merger, 'owner');
    assert.equal(adopted.profile, 'standard');

    await box.verify(adopted.id);
    await box.publish(adopted.id);
    await runMergeQueue(box.deps());
    const after = box.box.repo.pulls.find((entry) => entry.number === pull.number);
    assert.equal(after?.merged, false, 'the owner merges this one');
    const queue = box.box.db.prepare('SELECT COUNT(*) AS count FROM merge_queue').get() as Record<string, unknown>;
    assert.equal(Number(queue['count']), 0);
  } finally {
    await box.close();
  }
});

test('FR-602.2 a pull request that is only adopted is never pushed to, even when its merge result differs', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    const head = box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'topic/one', base: 'main', title: 'adopted', body: 'text\n' });
    const answer = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    const adopted = answer as PrAnswer;

    // The target moves, so the run judges a merge result that is not the head.
    box.branch('main', { 'later.txt': 'later\n' }, { from: 'main', message: 'the target moved' });
    const verified = await box.verify(adopted.id);
    assert.equal(verified.outcome, 'verified');
    const published = await box.publish(adopted.id);
    assert.equal(published.kind, 'status', JSON.stringify(published));

    const remoteTip = box.box.git(['ls-remote', 'origin', 'refs/heads/topic/one']).split(/\s+/)[0];
    assert.equal(remoteTip, head, 'the branch Nova was only asked to adopt did not move');
    assert.equal(box.row(adopted.id).head_sha, head);
  } finally {
    await box.close();
  }
});

test('FR-602.2 Nova merges a non-task pull request only after the owner decided that it may (O11)', async () => {
  const box = await nontaskBox(NOVA_MERGES);
  try {
    box.bareClone();
    const head = box.branch('release/one', { 'src/ok.txt': 'ok\n' });
    box.branch('main', { 'later.txt': 'later\n' }, { from: 'main', message: 'a target that is already there' });
    const targetTip = box.box.git(['rev-parse', 'main']);
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'release one', body: '' });

    // A row whose rule names Nova but which no decision wrote: the owner has not decided it may
    // merge, so it is never merged, whatever the rule says now.
    box.box.db
      .prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                  state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
         VALUES (?, ?, ?, 'release/one', 'main', NULL, 0, 'nova', 'standard', 'squash', 'verified', ?, ?, NULL, 0, NULL, NULL, NULL, ?)`,
      )
      .run('PRNODEC000000000000000000', box.box.box.repoId, pull.number, head, head, new Date().toISOString());
    const config = box.box.db.prepare("SELECT digest FROM config_versions WHERE repo_id = ? AND status = 'approved'").get(box.box.box.repoId) as
      | Record<string, unknown>
      | undefined;
    box.box.db
      .prepare(
        `INSERT INTO runs (id, pr_id, head, published, target_tip, merge_result, merge_tree, spec_digests_json, config_digest, state, outcome, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, NULL, '{}', ?, 'done', 'verified', ?)`,
      )
      .run('RUNNODEC00000000000000000', 'PRNODEC000000000000000000', head, targetTip, head, String(config?.['digest']), new Date().toISOString());
    const { api, deps } = apiOf(box);
    await postVerifyStatus({
      db: box.box.db,
      api,
      repoId: box.box.box.repoId,
      sha: head,
      state: 'verified',
      trust: 'L1',
      now: new Date(),
    } satisfies Parameters<typeof postVerifyStatus>[0]);

    const entries = await runMergeQueue(deps);
    assert.ok(
      entries.some((entry) => /owner has not decided/i.test(entry.cause)),
      `the merge waits for the decision: ${JSON.stringify(entries)}`,
    );
    assert.equal(box.box.repo.pulls.find((entry) => entry.number === pull.number)?.merged, false);

    // The owner's decision is what lets it merge.
    box.box.db
      .prepare('INSERT INTO decisions (id, kind, subject, route, shown_digest, note, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
      .run('DCN0000000000000000000000', 'pr.open', `#${String(pull.number)}`, 'terminal', 'abcd1234', new Date().toISOString());
    box.box.db.prepare('UPDATE managed_prs SET decision_id = ? WHERE id = ?').run('DCN0000000000000000000000', 'PRNODEC000000000000000000');

    const merged = await runMergeQueue(deps);
    assert.ok(merged.some((entry) => entry.kind === 'merged'), `the decision lets it merge: ${JSON.stringify(merged)}`);
    assert.equal(box.box.repo.pulls.find((entry) => entry.number === pull.number)?.merged, true);
  } finally {
    await box.close();
  }
});

test('FR-602.2 a new head on a managed pull request is judged again from any open state', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    box.bareClone();
    const first = box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'topic/one', base: 'main', title: 'adopted', body: 'text\n' });
    const answer = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    const adopted = answer as PrAnswer;
    assert.equal(box.row(adopted.id).head_sha, first);
    await box.verify(adopted.id);
    await box.publish(adopted.id);
    assert.equal(box.row(adopted.id).state, 'verified');

    // Somebody pushes to the branch, and the cycle reads the pull request again.
    const second = box.branch('topic/one', { 'src/ok.txt': 'ok again\n' }, { from: 'topic/one', message: 'a new head' });
    const deps = box.deps();
    await readOpenPullRequests(deps, withNonTaskHeads(deps, undefined));
    assert.equal(box.row(adopted.id).head_sha, second, 'the read recorded the new head');

    const entries = await reverifyStalePullRequests(deps);
    assert.ok(
      entries.some((entry) => entry.requeued && entry.key === null),
      `the stale evidence is judged again: ${JSON.stringify(entries)}`,
    );
    assert.equal(box.row(adopted.id).state, 'queued');

    const verified = await box.verify(adopted.id);
    assert.equal(verified.outcome, 'verified');
    assert.equal(box.row(adopted.id).state, 'verified');
  } finally {
    await box.close();
  }
});
