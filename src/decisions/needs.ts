/**
 * What is waiting for the owner's decision.
 *
 * Each kind of work that can stall adds its own source here; the list is one read, so
 * `nova decisions` and the UI show the same items without asking the repos anything.
 *
 * A repo whose access check fails is one of them: its GitHub actions are paused until the
 * git credentials or the account's token work, and the item carries the failing half and
 * the cause so the owner knows what to fix.
 *
 * Outside work is the third: a branch somebody other than Nova moved, which no run judged and
 * which the owner has to see before it reads as anything but unverified (FR-609.2). The item
 * carries the commits and their authors and the requirements still reading "not re-verified",
 * and the next step is the command that acknowledges it.
 *
 * A task that cannot move by itself is the other: BLOCKED after its third failed verification
 * (FR-205.2), waiting in NEEDS_APPROVAL for a waiver or an approved config version, or waiting in
 * REVIEW for the owner to accept the change or ask for another one (FR-410.1). The cause is the
 * reason the last transition recorded, so the item says what actually happened rather than that
 * something did, and the next step is the command that moves it. A task waiting for review also
 * carries the pull request the owner reads before deciding.
 *
 * The merges are the third source: one the rule hands to the owner and Nova verified, so the owner
 * merges it on GitHub, and one GitHub refused, whose reason is kept so the owner can see why the
 * merge did not happen (FR-606.3, FR-607.1). Neither is a merge action here; the list only names
 * the pull request and the reason.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DecisionEnv } from './kinds.ts';
import { githubPaused } from '../github/access.ts';
import { mergeRuleOf } from '../merge/queue.ts';
import type { RepoRow } from '../registry/types.ts';
import { listOutsideWork, notReverifiedRequirements } from '../poller/outside.ts';
import { lastFailureOf } from '../runner/evidence.ts';
import { specDraftChanges, type DraftChange } from '../specs/approved.ts';
import { prUrlOf } from '../tasks/read.ts';
import { loadTask } from '../tasks/store.ts';

/** One item the owner has to settle before the work can move. */
export interface NeededDecision {
  /** The kind of item, as the decision machinery names it. */
  readonly kind: string;
  /** The row the item hangs from; a repo id here, a task key there. */
  readonly subject: string;
  /** The repository as a person writes it, `owner/name`. */
  readonly repo: string;
  /** The local clone, so the owner knows which folder to fix. */
  readonly path: string;
  /** The GitHub account the API half uses. */
  readonly account: string;
  /** Which half failed: `git_failed`, `api_failed`, or `ok` for a check that never ran. */
  readonly access: string;
  /** The failing half and its cause, in one line. */
  readonly cause: string;
  /** The task's key, when the item is a task. */
  readonly task?: string | undefined;
  /** The state the task waits in, when the item is a task. */
  readonly state?: string | undefined;
  /** The pull request the owner reads before deciding, when the item is about one. */
  readonly pr?: string | undefined;
  /** The spec file of a draft change; `path` above stays the local clone. */
  readonly spec_path?: string | undefined;
}

/** How many items one read returns; a list this long is already more than a person reads. */
const LIMIT = 200;

/** What one read of the list is asked for. */
export interface NeedsOptions {
  /**
   * How many items to return, or `null` for all of them. It defaults to the cap, which is what a
   * command and a page read: past it, the list is more than a person reads in one sitting.
   *
   * A caller that compares the list with the one it read last cycle asks for all of it. A cut
   * list cannot answer what is new: an item that waits outside the cut would read as one that
   * was resolved, and the step that keeps such a record would forget it and tell it again.
   */
  readonly limit?: number | null | undefined;
}

/** The longest cause one item carries; more than this is a report, not a line. */
const MAX_CAUSE = 500;

/**
 * Every item now waiting for the owner, oldest first.
 *
 * `env` is what an approved config is read through, so the merge items say which merger the rule
 * names now. A caller that has no store to hand over still gets the list: a pull request whose
 * rule cannot be read falls back to the merger recorded on its row.
 */
export function needsDecisions(db: DatabaseSync, env: DecisionEnv = {}, options: NeedsOptions = {}): NeededDecision[] {
  const limit = options.limit === undefined ? LIMIT : options.limit;
  const items: NeededDecision[] = [];
  collectTasks(db, items, limit);
  collectSpecDrafts(db, env, items, limit);
  collectOutside(db, items, limit);
  collectMerges(db, env, items, limit);
  collectPullRequests(db, items, limit);
  collectRepos(db, items, limit);
  return limit === null ? items : items.slice(0, limit);
}

/** True when the list already holds as much as this read may return. */
function full(items: readonly NeededDecision[], limit: number | null): boolean {
  return limit !== null && items.length >= limit;
}

/** One pull request as the merge items are read: what the owner needs to open it. */
interface MergeRow {
  readonly id: string;
  readonly repo_id: string;
  readonly number: number;
  readonly target: string;
  readonly source: string;
  readonly merger: string;
  readonly task: string | null;
  readonly task_id: string | null;
  readonly decision_id: string | null;
  readonly repo: string;
  readonly path: string;
  readonly account: string;
  readonly access: string;
  readonly reason: string;
}

const MERGE_COLUMNS = `p.id AS id, p.repo_id AS repo_id, p.number AS number, p.target AS target, p.source AS source,
       p.merger AS merger, p.task_id AS task_id, p.decision_id AS decision_id, t.key AS task,
       r.gh_owner AS gh_owner, r.gh_name AS gh_name,
       r.local_path AS local_path, r.account AS account, r.access AS access`;

function mergeRowOf(row: Record<string, unknown>): MergeRow {
  return {
    id: textOf(row['id']),
    repo_id: textOf(row['repo_id']),
    number: Number(row['number']),
    target: textOf(row['target']),
    source: textOf(row['source']),
    merger: textOf(row['merger']),
    task: row['task'] === null || row['task'] === undefined ? null : String(row['task']),
    task_id: row['task_id'] === null || row['task_id'] === undefined ? null : String(row['task_id']),
    decision_id: row['decision_id'] === null || row['decision_id'] === undefined ? null : String(row['decision_id']),
    repo: `${textOf(row['gh_owner'])}/${textOf(row['gh_name'])}`,
    path: textOf(row['local_path']),
    account: textOf(row['account']),
    access: textOf(row['access']),
    reason: textOf(row['reason']),
  };
}

/** The URL the owner opens to merge or to look at what was refused. */
function pullUrl(row: MergeRow): string {
  return `https://github.com/${row.repo}/pull/${String(row.number)}`;
}

/**
 * The merges waiting on the owner: one GitHub refused, and one the rule hands over.
 *
 * A refused merge is a row of the merge queue that came to `failed`; it stays there as the record
 * of the attempt, and this is what puts it in front of the owner. A pull request whose rule names
 * the owner is listed once its verdict is verified and it has no queue entry, because Nova does not
 * queue what it may not merge.
 */
function collectMerges(db: DatabaseSync, env: DecisionEnv, items: NeededDecision[], limit: number | null): void {
  const refused = db
    .prepare(
      `SELECT ${MERGE_COLUMNS}, q.reason AS reason
         FROM merge_queue q
         JOIN managed_prs p ON p.id = q.pr_id
         JOIN repos r ON r.id = q.repo_id
         LEFT JOIN tasks t ON t.id = p.task_id
        WHERE q.state = 'failed' AND p.state NOT IN ('merged', 'closed')
        ORDER BY q.created_at, q.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const raw of refused) {
    if (full(items, limit)) return;
    const row = mergeRowOf(raw);
    items.push({
      kind: 'merge.refused',
      subject: `${row.repo}#${String(row.number)}`,
      repo: row.repo,
      path: row.path,
      account: row.account,
      access: row.access,
      cause: bounded(
        `GitHub refused Nova's merge into ${row.target}: ${row.reason === '' ? 'no reason was given' : row.reason}; ` +
          `open ${pullUrl(row)} and merge it yourself, or ask for another change`,
      ),
      ...(row.task === null ? {} : { task: row.task }),
      state: 'merge refused',
      pr: pullUrl(row),
    });
  }

  const held = db
    .prepare(
      `SELECT ${MERGE_COLUMNS}
         FROM managed_prs p
         LEFT JOIN tasks t ON t.id = p.task_id
         JOIN repos r ON r.id = p.repo_id
        WHERE p.state = 'verified' AND p.number IS NOT NULL
          AND (p.task_id IS NULL OR t.state = 'VERIFIED')
          AND NOT EXISTS (SELECT 1 FROM merge_queue q WHERE q.pr_id = p.id)
        ORDER BY p.created_at, p.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const raw of held) {
    if (full(items, limit)) return;
    const row = mergeRowOf(raw);
    const rule = mergeRuleOf(db, env, { repo_id: row.repo_id, source: row.source, target: row.target });
    const merger = rule === undefined ? row.merger : rule.merger;
    if (row.task_id === null) {
      // A pull request that belongs to no task is the owner's to merge unless a decision lets Nova
      // merge it: one the rule names the owner for, and one whose rule names Nova but which no
      // decision covers, both wait for them.
      if (merger === 'nova' && row.decision_id !== null) continue;
    } else if (merger !== 'owner') {
      continue;
    }
    const cause =
      row.task_id !== null || merger === 'owner'
        ? `your rule names you as the merger of ${row.source} into ${row.target}; merge ${pullUrl(row)} on GitHub`
        : `the rule lets Nova merge ${row.source} into ${row.target}, but no owner decision allows that; merge ${pullUrl(row)} on GitHub`;
    items.push({
      kind: 'merge.owner',
      subject: `${row.repo}#${String(row.number)}`,
      repo: row.repo,
      path: row.path,
      account: row.account,
      access: row.access,
      cause: bounded(cause),
      ...(row.task === null ? {} : { task: row.task }),
      state: 'awaiting your merge',
      pr: pullUrl(row),
    });
  }
}

/**
 * The pull requests that belong to no task and wait on the owner: one whose last run left a gate
 * only they can pass, and one whose profile asks them to read it before it lands.
 *
 * They are not tasks, so no task state carries them; without this they would wait with nothing
 * saying so. The item names the pull request, what it waits for and the command or page that
 * answers it.
 */
function collectPullRequests(db: DatabaseSync, items: NeededDecision[], limit: number | null): void {
  const rows = db
    .prepare(
      `SELECT p.id AS id, p.repo_id AS repo_id, p.number AS number, p.source AS source, p.target AS target,
              p.state AS state, r.gh_owner AS gh_owner, r.gh_name AS gh_name,
              r.local_path AS local_path, r.account AS account, r.access AS access
         FROM managed_prs p
         JOIN repos r ON r.id = p.repo_id
        WHERE p.task_id IS NULL AND p.number IS NOT NULL AND p.state IN ('needs_approval', 'review')
        ORDER BY p.created_at, p.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const raw of rows) {
    if (full(items, limit)) return;
    const id = textOf(raw['id']);
    const number = Number(raw['number']);
    const repo = `${textOf(raw['gh_owner'])}/${textOf(raw['gh_name'])}`;
    const source = textOf(raw['source']);
    const target = textOf(raw['target']);
    const state = textOf(raw['state']);
    const url = `https://github.com/${repo}/pull/${String(number)}`;
    const failing = failingGates(db, id);
    const cause =
      state === 'review'
        ? `the profile asks you to read ${source} into ${target} before it lands; read ${url} and merge it there when it is right`
        : `the last run left ${failing.length === 0 ? 'a gate only you can pass' : failing.join(', ')} to you; ` +
          `grant a waiver with "nova waiver grant --pr ${String(number)} --gate <gate> --rationale <why> --risk <what>", ` +
          `or approve the config version; ${url}`;
    items.push({
      kind: state === 'review' ? 'pr.review' : 'pr.needs_approval',
      subject: `${repo}#${String(number)}`,
      repo,
      path: textOf(raw['local_path']),
      account: textOf(raw['account']),
      access: textOf(raw['access']),
      cause: bounded(cause),
      state: state === 'review' ? 'review' : 'needs approval',
      pr: url,
    });
  }
}

/** The gates the newest finished run of one pull request failed, as the item names them. */
function failingGates(db: DatabaseSync, prId: string): string[] {
  const run = db
    .prepare("SELECT id FROM runs WHERE pr_id = ? AND state = 'done' ORDER BY rowid DESC LIMIT 1")
    .get(prId) as Record<string, unknown> | undefined;
  if (run === undefined) return [];
  const rows = db
    .prepare("SELECT DISTINCT gate FROM evidence WHERE run_id = ? AND result != 'PASS' ORDER BY gate")
    .all(String(run['id'])) as Array<Record<string, unknown>>;
  return rows.map((row) => textOf(row['gate']));
}

/** The tasks only an owner can move: a blocked one, and one waiting for a decision. */
function collectTasks(db: DatabaseSync, items: NeededDecision[], limit: number | null): void {
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.key AS key, t.state AS state, t.failures AS failures,
              r.gh_owner AS gh_owner, r.gh_name AS gh_name,
              r.local_path AS local_path,
              (SELECT e.data_json FROM events e
                WHERE e.subject = t.key AND e.type = 'task.transition'
                ORDER BY e.seq DESC LIMIT 1) AS last_event
         FROM tasks t JOIN repos r ON r.id = t.repo_id
        WHERE t.state IN ('BLOCKED', 'NEEDS_APPROVAL', 'REVIEW')
        ORDER BY t.created_at, t.id`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const row of rows) {
    if (full(items, limit)) return;
    const state = textOf(row['state']);
    const key = textOf(row['key']);
    const failures = Number(row['failures']);
    const reason = reasonOf(row['last_event']);
    const failed = `${String(failures)} failed verification${failures === 1 ? '' : 's'}`;
    // Which gates sent it back, out of the same stored evidence `nova_status` reports: a count on
    // its own does not tell the owner what to look at (FR-205.1).
    const gates = (lastFailureOf(db, textOf(row['id']))?.gates ?? []).map((gate) => gate.summary).join('; ');
    const whyGates = gates === '' ? '' : `the last run failed ${gates}; `;
    const next =
      state === 'BLOCKED'
        ? `unblock it with "nova task unblock ${key}" once you have looked, or cancel it with "nova task cancel ${key}"`
        : state === 'REVIEW'
          ? `accept it with "nova task review ${key} --accept", or ask for another change with "nova task review ${key} --request-changes --note <text>"`
          : `a gate only you can pass is failing; grant a waiver with "nova waiver grant --task ${key} --gate <gate> --rationale <why> --risk <what>" or approve the config version`;
    const pr = prOf(db, key);
    items.push({
      kind: `task.${state.toLowerCase()}`,
      subject: key,
      repo: `${textOf(row['gh_owner'])}/${textOf(row['gh_name'])}`,
      path: textOf(row['local_path']),
      account: '',
      access: state,
      cause:
        state === 'REVIEW'
          ? bounded(`${reason === null ? '' : `${reason}; `}${next}`)
          : bounded(`${reason === null ? '' : `${reason}; `}${failed}; ${whyGates}${next}`),
      task: key,
      state,
      ...(pr === null ? {} : { pr }),
    });
  }
}

/**
 * The spec files whose working copy is not what the repo approved (FR-103.2).
 *
 * A repo whose config cannot be read has nothing to compare: `specDraftChanges` refuses it the
 * same way the project page's rules refuse it, so the refusal is taken per repo and the rest of
 * the list still answers. The item's subject is the repo id, which is what starting a spec
 * approval needs; the file's path travels in the cause and its own field, never in `path`, which
 * names the local clone.
 */
function collectSpecDrafts(db: DatabaseSync, env: DecisionEnv, items: NeededDecision[], limit: number | null): void {
  const repos = db
    .prepare('SELECT id, local_path FROM repos ORDER BY created_at, id')
    .all() as Array<Record<string, unknown>>;

  for (const row of repos) {
    if (full(items, limit)) return;
    let drafts: readonly DraftChange[];
    try {
      drafts = specDraftChanges(db, env, textOf(row['id']));
    } catch {
      // No approved config, or a clone that cannot be read: the project page says why.
      continue;
    }
    for (const draft of drafts) {
      if (full(items, limit)) return;
      const approved = draft.approved_digest === null ? 'none' : draft.approved_digest.slice(0, 8);
      const working = draft.working_digest === null ? 'unreadable' : draft.working_digest.slice(0, 8);
      items.push({
        kind: 'draft changes',
        subject: draft.repo_id,
        repo: draft.repo,
        path: textOf(row['local_path']),
        account: '',
        access: 'ok',
        cause: bounded(
          `${draft.path} differs from its approved version (approved ${approved}, working ${working}); approve the working copy from the project page, or run "nova spec approve ${draft.path}"`,
        ),
        spec_path: draft.path,
      });
    }
  }
}

/**
 * The outside changes nobody has acknowledged, with what they touched.
 *
 * A row stays here until the owner acknowledges it (O9); acknowledging it takes it out of this
 * list and out of no other: the requirements it touched keep reading "not re-verified" until a
 * verified landing covers them (FR-802.2).
 */
function collectOutside(db: DatabaseSync, items: NeededDecision[], limit: number | null): void {
  for (const entry of listOutsideWork(db, { open: true })) {
    if (full(items, limit)) return;
    const repo = db
      .prepare('SELECT gh_owner, gh_name, local_path FROM repos WHERE id = ?')
      .get(entry.repo_id) as Record<string, unknown> | undefined;
    const authors = [...new Set(entry.commits.map((commit) => commit.author))].join(', ');
    const notReverified = notReverifiedRequirements(db, entry.repo_id);
    const touched = entry.touched.length === 0 ? 'no requirement was touched' : `${entry.touched.join(', ')} touched`;
    const pending =
      notReverified.length === 0 ? '' : `; ${notReverified.join(', ')} still not re-verified`;
    // A head pushed onto its target is not a branch that moved: it is the change itself landing
    // without a merge, which is what the owner has to decide about (FR-608.2). A status is not a
    // branch that moved either: it is a line somebody else claims Nova said (FR-609.3).
    const what =
      entry.kind === 'direct_push'
        ? `${entry.branch} landed by direct push`
        : entry.kind === 'foreign_status'
          ? `${entry.branch} carries a nova/verify status Nova did not post`
          : `${entry.branch} moved outside Nova`;
    // What a foreign status reports is the line itself: its state and the text somebody put on the
    // pull request, under the login that posted it.
    const detail =
      entry.kind === 'foreign_status'
        ? `${entry.commits[0]?.subject ?? 'a status'} by ${authors === '' ? 'an unknown author' : authors}`
        : `${String(entry.commits.length)} commit${entry.commits.length === 1 ? '' : 's'} by ${authors === '' ? 'an unknown author' : authors}`;
    items.push({
      kind: `outside.${entry.kind}`,
      subject: entry.id,
      repo: repo === undefined ? entry.repo_id : `${String(repo['gh_owner'])}/${String(repo['gh_name'])}`,
      path: repo === undefined ? '' : String(repo['local_path']),
      account: '',
      access: 'ok',
      cause: bounded(
        `${what}: ${detail}; ${touched}${pending}; acknowledge it with "nova outside ack ${entry.id}"`,
      ),
    });
  }
}

/** The pull request of one task, as the owner opens it, or null while it has none. */
function prOf(db: DatabaseSync, key: string): string | null {
  return prUrlOf(db, loadTask(db, key));
}

/** The reason the last transition recorded, or null when it recorded none. */
function reasonOf(dataJson: unknown): string | null {
  if (typeof dataJson !== 'string' || dataJson === '') return null;
  try {
    const parsed: unknown = JSON.parse(dataJson);
    if (parsed === null || typeof parsed !== 'object') return null;
    const reason = (parsed as Record<string, unknown>)['reason'];
    return typeof reason === 'string' && reason.trim() !== '' ? reason : null;
  } catch {
    return null;
  }
}

/** The repositories whose GitHub half is paused: nothing runs on them until it is fixed. */
function collectRepos(db: DatabaseSync, items: NeededDecision[], limit: number | null): void {
  const repos = db
    .prepare(
      `SELECT id, local_path, gh_owner, gh_name, account, access, access_cause
       FROM repos ORDER BY created_at, id`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const row of repos) {
    if (full(items, limit)) return;
    const access = textOf(row['access']);
    // One rule for the pause, shared with whatever pushes, posts statuses or merges.
    if (!githubPaused({ access: access as RepoRow['access'] })) continue;
    const cause = textOf(row['access_cause']);
    items.push({
      kind: 'repo.access',
      subject: textOf(row['id']),
      repo: `${textOf(row['gh_owner'])}/${textOf(row['gh_name'])}`,
      path: textOf(row['local_path']),
      account: textOf(row['account']),
      access,
      cause: cause === '' ? access : cause,
    });
  }
}

function bounded(text: string): string {
  return text.length > MAX_CAUSE ? `${text.slice(0, MAX_CAUSE - 3)}...` : text;
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}
