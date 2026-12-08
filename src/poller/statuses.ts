/**
 * The `nova/verify` line a head carries, and whether Nova is the one who put it there.
 *
 * A status on a managed pull request's head is what a person reads and what GitHub's protection
 * reads, so a line this service did not post is not a detail: it claims a verdict nobody made. Each
 * cycle reads the statuses of every open head, and the newest `nova/verify` in that answer is
 * compared with the store — GitHub counts the newest status per context, so the newest one is the
 * only one that decides anything.
 *
 * A line the store has a posting for is Nova's own. A line nothing recorded may be an attempt whose
 * answer was lost: GitHub took the status and the answer never reached the row, so the store holds
 * the very same line as an unanswered attempt and the read adopts it instead of claiming somebody
 * else wrote it. That match is on the state and the text before the anchor, because a retry can
 * take such an attempt over and give it an anchor of its own between the read and the comparison,
 * and it is made only for a line whose anchor names an event of this chain — which is what a line
 * typed by hand does not. Anything else is foreign: it is recorded and listed as work nobody in
 * Nova did, and the status the pull request's own state stands for is posted again (FR-609.3).
 *
 * What is posted again is never more than the record can back. A success is claimed only when the
 * store holds a success Nova posted on this exact head, the pull request still says verified, and
 * the verdict still covers the head and the target it was judged against; the line then carries the
 * text that posting carried, the number of waived gates included (FR-409.2). Everything else is
 * posted as pending, so a head a clean update moved, or one whose target moved after the run, never
 * reads as verified on the strength of a hand-posted line.
 *
 * Posting again is a write, so it happens once per foreign line and never in a loop: the id GitHub
 * gave the line is what one report is keyed on, and Nova's own posting is then the newest
 * `nova/verify` on the head, which is what keeps the next cycle — and every cycle after a restart —
 * from finding the same line foreign a second time.
 *
 * Nothing here judges a pull request or moves a task: a foreign status says nothing about the run
 * behind it, and what a merge may act on is the store's record of the verdict, not GitHub's line.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { StatusPayload } from '../publish/client.ts';
import { anchorOf, textBeforeAnchor } from '../publish/description.ts';
import { remoteBranchTip } from '../publish/push.ts';
import { postedStatusOn, postVerifyStatus } from '../publish/status.ts';
import type { PublishDeps } from '../publish/publish.ts';
import { currencyOf, latestDoneRun } from '../runner/current.ts';
import { bareClonePath } from '../runner/paths.ts';
import { VERIFY_CONTEXT } from './names.ts';
import { foreignStatusReported, recordOutsideWork, type OutsideCommit, type OutsideEntry } from './outside.ts';
import type { StatusesOutcome, StatusesRead, StatusObserver } from './reads.ts';

/** What comparing the newest `nova/verify` on a head with the store came to. */
export type StatusReading =
  /** The head carries no `nova/verify` at all. */
  | { readonly kind: 'none' }
  /** The newest one is a line the store recorded as posted. */
  | { readonly kind: 'own' }
  /** The newest one is an attempt of Nova's whose answer never reached its row, now recorded. */
  | { readonly kind: 'adopted'; readonly githubId: string }
  /** The newest one is a line this service never posted. */
  | { readonly kind: 'foreign'; readonly status: StatusPayload };

/** One managed pull request, as the status check reads it. */
interface PullRow {
  readonly id: string;
  readonly repo_id: string;
  readonly source: string;
  readonly target: string;
  readonly state: string;
  readonly task_id: string | null;
}

/** The managed pull request one read was about, or undefined when its row is gone. */
function pullOf(db: DatabaseSync, pullId: string): PullRow | undefined {
  const row = db
    .prepare('SELECT id, repo_id, source, target, state, task_id FROM managed_prs WHERE id = ?')
    .get(pullId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return {
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    source: String(row['source']),
    target: String(row['target']),
    state: String(row['state']),
    task_id: row['task_id'] === null || row['task_id'] === undefined ? null : String(row['task_id']),
  };
}

/** The GitHub ids this repository recorded on one head: the lines Nova posted there. */
function postedIds(db: DatabaseSync, repoId: string, sha: string): Set<string> {
  const rows = db
    .prepare('SELECT github_id FROM statuses WHERE repo_id = ? AND sha = ? AND github_id IS NOT NULL')
    .all(repoId, sha) as Array<Record<string, unknown>>;
  const ids = new Set<string>();
  for (const row of rows) {
    const id = String(row['github_id'] ?? '');
    if (id !== '') ids.add(id);
  }
  return ids;
}

/**
 * The attempt of Nova's that this line belongs to, when the store holds one unanswered.
 *
 * The match is on the state and the text before the anchor and not on the whole line: a retry that
 * takes an attempt over rewrites its description with a fresh anchor, so the row can name an older
 * point of the chain than the line GitHub carries. What the store tried to say is the text, and
 * that is what a lost answer left unanswered.
 */
function unanswered(db: DatabaseSync, repoId: string, sha: string, status: StatusPayload): string | undefined {
  const wanted = textBeforeAnchor(status.description);
  const rows = db
    .prepare(
      `SELECT id, description FROM statuses
        WHERE repo_id = ? AND sha = ? AND (github_id IS NULL OR github_id = '') AND state = ?
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all(repoId, sha, status.state) as Array<Record<string, unknown>>;
  for (const row of rows) {
    if (textBeforeAnchor(String(row['description'])) !== wanted) continue;
    return String(row['id']);
  }
  return undefined;
}

/**
 * Whether this line is one Nova could have written: its anchor names a real event of the chain.
 *
 * Every description this service writes ends with the seq and the first twelve hex of the chain
 * hash it stood at, so a line whose anchor names no such event was not written here. That is what
 * keeps a line somebody typed from being taken for an attempt whose answer was lost, even when it
 * repeats the words Nova would have used.
 */
function saysWhatNovaSays(db: DatabaseSync, status: StatusPayload): boolean {
  const anchor = anchorOf(status.description);
  if (anchor === null) return false;
  const row = db.prepare('SELECT hash FROM events WHERE seq = ?').get(anchor.seq) as
    | Record<string, unknown>
    | undefined;
  return row !== undefined && String(row['hash']).slice(0, 12) === anchor.hash;
}

/**
 * Whether the newest `nova/verify` on one head is Nova's, and what to do about it when it is not.
 *
 * An adopted line is written into the attempt it belongs to, so from then on the same status is
 * recognised by its id: the store learns what GitHub really holds, which is also what makes a
 * verdict whose answer was lost count as posted for the merge queue. A line already reported as
 * somebody else's never becomes Nova's own: no posting of Nova's carries the id GitHub gave it.
 */
export function statusReading(
  db: DatabaseSync,
  repoId: string,
  sha: string,
  statuses: readonly StatusPayload[],
): StatusReading {
  const newest = statuses.find((status) => status.context === VERIFY_CONTEXT);
  if (newest === undefined) return { kind: 'none' };
  if (postedIds(db, repoId, sha).has(String(newest.id))) return { kind: 'own' };
  if (foreignStatusReported(db, repoId, String(newest.id))) return { kind: 'foreign', status: newest };

  const attempt = saysWhatNovaSays(db, newest) ? unanswered(db, repoId, sha, newest) : undefined;
  if (attempt === undefined) return { kind: 'foreign', status: newest };
  db.prepare("UPDATE statuses SET github_id = ?, outcome = 'posted' WHERE id = ?").run(String(newest.id), attempt);
  return { kind: 'adopted', githubId: String(newest.id) };
}

/** The trust level stored for one target, as the status line names it. */
function trustOf(db: DatabaseSync, repoId: string, branch: string): 'L0' | 'L1' {
  const row = db.prepare('SELECT trust FROM targets WHERE repo_id = ? AND branch = ?').get(repoId, branch) as
    | Record<string, unknown>
    | undefined;
  return row !== undefined && String(row['trust']) === 'L1' ? 'L1' : 'L0';
}

/** The requirement ids the task of one pull request cites, as its row stored them. */
function citedOf(db: DatabaseSync, pull: PullRow): readonly string[] {
  if (pull.task_id === null) return [];
  const row = db.prepare('SELECT req_ids_json FROM tasks WHERE id = ?').get(pull.task_id) as
    | Record<string, unknown>
    | undefined;
  const raw = row?.['req_ids_json'];
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    // A row that cannot be read cites nothing new; the verdict it belongs to is claimed on what is
    // on the pull request, not on this.
    return [];
  }
}

/**
 * Whether the verdict this pull request holds still covers the head and the target it was judged
 * against, as the stale check and the merge queue read it.
 *
 * A target tip nothing could read is not a verdict that holds: the line is posted pending rather
 * than claimed, and the cycle that reads the target again is what lets a success be claimed later.
 */
export async function verdictStillHolds(deps: PublishDeps, pull: PullRow, sha: string): Promise<boolean> {
  const run = latestDoneRun(deps.db, pull.id);
  if (run === undefined) return false;
  const repo = deps.db.prepare('SELECT local_path FROM repos WHERE id = ?').get(pull.repo_id) as
    | Record<string, unknown>
    | undefined;
  if (repo === undefined) return false;
  const read = await remoteBranchTip({
    clone: bareClonePath(deps.layout.clones, pull.repo_id),
    localPath: String(repo['local_path']),
    branch: pull.target,
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  if (!read.ok || read.tip === null) return false;
  return currencyOf(deps.db, {
    pr: { id: pull.id, repo_id: pull.repo_id, head_sha: sha },
    run,
    cited: citedOf(deps.db, pull),
    target_tip: read.tip,
  }).current;
}

/** The line one repost carries: the state, and the text a recorded line already named. */
interface RepostLine {
  readonly state: string;
  readonly start?: string;
}

/** The text of one of Nova's lines, without the trust level it was posted with. */
function startOf(description: string): string {
  return textBeforeAnchor(description).replace(/^L[01] /, '');
}

/**
 * The line a repost carries, which is never more than Nova's own record can back.
 *
 * A success is claimed only for a head the store already holds a success on, a pull request that
 * still says verified, and a verdict that still covers its head and target. Any other pull request
 * carries the state its row holds; a verified one whose claim does not hold is posted pending as
 * re-verifying, which is what the stale check does with it next.
 */
async function repostLine(deps: PublishDeps, pull: PullRow, sha: string): Promise<RepostLine> {
  if (pull.state !== 'verified') return { state: pull.state };
  const recorded = postedStatusOn(deps.db, pull.repo_id, sha);
  if (recorded !== undefined && recorded.state === 'success' && (await verdictStillHolds(deps, pull, sha))) {
    return { state: 'verified', start: startOf(recorded.description) };
  }
  return { state: 'stale' };
}

/** The line somebody else posted, as the outside row carries it. */
function lineOf(status: StatusPayload): OutsideCommit {
  return {
    // A status is not a commit: the row's ends name the head it sits on, and this entry is only
    // what a reader needs to see who claimed what.
    sha: '',
    author: status.creator ?? '',
    email: '',
    subject: `${status.state} ${textBeforeAnchor(status.description)}`.trim(),
  };
}

/**
 * Records one foreign status and posts the line Nova's own record stands for again.
 *
 * The row is written before the post, so a status that could not be posted this cycle is still
 * reported, and it is keyed on the GitHub id of the line so a second hand-posted status on the same
 * head is a second row rather than the same one. The line is posted by force: the store may well
 * hold the same text as its last posting, and the point of posting it is that GitHub carries it
 * under somebody else's id.
 */
async function overwrite(
  deps: PublishDeps,
  read: StatusesRead,
  found: OutsideEntry[],
  reading: Extract<StatusReading, { kind: 'foreign' }>,
): Promise<StatusesOutcome> {
  const now = deps.now?.() ?? new Date();
  const pull = pullOf(deps.db, read.pullId);
  if (pull === undefined) return { outcome: 'consumed' };

  const foreign = reading.status;
  if (!foreignStatusReported(deps.db, pull.repo_id, String(foreign.id))) {
    found.push(
      recordOutsideWork(
        deps.db,
        {
          repo_id: pull.repo_id,
          branch: pull.source,
          // A status is not a commit: the row names the head it was posted to at both ends, and the
          // branch a reader looks at is the one whose tip carries it.
          from_sha: read.sha,
          to_sha: read.sha,
          commits: [lineOf(foreign)],
          files: [],
          touched: [],
          kind: 'foreign_status',
          status_id: String(foreign.id),
        },
        now,
      ),
    );
  }

  const line = await repostLine(deps, pull, read.sha);
  const result = await postVerifyStatus({
    db: deps.db,
    api: read.api,
    repoId: pull.repo_id,
    sha: read.sha,
    state: line.state,
    trust: trustOf(deps.db, pull.repo_id, pull.target),
    force: true,
    ...(line.start === undefined ? {} : { start: line.start }),
    now,
  });
  if (result.kind !== 'failed') return { outcome: 'consumed' };
  return {
    outcome: 'retry',
    cause: `the status somebody else posted as "${foreign.description}" could not be answered: ${result.cause}`,
  };
}

/** The statuses a cycle reads hand their answer here, and a foreign one is reported in `found`. */
export function statusObserver(deps: PublishDeps, found: OutsideEntry[]): StatusObserver {
  return {
    observe: async (read: StatusesRead): Promise<StatusesOutcome> => {
      const reading = statusReading(deps.db, read.repoId, read.sha, read.statuses);
      if (reading.kind !== 'foreign') return { outcome: 'consumed' };
      return overwrite(deps, read, found, reading);
    },
  };
}
