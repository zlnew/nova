import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBlobStore } from '../../src/store/blobs.ts';
import { prReportOf, renderPrReport, writeNonTaskReports } from '../../src/reports/pr.ts';
import { nontaskBox, type NonTaskBox, type PrAnswer } from './helpers.ts';

/** One row's id by the key a task is known by. */
function taskIdOf(box: NonTaskBox, key: string): string {
  const row = box.box.db.prepare('SELECT id FROM tasks WHERE key = ?').get(key) as Record<string, unknown> | undefined;
  assert.ok(row !== undefined, `the task ${key} is there`);
  return String(row['id']);
}

/**
 * One task landing on a branch: a task's pull request, merged, with the verdict the tree
 * comparison would have written.
 */
function insertLanding(
  box: NonTaskBox,
  input: { readonly task: string; readonly merge: string; readonly tree: string; readonly number: number; readonly head?: string },
): void {
  const now = new Date('2026-12-05T01:00:00.000Z').toISOString();
  const prId = `PRTASK${String(input.number).padStart(20, '0')}`.slice(0, 26);
  const head = input.head ?? input.merge;
  box.box.db
    .prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
       VALUES (?, ?, ?, 'dev/trial', 'develop', ?, 1, 'owner', 'standard', '', 'merged', ?, ?, NULL, 0, NULL, NULL, NULL, ?)`,
    )
    .run(prId, box.box.box.repoId, input.number, taskIdOf(box, input.task), head, head, now);
  box.box.db
    .prepare(
      `INSERT INTO landings (pr_id, merge_commit_sha, landed_tree, verified_tree, verdict, created_at)
       VALUES (?, ?, ?, ?, 'verified', ?)`,
    )
    .run(prId, input.merge, input.tree, input.tree, now);
}

test('FR-503.1 the report of a pull request that is not a single task names its tasks, their requirements and every uncovered commit', async () => {
  const box = await nontaskBox([{ source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' }]);
  try {
    box.bareClone();
    box.branch('develop', { 'develop.txt': 'develop\n' }, { from: 'main' });
    // One commit is a landing Nova verified; the one after it is nobody's verified work.
    const landed = box.branch('dev/trial', { 'src/ok.txt': 'ok\n' }, { from: 'develop', message: 'a verified landing' });
    const uncovered = box.branch('dev/trial', { 'later.txt': 'later\n' }, { from: 'dev/trial', message: 'unverified work' });
    const tree = box.box.git(['rev-parse', `${landed}^{tree}`]);

    const key = box.box.box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] });
    insertLanding(box, { task: key, merge: landed, tree, number: 901 });

    const pull = box.box.repo.pull({ head: 'dev/trial', base: 'develop', title: 'the trial branch', body: '' });
    const answer = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    assert.ok(!('decision_required' in answer));
    const pr = answer as PrAnswer;
    const verified = await box.verify(pr.id);
    assert.equal(verified.outcome, 'verified');
    assert.equal((await box.publish(pr.id)).kind, 'status');

    const written = await writeNonTaskReports(box.deps());
    assert.deepEqual(written, [pr.id], 'the verified pull request got its report');

    const report = await prReportOf(box.deps(), pr.id);
    assert.ok(report !== null);
    assert.equal(report.problem, null);
    assert.equal(report.number, pull.number);
    assert.equal(report.tasks.length, 1, 'one task is included');
    const included = report.tasks[0];
    assert.ok(included !== undefined);
    assert.equal(included.key, 'APP-1');
    assert.equal(included.state, 'COMPLETED');
    assert.equal(included.landing, 'verified');
    assert.deepEqual(included.requirements, [{ id: 'FR-101', title: 'Read requirements from files' }]);

    const bySha = new Map(report.commits.map((commit) => [commit.sha, commit]));
    assert.equal(bySha.get(landed)?.covered, true, 'the verified landing covers its own commit');
    assert.equal(bySha.get(uncovered)?.covered, false, 'the commit no verification covers is listed');

    const markdown = renderPrReport(report);
    const [, uncoveredSection = ''] = markdown.split('## Commits no verification covers');
    const listed = uncoveredSection.split('## Commits')[0] ?? '';
    assert.match(listed, /unverified work/);
    assert.doesNotMatch(listed, /a verified landing/, 'the verified commit is not listed as uncovered');
    assert.match(markdown, /APP-1 \(COMPLETED, landed verified\)/);
    assert.match(markdown, /FR-101 Read requirements from files/);
  } finally {
    await box.close();
  }
});

test('FR-503.1 the report is stored as one Markdown and one HTML record for the pull request', async () => {
  const box = await nontaskBox([{ source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' }]);
  try {
    box.bareClone();
    box.branch('develop', { 'develop.txt': 'develop\n' }, { from: 'main' });
    box.branch('dev/trial', { 'src/ok.txt': 'ok\n' }, { from: 'develop', message: 'the work' });
    const pull = box.box.repo.pull({ head: 'dev/trial', base: 'develop', title: 'the trial branch', body: '' });
    const answer = await box.ask('pr.adopt', { repo: box.box.box.repoId, number: pull.number });
    const pr = answer as PrAnswer;
    await box.verify(pr.id);
    await box.publish(pr.id);

    await writeNonTaskReports(box.deps());
    // A second pass keeps one report per pull request rather than a pile of them.
    await writeNonTaskReports(box.deps());
    const rows = box.box.db.prepare('SELECT md_blob, html_blob FROM reports WHERE pr_id = ? AND task_id IS NULL').all(pr.id) as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.length, 1, 'one report for the pull request');

    const store = createBlobStore(box.box.box.blobsRoot);
    const markdown = Buffer.from(store.get(String(rows[0]?.['md_blob']))).toString('utf8');
    const html = Buffer.from(store.get(String(rows[0]?.['html_blob']))).toString('utf8');
    assert.match(markdown, /## Commits no verification covers/);
    assert.match(html, /<!doctype html>/);
  } finally {
    await box.close();
  }
});

/** Pushes one branch the test built by hand, and reads the remote into the fake. */
function push(box: NonTaskBox, branch: string): void {
  box.box.git(['push', '--quiet', 'origin', branch]);
  box.sync();
}

/** The commit a branch holds in the owner's clone. */
function tip(box: NonTaskBox, branch: string): string {
  return box.box.git(['rev-parse', branch]);
}

/** A commit on the clone, with the identity the sandbox's remote accepts. */
function commit(box: NonTaskBox, message: string): void {
  box.box.git(['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', 'commit', '--quiet', '--message', message]);
}

/** One managed row for a pull request that belongs to no task, ready to be reported. */
function insertPull(box: NonTaskBox, input: { readonly id: string; readonly number: number; readonly head: string }): void {
  const now = new Date('2026-12-05T02:00:00.000Z').toISOString();
  box.box.db
    .prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
       VALUES (?, ?, ?, 'dev/trial', 'develop', NULL, 0, 'owner', 'standard', '', 'verified', ?, ?, NULL, 0, NULL, NULL, NULL, ?)`,
    )
    .run(input.id, box.box.box.repoId, input.number, input.head, input.head, now);
  box.box.db
    .prepare(
      `INSERT INTO runs (id, pr_id, head, published, target_tip, merge_result, merge_tree, spec_digests_json, config_digest, state, outcome, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, NULL, '{}', 'cfg', 'done', 'verified', ?)`,
    )
    .run(`RUN${input.id.slice(3)}`, input.id, input.head, tip(box, 'develop'), input.head, now);
}

/** The report of one pull request, as the report step builds it. */
async function reportOf(box: NonTaskBox, prId: string) {
  const report = await prReportOf(box.deps(), prId);
  assert.ok(report !== null, 'the report was built');
  return report;
}

/** The commits the report marks uncovered, by sha. */
function uncoveredOf(report: Awaited<ReturnType<typeof reportOf>>): Set<string> {
  return new Set(report.commits.filter((entry) => !entry.covered).map((entry) => entry.sha));
}

test('FR-503.1 a verified landing covers only the commit it landed, so an unverified commit below it stays uncovered', async () => {
  const box = await nontaskBox([{ source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' }]);
  try {
    box.branch('develop', { 'develop.txt': 'develop\n' }, { from: 'main' });
    const below = box.branch('dev/trial', { 'src/ok.txt': 'ok\n' }, { from: 'develop', message: 'unverified work' });
    const landing = box.branch('dev/trial', { 'later.txt': 'later\n' }, { from: 'dev/trial', message: 'a verified landing' });
    box.bareClone();
    const key = box.box.box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] });
    insertLanding(box, { task: key, merge: landing, head: landing, tree: box.box.git(['rev-parse', `${landing}^{tree}`]), number: 911 });
    insertPull(box, { id: 'PRBELOW000000000000000000', number: 501, head: landing });

    const report = await reportOf(box, 'PRBELOW000000000000000000');
    const uncovered = uncoveredOf(report);
    assert.ok(uncovered.has(below), 'the commit no run judged is listed as uncovered');
    assert.ok(!uncovered.has(landing), 'the verified landing itself is covered');
  } finally {
    await box.close();
  }
});

test('FR-503.1 a squash landing covers its own commit only, and a revert of it is uncovered', async () => {
  const box = await nontaskBox([{ source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' }]);
  try {
    box.branch('develop', { 'develop.txt': 'develop\n' }, { from: 'main' });
    const landing = box.branch('dev/trial', { 'src/ok.txt': 'ok\n' }, { from: 'develop', message: 'the landing' });
    box.box.git(['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', 'revert', '--no-edit', landing]);
    const revert = tip(box, 'dev/trial');
    push(box, 'dev/trial');
    box.bareClone();
    const key = box.box.box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] });
    insertLanding(box, { task: key, merge: landing, head: landing, tree: box.box.git(['rev-parse', `${landing}^{tree}`]), number: 912 });
    insertPull(box, { id: 'PRREVERT00000000000000000', number: 502, head: revert });

    const report = await reportOf(box, 'PRREVERT00000000000000000');
    const uncovered = uncoveredOf(report);
    assert.ok(uncovered.has(revert), 'the revert nobody verified is uncovered');
    assert.ok(!uncovered.has(landing), 'the squash commit that landed verified is covered');
  } finally {
    await box.close();
  }
});

test('FR-503.1 a merge-commit landing covers its second-parent range and its own commit', async () => {
  const box = await nontaskBox([{ source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' }]);
  try {
    box.branch('develop', { 'develop.txt': 'develop\n' }, { from: 'main' });
    const branch = box.branch('feature/merged', { 'src/ok.txt': 'ok\n' }, { from: 'develop', message: 'the work' });
    box.box.git(['checkout', '--quiet', '-B', 'dev/trial', 'develop']);
    box.box.git(['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', 'merge', '--no-ff', '--message', 'merge the work', 'feature/merged']);
    const merge = tip(box, 'dev/trial');
    box.box.box.write('later.txt', 'later\n');
    box.box.git(['add', '-A']);
    commit(box, 'unverified work');
    const later = tip(box, 'dev/trial');
    push(box, 'dev/trial');
    box.bareClone();
    const key = box.box.box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] });
    insertLanding(box, { task: key, merge, head: branch, tree: box.box.git(['rev-parse', `${merge}^{tree}`]), number: 913 });
    insertPull(box, { id: 'PRMERGE000000000000000000', number: 503, head: later });

    const report = await reportOf(box, 'PRMERGE000000000000000000');
    const uncovered = uncoveredOf(report);
    assert.ok(!uncovered.has(merge), 'the merge commit is covered');
    assert.ok(!uncovered.has(branch), 'the commit the merge brought in is covered');
    assert.ok(uncovered.has(later), 'the commit after the merge is uncovered');
  } finally {
    await box.close();
  }
});

test('FR-503.1 a rebase landing covers the copies it made, and nothing else on the source', async () => {
  const box = await nontaskBox([{ source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' }]);
  try {
    box.branch('develop', { 'develop.txt': 'develop\n' }, { from: 'main' });
    const first = box.branch('feature/rebased', { 'src/ok.txt': 'ok\n' }, { from: 'develop', message: 'first' });
    const second = box.branch('feature/rebased', { 'b.txt': 'b\n' }, { from: 'feature/rebased', message: 'second' });
    box.box.git(['checkout', '--quiet', '-B', 'dev/trial', 'develop']);
    box.box.git(['-c', 'user.name=GitHub', '-c', 'user.email=noreply@github.com', 'cherry-pick', first]);
    box.box.git(['-c', 'user.name=GitHub', '-c', 'user.email=noreply@github.com', 'cherry-pick', second]);
    const copiedSecond = tip(box, 'dev/trial');
    const copiedFirst = box.box.git(['rev-parse', 'HEAD~1']);
    box.box.box.write('later.txt', 'later\n');
    box.box.git(['add', '-A']);
    commit(box, 'unverified work');
    const later = tip(box, 'dev/trial');
    push(box, 'dev/trial');
    box.bareClone();
    const key = box.box.box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] });
    insertLanding(box, { task: key, merge: copiedSecond, head: second, tree: box.box.git(['rev-parse', `${copiedSecond}^{tree}`]), number: 914 });
    insertPull(box, { id: 'PRREBASE00000000000000000', number: 504, head: later });

    const report = await reportOf(box, 'PRREBASE00000000000000000');
    const uncovered = uncoveredOf(report);
    assert.ok(!uncovered.has(copiedFirst), 'the first rebased copy is covered');
    assert.ok(!uncovered.has(copiedSecond), 'the last rebased copy is covered');
    assert.ok(uncovered.has(later), 'the commit after the rebase is uncovered');
  } finally {
    await box.close();
  }
});
