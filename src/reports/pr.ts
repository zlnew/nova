/**
 * The report of a pull request that is not a single task (FR-503.1).
 *
 * A pull request the owner asked Nova to open or adopt carries whatever landed on its branch,
 * which may be several tasks' work and commits nobody verified. So its report says three things:
 * the tasks whose landings the pull request includes, those tasks' requirements and states, and
 * every commit in the change no verification covers (A§11 step 4).
 *
 * Covered commits are the ones Nova saw land verified: for a landing whose verdict is `verified`,
 * the commits of the branch that landed are the ones the verified tree was built from, so they
 * are covered too, together with the commit GitHub made. A commit in the change that is in none
 * of them is listed.
 *
 * The report is data first and Markdown second. Nothing here decides a verdict: the verdict is
 * the run's, and this reads it.
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { approvedRequirements } from '../specs/approved.ts';
import { bareClonePath } from '../runner/paths.ts';
import { findManagedPr, runOf, type ManagedPrRow, type RunRow } from '../runner/queue.ts';
import { branchReader, type BranchReader, type CommitLine, type PollGitDeps, type PollRepoGit } from '../poller/git.ts';
import type { PublishDeps } from '../publish/publish.ts';
import { createBlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';

/** One requirement the report names: the id and the title the approved spec gives it. */
export interface ReportRequirement {
  readonly id: string;
  readonly title: string;
}

/** One task the pull request includes, with what it cites and where it came to. */
export interface ReportTask {
  readonly key: string;
  readonly state: string;
  /** The verdict the landing of this task got, when its landing is the one included. */
  readonly landing: 'verified' | 'unverified' | null;
  readonly requirements: readonly ReportRequirement[];
}

/** One commit of the change, and whether a Nova verification covers it. */
export interface ReportCommit {
  readonly sha: string;
  readonly author: string;
  readonly subject: string;
  readonly covered: boolean;
}

/** Everything the report says about one pull request. */
export interface PrReport {
  readonly pr_id: string;
  readonly number: number | null;
  readonly repo: string;
  readonly source: string;
  readonly target: string;
  readonly head: string | null;
  /** The commit the change is measured from: the target tip the newest run judged. */
  readonly anchor: string | null;
  /** What the pull request's own state came to, in the words its row holds. */
  readonly state: string;
  readonly tasks: readonly ReportTask[];
  readonly commits: readonly ReportCommit[];
  /** Why the range could not be read, when it could not. */
  readonly problem: string | null;
}

/** One landing of the repo, with the head the pull request that landed held. */
interface LandingRow {
  readonly merge_commit_sha: string;
  readonly verdict: string;
  readonly head: string | null;
  readonly task_key: string | null;
  readonly task_state: string | null;
  readonly req_ids: readonly string[];
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** The requirement ids a task row cites, as it stored them. */
function citedOf(value: unknown): readonly string[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** The clone a report reads: the service's bare one when it exists, else the owner's copy. */
function cloneOf(deps: PublishDeps, repo: { readonly id: string; readonly local_path: string }): PollRepoGit {
  const bare = bareClonePath(deps.layout.clones, repo.id);
  return { clone: existsSync(bare) ? bare : repo.local_path, localPath: repo.local_path };
}

/** How git is called for one report. */
function gitDeps(deps: PublishDeps): PollGitDeps {
  return {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  };
}

/** One repo row as the report needs it. */
function repoOf(db: DatabaseSync, repoId: string): { id: string; local_path: string; name: string } | undefined {
  const row = db.prepare('SELECT id, local_path, gh_owner, gh_name FROM repos WHERE id = ?').get(repoId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return undefined;
  return {
    id: text(row['id']),
    local_path: text(row['local_path']),
    name: `${text(row['gh_owner'])}/${text(row['gh_name'])}`,
  };
}

/** The newest finished run of one pull request. */
function newestDoneRun(db: DatabaseSync, prId: string): RunRow | undefined {
  const row = db
    .prepare("SELECT * FROM runs WHERE pr_id = ? AND state = 'done' ORDER BY rowid DESC LIMIT 1")
    .get(prId) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : runOf(row);
}

/** The commit the change is measured from: the target tip the newest run judged. */
function anchorOf(db: DatabaseSync, pr: ManagedPrRow): string | null {
  const run = newestDoneRun(db, pr.id);
  if (run?.target_tip !== null && run?.target_tip !== undefined) return run.target_tip;
  const row = db.prepare('SELECT sha FROM branch_tips WHERE repo_id = ? AND branch = ?').get(pr.repo_id, pr.target) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? null : text(row['sha']);
}

/** Every landing of one repo, with the task its pull request belonged to. */
function landingsOf(db: DatabaseSync, repoId: string): LandingRow[] {
  const rows = db
    .prepare(
      `SELECT l.merge_commit_sha AS merge_commit_sha, l.verdict AS verdict, p.head_sha AS head_sha,
              t.key AS task_key, t.state AS task_state, t.req_ids_json AS req_ids_json
         FROM landings l
         JOIN managed_prs p ON p.id = l.pr_id
         LEFT JOIN tasks t ON t.id = p.task_id
        WHERE p.repo_id = ?
        ORDER BY l.created_at, l.rowid`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    merge_commit_sha: text(row['merge_commit_sha']),
    verdict: text(row['verdict']),
    head: optionalText(row['head_sha']),
    task_key: optionalText(row['task_key']),
    task_state: optionalText(row['task_state']),
    req_ids: citedOf(row['req_ids_json']),
  }));
}

/**
 * Every commit one verified landing itself put on its target, as the commit shas it covers.
 *
 * A squash is one commit and covers only itself. A merge commit covers itself and the range from
 * its first parent to its second, which is the branch it merged. A rebase covers itself and the
 * copies GitHub made of the branch's commits (`rebaseCopies`). Nothing else is covered: a commit
 * that was on the branch but that no landing brought in was never verified, so a read that cannot
 * tell which of the three a landing was covers only the commit it knows — the landing's own.
 */
async function coveredBy(reader: BranchReader, landing: LandingRow): Promise<Set<string>> {
  const covered = new Set<string>([landing.merge_commit_sha]);
  const parents = await reader.parentsOf(landing.merge_commit_sha);
  if (parents === null) return covered;
  if (parents.length >= 2) {
    const first = parents[0];
    const second = parents[1];
    if (first === undefined || second === undefined) return covered;
    const range = await reader.commitsBetween(first, second);
    if (range === null) return covered;
    for (const commit of range) covered.add(commit.sha);
    return covered;
  }
  if (landing.head === null) return covered;
  for (const sha of await reader.rebaseCopies(landing.merge_commit_sha, landing.head)) covered.add(sha);
  return covered;
}

/** The requirements one task cites, with the titles the approved spec gives them. */
function requirementsOf(db: DatabaseSync, repoId: string, reqIds: readonly string[]): ReportRequirement[] {
  if (reqIds.length === 0) return [];
  try {
    return approvedRequirements(db, repoId, reqIds).map((requirement) => ({ id: requirement.id, title: requirement.title }));
  } catch {
    // A spec that cannot be read still names the ids the task cited; the titles are the only loss.
    return reqIds.map((id) => ({ id, title: '' }));
  }
}

/**
 * Builds the report of one managed pull request.
 *
 * A pull request whose change cannot be read says so rather than claiming every commit is
 * covered: a report that guessed would be the one thing a reader relies on being true.
 */
export async function prReportOf(deps: PublishDeps, prId: string): Promise<PrReport | null> {
  const pr = findManagedPr(deps.db, prId);
  if (pr === undefined) return null;
  const repo = repoOf(deps.db, pr.repo_id);
  if (repo === undefined) return null;

  const run = newestDoneRun(deps.db, pr.id);
  const head = pr.head_sha ?? run?.head ?? null;
  const anchor = anchorOf(deps.db, pr);
  const base: Omit<PrReport, 'tasks' | 'commits' | 'problem'> = {
    pr_id: pr.id,
    number: pr.number,
    repo: repo.name,
    source: pr.source,
    target: pr.target,
    head,
    anchor,
    state: pr.state,
  };
  if (head === null || anchor === null) {
    return { ...base, tasks: [], commits: [], problem: 'the change cannot be read: the head or the target tip is not known' };
  }

  const reader = branchReader(cloneOf(deps, repo), gitDeps(deps));
  const changed: readonly CommitLine[] | null = await reader.commitsBetween(anchor, head);
  if (changed === null) {
    return { ...base, tasks: [], commits: [], problem: 'git could not list the commits of the change' };
  }
  const inRange = new Set(changed.map((commit) => commit.sha));

  const landings = landingsOf(deps.db, pr.repo_id);
  const covered = new Set<string>();
  for (const landing of landings) {
    if (landing.verdict !== 'verified') continue;
    for (const sha of await coveredBy(reader, landing)) covered.add(sha);
  }

  const tasks: ReportTask[] = [];
  const seen = new Set<string>();
  for (const landing of landings) {
    if (!inRange.has(landing.merge_commit_sha)) continue;
    if (landing.task_key === null || seen.has(landing.task_key)) continue;
    seen.add(landing.task_key);
    tasks.push({
      key: landing.task_key,
      state: landing.task_state ?? '',
      landing: landing.verdict === 'verified' ? 'verified' : 'unverified',
      requirements: requirementsOf(deps.db, pr.repo_id, landing.req_ids),
    });
  }

  return {
    ...base,
    tasks,
    commits: changed.map((commit) => ({
      sha: commit.sha,
      author: commit.author,
      subject: commit.subject,
      covered: covered.has(commit.sha),
    })),
    problem: null,
  };
}

/** One line naming a commit: its short sha, its subject and who wrote it. */
function commitLine(commit: ReportCommit): string {
  return `- ${commit.sha.slice(0, 12)} ${commit.subject} (${commit.author})`;
}

/** The report as Markdown: the same content the HTML carries. */
export function renderPrReport(report: PrReport): string {
  const lines: string[] = [
    `# Pull request ${report.number === null ? '(no number yet)' : `#${String(report.number)}`}: ${report.source} -> ${report.target}`,
    '',
    `Repo: ${report.repo}`,
    `State: ${report.state}`,
    `Head: ${report.head ?? 'unknown'}`,
    `Measured from: ${report.anchor ?? 'unknown'}`,
    '',
    '## Tasks included',
  ];
  if (report.tasks.length === 0) lines.push('- none');
  for (const task of report.tasks) {
    const landing = task.landing === null ? '' : `, landed ${task.landing}`;
    lines.push(`- ${task.key} (${task.state}${landing})`);
    if (task.requirements.length === 0) lines.push('  - requirements: none cited');
    for (const requirement of task.requirements) {
      lines.push(`  - ${requirement.id} ${requirement.title}`.trimEnd());
    }
  }
  lines.push('', '## Commits no verification covers');
  const uncovered = report.commits.filter((commit) => !commit.covered);
  if (report.problem !== null) lines.push(`- ${report.problem}`);
  else if (uncovered.length === 0) lines.push('- none: every commit is covered by a verified landing');
  else for (const commit of uncovered) lines.push(commitLine(commit));
  lines.push('', '## Commits');
  if (report.commits.length === 0) lines.push('- none');
  for (const commit of report.commits) lines.push(`${commitLine(commit)}${commit.covered ? ' — covered' : ''}`);
  return `${lines.join('\n')}\n`;
}

/** The report as HTML, with the Markdown it carries as plain text. */
export function renderPrReportHtml(report: PrReport): string {
  const escaped = renderPrReport(report)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Pull request ${report.number === null ? '' : String(report.number)}</title></head><body><pre>${escaped}</pre></body></html>\n`;
}

/** The blob store the report's two halves are filed in. */
function storeOf(deps: PublishDeps): { put(bytes: Buffer): string } {
  return deps.blobs ?? createBlobStore(deps.layout.blobs);
}

/**
 * Writes the report of one pull request, replacing the one a previous verdict left.
 *
 * A row per pull request: the report of a change as it stands now, never a pile of them. The
 * bytes are filed by digest, so the row holds the digest of what it says and nothing else.
 */
export async function writePrReport(deps: PublishDeps, prId: string): Promise<string | null> {
  const report = await prReportOf(deps, prId);
  if (report === null) return null;
  const blobs = storeOf(deps);
  const markdown = renderPrReport(report);
  const html = renderPrReportHtml(report);
  const mdBlob = blobs.put(Buffer.from(markdown, 'utf8'));
  const htmlBlob = blobs.put(Buffer.from(html, 'utf8'));
  const now = deps.now?.() ?? new Date();
  withTx(deps.db, (tx) => {
    const existing = tx.prepare('SELECT id FROM reports WHERE pr_id = ? AND task_id IS NULL').get(prId) as
      | Record<string, unknown>
      | undefined;
    if (existing === undefined) {
      tx.prepare(
        `INSERT INTO reports (id, task_id, pr_id, md_blob, html_blob, created_at) VALUES (?, NULL, ?, ?, ?, ?)`,
      ).run(ulid(now.getTime()), prId, mdBlob, htmlBlob, now.toISOString());
      return;
    }
    tx.prepare('UPDATE reports SET md_blob = ?, html_blob = ?, created_at = ? WHERE id = ?').run(
      mdBlob,
      htmlBlob,
      now.toISOString(),
      String(existing['id']),
    );
  });
  return prId;
}

/**
 * Writes the report of every pull request that belongs to no task and whose report is missing or
 * older than the verdict that stands.
 *
 * A verified pull request gets one; one that already has a report keeps it current when a later
 * run sent the change back or left it waiting, so a reader never sees coverage that has moved. A
 * report is written again when a run finished after it — a re-verification, a new head, a target
 * that moved — and nothing is generated for a pull request with no new verdict, so a cycle costs
 * one query and no git.
 */
export async function writeNonTaskReports(deps: PublishDeps): Promise<string[]> {
  const rows = deps.db
    .prepare(
      `SELECT p.id AS id
         FROM managed_prs p
        WHERE p.task_id IS NULL
          AND (p.state = 'verified' OR EXISTS (SELECT 1 FROM reports r WHERE r.pr_id = p.id AND r.task_id IS NULL))
          AND (NOT EXISTS (SELECT 1 FROM reports r WHERE r.pr_id = p.id AND r.task_id IS NULL)
               OR COALESCE((SELECT MAX(r.created_at) FROM reports r WHERE r.pr_id = p.id AND r.task_id IS NULL), '0000') <=
                  COALESCE((SELECT MAX(n.created_at) FROM runs n WHERE n.pr_id = p.id AND n.state = 'done'), '0000'))
        ORDER BY p.created_at, p.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  const written: string[] = [];
  for (const row of rows) {
    const prId = text(row['id']);
    try {
      if ((await writePrReport(deps, prId)) !== null) written.push(prId);
    } catch (error) {
      deps.log?.write({
        level: 'warn',
        event: 'pr.report_failed',
        pr: prId,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return written;
}
