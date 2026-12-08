/**
 * Outside work: a branch moved by something other than Nova, and what that leaves unverified.
 *
 * A commit nobody in Nova pushed changes what a target will hold without any run having judged
 * it, so the watch records it rather than letting it pass: the commits and their authors, the
 * files they touch, and the requirements they touch (FR-609.2). The requirements are the ones a
 * COMPLETED task on the same target cited whose landed change shares a file with it — and, when
 * the change is to a test pattern, `nova.yaml` or a check file, every requirement the repo has
 * evidence for, because a change there can weaken what any of them is judged by. Until a later
 * verified landing of a task citing them covers the same target, they read as "not re-verified".
 *
 * Recording it is bookkeeping, not a verdict: nothing here writes evidence, moves a task or
 * posts a status. Acknowledging a row is the owner saying they have seen it (O9), and it too
 * verifies nothing (FR-802.2) — the row keeps its place until a landing covers it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../core/events.ts';
import { notFoundError } from '../core/errors.ts';
import { anyPathMatches } from '../specs/paths.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import type { OutsideKind } from './names.ts';

/** One commit of an outside change, as the row keeps it. */
export interface OutsideCommit {
  readonly sha: string;
  readonly author: string;
  readonly email: string;
  readonly subject: string;
}

/** One `outside_work` row, with its JSON columns parsed. */
export interface OutsideEntry {
  readonly id: string;
  readonly repo_id: string;
  readonly branch: string;
  readonly from_sha: string;
  readonly to_sha: string;
  readonly commits: readonly OutsideCommit[];
  readonly files: readonly string[];
  readonly touched: readonly string[];
  readonly kind: OutsideKind;
  /** The decision that acknowledged it, or null while it still waits for one. */
  readonly ack_decision_id: string | null;
  readonly created_at: string;
}

/** What to record about one outside change. */
export interface OutsideInput {
  readonly repo_id: string;
  readonly branch: string;
  readonly from_sha: string;
  readonly to_sha: string;
  readonly commits: readonly OutsideCommit[];
  readonly files: readonly string[];
  readonly touched: readonly string[];
  readonly kind: OutsideKind;
  /**
   * The GitHub id of the status a `foreign_status` row is about.
   *
   * One status is one thing somebody did, so the id is what tells two hand-posted lines on the same
   * head apart, and what keeps one of them from being reported twice.
   */
  readonly status_id?: string | undefined;
}

/** A JSON column of text, or an empty list when the row holds none. */
function textsOf(value: unknown): string[] {
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/** The commits a JSON column holds, keeping only the ones this build can read. */
function commitsOf(value: unknown): OutsideCommit[] {
  if (typeof value !== 'string' || value.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const commits: OutsideCommit[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const fields = entry as Record<string, unknown>;
    commits.push({
      sha: String(fields['sha'] ?? ''),
      author: String(fields['author'] ?? ''),
      email: String(fields['email'] ?? ''),
      subject: String(fields['subject'] ?? ''),
    });
  }
  return commits;
}

function entryOf(row: Record<string, unknown>): OutsideEntry {
  return {
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    branch: String(row['branch']),
    from_sha: String(row['from_sha']),
    to_sha: String(row['to_sha']),
    commits: commitsOf(row['commits_json']),
    files: textsOf(row['files_json']),
    touched: textsOf(row['touched_json']),
    kind: String(row['kind']) as OutsideKind,
    ack_decision_id:
      row['ack_decision_id'] === null || row['ack_decision_id'] === undefined ? null : String(row['ack_decision_id']),
    created_at: String(row['created_at']),
  };
}

/** Every outside change recorded, oldest first, or only the ones nobody has acknowledged. */
export function listOutsideWork(
  db: DatabaseSync,
  options: { readonly open?: boolean | undefined; readonly repoId?: string | undefined } = {},
): OutsideEntry[] {
  const where: string[] = [];
  const values: string[] = [];
  if (options.open === true) where.push('ack_decision_id IS NULL');
  if (options.repoId !== undefined) {
    where.push('repo_id = ?');
    values.push(options.repoId);
  }
  const sql = `SELECT * FROM outside_work${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY created_at, id`;
  const rows = (values.length === 0 ? db.prepare(sql).all() : db.prepare(sql).all(...values)) as Array<
    Record<string, unknown>
  >;
  return rows.map(entryOf);
}

/** One recorded outside change, or a refusal naming the id nobody holds. */
export function outsideWorkById(db: DatabaseSync, id: string): OutsideEntry {
  const row = db.prepare('SELECT * FROM outside_work WHERE id = ?').get(id.trim()) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) {
    throw notFoundError(
      `No outside change has id ${id.trim()}.`,
      'Run "nova outside list" to see the changes recorded, with their ids.',
    );
  }
  return entryOf(row);
}

/** Records one outside change and the event that says so, in one transaction. */
export function recordOutsideWork(db: DatabaseSync, input: OutsideInput, now: Date): OutsideEntry {
  const id = ulid(now.getTime());
  const at = now.toISOString();
  withTx(db, (tx) => {
    tx.prepare(
      `INSERT INTO outside_work (id, repo_id, branch, from_sha, to_sha, commits_json, files_json, touched_json, kind, ack_decision_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      id,
      input.repo_id,
      input.branch,
      input.from_sha,
      input.to_sha,
      JSON.stringify(input.commits),
      JSON.stringify(input.files),
      JSON.stringify(input.touched),
      input.kind,
      at,
    );
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'outside.found',
      subject: input.branch,
      data: {
        id,
        repo: input.repo_id,
        from: input.from_sha,
        to: input.to_sha,
        commits: input.commits.length,
        files: input.files.length,
        touched: [...input.touched],
        kind: input.kind,
        ...(input.status_id === undefined ? {} : { status_id: input.status_id }),
      },
      now,
    });
  });
  return outsideWorkById(db, id);
}

/**
 * True when one foreign status is already reported.
 *
 * The id GitHub gave the line is the only thing that tells two hand-posted statuses on one head
 * apart, so it is what the record is keyed on: a line already listed is not listed again, and a
 * second line is a second row (FR-609.3).
 */
export function foreignStatusReported(db: DatabaseSync, repoId: string, statusId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM events
        WHERE type = 'outside.found'
          AND json_extract(data_json, '$.kind') = 'foreign_status'
          AND json_extract(data_json, '$.repo') = ?
          AND json_extract(data_json, '$.status_id') = ?
        LIMIT 1`,
    )
    .get(repoId, statusId);
  return row !== undefined;
}

/**
 * The commits an outside row on one branch already reports.
 *
 * A push is judged by the commits it carried, and a commit some row already names is not a second
 * change: the walk skips what is reported instead of adding the same commit to a second row, so a
 * landing that carried a commit below it does not report that commit twice (FR-609.2).
 */
export function reportedOutsideCommits(db: DatabaseSync, repoId: string, branch: string): ReadonlySet<string> {
  const rows = db
    .prepare('SELECT commits_json FROM outside_work WHERE repo_id = ? AND branch = ?')
    .all(repoId, branch) as Array<Record<string, unknown>>;
  const shas = new Set<string>();
  for (const row of rows) for (const commit of commitsOf(row['commits_json'])) shas.add(commit.sha);
  return shas;
}

/**
 * The outside rows that could be about one commit: the ones on its branch that name it, whether
 * it is where the row ends or one the row is made of.
 *
 * A row's tip is where the walk stopped, which is not where a landing landed: an outsider commit
 * on top of a landing leaves a row ending above it, and that row still carries the landing's
 * commit (FR-609.2).
 */
export function outsideRowsNaming(db: DatabaseSync, repoId: string, branch: string, sha: string): OutsideEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM outside_work
        WHERE repo_id = ? AND branch = ? AND (to_sha = ? OR instr(commits_json, ?) > 0)
        ORDER BY created_at, id`,
    )
    .all(repoId, branch, sha, `"${sha}"`) as Array<Record<string, unknown>>;
  return rows.map(entryOf).filter((row) => row.to_sha === sha || row.commits.some((commit) => commit.sha === sha));
}

/**
 * What an outside row still reports once the commits of one landing are taken out of it.
 *
 * A landing accounts for its own commit and nothing else: a push the landing was made on is still
 * somebody else's change, and it stays. A rewrite is the fact that the branch no longer held where
 * it was, and taking the landing's commit out of it does not unmake that fact, so the row stays
 * even when it reports nothing else (FR-609.1, FR-609.2). A foreign status is the same kind of
 * fact: no landing makes somebody else's `nova/verify` line one the owner acknowledged.
 */
export function withoutCommits(
  entry: OutsideEntry,
  removed: ReadonlySet<string>,
): { readonly commits: OutsideCommit[]; readonly remove: boolean } {
  const commits = entry.commits.filter((commit) => !removed.has(commit.sha));
  const kept = entry.kind === 'rewrite' || entry.kind === 'foreign_status';
  return { commits, remove: commits.length === 0 && !kept };
}

/** One row's change, as the transaction that writes a landing applies it. */
export interface OutsideRetirement {
  readonly id: string;
  readonly kind: OutsideKind;
  readonly from_sha: string;
  readonly to_sha: string;
  readonly commits: readonly OutsideCommit[];
  readonly files: readonly string[];
  readonly touched: readonly string[];
  /** True when the row has nothing left to report and is not a rewrite. */
  readonly remove: boolean;
}

/**
 * Applies what a recognised landing leaves of the outside rows it touches, inside the transaction
 * that writes the landing.
 *
 * The change and its event commit together, so no cycle leaves work behind that nothing is going
 * to cover, and the event log keeps what was retired and why (FR-609.1).
 */
export function retireOutsideWork(db: DatabaseSync, retirements: readonly OutsideRetirement[], now: Date): number {
  let retired = 0;
  for (const entry of retirements) {
    if (entry.remove) {
      db.prepare('DELETE FROM outside_work WHERE id = ?').run(entry.id);
    } else {
      const updated = db
        .prepare(
          `UPDATE outside_work SET commits_json = ?, files_json = ?, touched_json = ?, to_sha = ?
            WHERE id = ?`,
        )
        .run(
          JSON.stringify(entry.commits),
          JSON.stringify(entry.files),
          JSON.stringify(entry.touched),
          entry.to_sha,
          entry.id,
        );
      if (Number(updated.changes) === 0) continue;
    }
    appendEvent(db, {
      actor: 'service',
      route: 'service',
      type: 'outside.retired',
      subject: entry.to_sha,
      data: {
        id: entry.id,
        kind: entry.kind,
        from: entry.from_sha,
        to: entry.to_sha,
        commits: entry.commits.map((commit) => commit.sha),
        removed: entry.remove,
      },
      now,
    });
    retired += 1;
  }
  return retired;
}

/** Every requirement id cited by tasks in the repo that a run has evidence for. */
export function requirementsWithEvidence(db: DatabaseSync, repoId: string): string[] {
  const rows = db
    .prepare(
      `SELECT t.req_ids_json AS req_ids FROM tasks t
        WHERE t.repo_id = ?
          AND EXISTS (SELECT 1 FROM evidence e
                        JOIN runs r ON r.id = e.run_id
                        JOIN managed_prs p ON p.id = r.pr_id
                       WHERE p.task_id = t.id)
        ORDER BY t.created_at, t.id`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
  const ids = new Set<string>();
  for (const row of rows) for (const id of textsOf(row['req_ids'])) ids.add(id);
  return [...ids].sort();
}

/** True when a path is one of the files a profile's test patterns name. */
function isTestFile(path: string, patterns: readonly string[]): boolean {
  for (const glob of patterns) {
    let pattern = glob;
    while (pattern !== '') {
      if (anyPathMatches([pattern], path)) return true;
      if (!pattern.startsWith('**/')) return false;
      pattern = pattern.slice('**/'.length);
    }
  }
  return false;
}

/** What the touched-requirements read needs beside the files an outside change holds. */
export interface TouchedInput {
  /** The files each COMPLETED task landed, keyed by task id. */
  readonly landedFiles: ReadonlyMap<string, readonly string[]>;
  /** The profile's test patterns, and the files whose change can weaken any judgement. */
  readonly testPatterns: readonly string[];
  readonly checkFiles: readonly string[];
}

/**
 * The requirements an outside change touches (FR-609.2).
 *
 * A requirement is touched when a COMPLETED task on this repo cited it and the change it landed
 * shares a file with the outside change: the same file is what the outside commit could change
 * under a judgement that already passed. A change to a test pattern, to `nova.yaml` or to a check
 * file is touched by every requirement the repo has evidence for, because it can change how any
 * of them is judged.
 */
export function requirementsTouchedBy(
  db: DatabaseSync,
  repoId: string,
  files: readonly string[],
  input: TouchedInput,
): string[] {
  const touched = new Set<string>();
  const rows = db
    .prepare(`SELECT id, req_ids_json FROM tasks WHERE repo_id = ? AND state = 'COMPLETED' ORDER BY created_at, id`)
    .all(repoId) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const landed = input.landedFiles.get(String(row['id'])) ?? [];
    if (!landed.some((path) => files.includes(path))) continue;
    for (const id of textsOf(row['req_ids_json'])) touched.add(id);
  }
  const wide =
    files.includes('nova.yaml') ||
    files.some((path) => input.checkFiles.includes(path)) ||
    files.some((path) => isTestFile(path, input.testPatterns));
  if (wide) for (const id of requirementsWithEvidence(db, repoId)) touched.add(id);
  return [...touched].sort();
}

/**
 * The requirements that read "not re-verified" now.
 *
 * They are the ones an outside change touched, less those a verified landing covered afterwards
 * on the same target (FR-502.2). Acknowledging the change does not take them out of this list:
 * the acknowledgement says the owner has seen the change, not that anything was verified.
 */
export function notReverifiedRequirements(db: DatabaseSync, repoId: string): string[] {
  const rows = db
    .prepare('SELECT branch, touched_json, created_at FROM outside_work WHERE repo_id = ? ORDER BY created_at, id')
    .all(repoId) as Array<Record<string, unknown>>;
  const pending = new Set<string>();
  for (const row of rows) {
    const covered = new Set<string>();
    const landings = db
      .prepare(
        `SELECT t.req_ids_json AS req_ids
           FROM tasks t
           JOIN managed_prs p ON p.task_id = t.id
           JOIN landings l ON l.pr_id = p.id
          WHERE t.repo_id = ? AND p.target = ? AND l.created_at > ? AND l.verdict = 'verified'
          ORDER BY l.created_at`,
      )
      .all(repoId, String(row['branch']), String(row['created_at'])) as Array<Record<string, unknown>>;
    for (const landing of landings) for (const id of textsOf(landing['req_ids'])) covered.add(id);
    for (const id of textsOf(row['touched_json'])) if (!covered.has(id)) pending.add(id);
  }
  return [...pending].sort();
}

/**
 * Records the owner's acknowledgement of one outside change.
 *
 * It writes the decision id on the row and nothing else: no status, no evidence, no landing and
 * no task moves, because acknowledging that somebody else changed a branch is not verifying it
 * (FR-802.2).
 */
export function applyOutsideAck(db: DatabaseSync, id: string, decisionId: string, at: Date, route: string): void {
  const current = db.prepare('SELECT branch, ack_decision_id FROM outside_work WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (current === undefined) {
    throw notFoundError(
      `No outside change has id ${id}.`,
      'Run "nova outside list" to see the changes recorded, with their ids.',
    );
  }
  db.prepare('UPDATE outside_work SET ack_decision_id = ? WHERE id = ? AND ack_decision_id IS NULL').run(decisionId, id);
  appendEvent(db, {
    actor: 'owner',
    route,
    type: 'outside.acked',
    subject: String(current['branch']),
    data: { id, decision: decisionId },
    now: at,
  });
}
