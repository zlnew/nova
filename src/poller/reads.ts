/**
 * Reading every open managed pull request, conditionally, once a cycle.
 *
 * A pull request whose answer has not changed since the last cycle answers 304, which costs no
 * rate budget: that is what keeps a repository with twenty open pull requests inside the hourly
 * allowance while still looking at all of them (NFR-09.1, NFR-09.3). The answer itself is
 * interpreted by the work that owns it — the statuses by the foreign-status check, the pull by the
 * stale and landing checks — so this records the etags and reports what happened, and decides
 * nothing about a task.
 *
 * A repository whose GitHub access is paused is not called at all, and one whose call cannot
 * finish inside the cycle's deadline is reported rather than waited on: a cycle that sat out an
 * hour-long pause would hold every other repository's read behind it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { githubPaused } from '../github/access.ts';
import { createGitHubApi, type PullPayload } from '../publish/client.ts';
import { systemClock } from '../publish/limiter.ts';
import { RETRY_DEADLINE_MS, type PublishDeps } from '../publish/publish.ts';
import { reposOf, type PollRepo } from './repos.ts';

/** What one conditional read of a pull request came to. */
export type ReadOutcome = 'read' | 'not-modified' | 'paused' | 'failed';

/**
 * What a pass's reads could not answer for: the pull requests whose state is in doubt.
 *
 * A merge or a close is only ever known from a read, so a pass in which the read of a pull request
 * did not answer leaves it unknown, and whoever would verify it again, push for it or open a pull
 * request for its branch asks here first. Nothing about a pull request is in doubt before a read
 * of it has failed: a pass that has not looked yet changes no answer, and the doubt a failed read
 * raises stands until a read — or a call that asked GitHub directly — answers again (FR-608.1).
 */
export interface PullAnswers {
  /** Replaces the doubt with what one pass's reads came to: the pull requests they could not answer for. */
  settle(unanswered: readonly string[]): void;
  /** Records that GitHub answered about one pull request, which settles the doubt about it. */
  answer(prId: string): void;
  /** True when a read of the pull request did not answer and nothing has answered since. */
  unread(prId: string): boolean;
}

/** One record of what the newest pass's reads could not answer for, one per service. */
export function pullAnswers(): PullAnswers {
  let unanswered: ReadonlySet<string> = new Set<string>();
  return {
    settle: (unread: readonly string[]) => {
      unanswered = new Set<string>(unread);
    },
    answer: (prId: string) => {
      if (!unanswered.has(prId)) return;
      const next = new Set(unanswered);
      next.delete(prId);
      unanswered = next;
    },
    unread: (prId: string) => unanswered.has(prId),
  };
}

/**
 * What a read of one pull request hands its answer to.
 *
 * The answer of a 200 is the only place a merge or a close is ever reported: a cycle that stored
 * the etag of that answer without acting on it would read 304 from then on and never see the
 * merge again, in this cycle or after a restart. So the body is offered here first, and `retry`
 * says it could not be acted on: nothing is stored then, and the next read asks again (FR-608.1).
 */
export interface PullObserver {
  observe(pullId: string, body: PullPayload): Promise<'consumed' | 'retry'>;
}

/** One open pull request the cycle read, and what its two reads came to. */
export interface PullRead {
  readonly number: number;
  readonly pull: ReadOutcome;
  readonly statuses: ReadOutcome;
  readonly cause?: string;
}

/** What a read of every open pull request came to. */
export interface ReadsReport {
  readonly repos: number;
  readonly reads: PullRead[];
  /** The pull requests this pass's reads could not answer for, by row id. */
  readonly unread: readonly string[];
  readonly problems: Array<{ readonly repo: string; readonly cause: string }>;
}

/**
 * One API client for one repository, or the reason its GitHub actions are paused.
 *
 * The client is given a deadline, so a pause GitHub asks for is never sat out inside a cycle: a
 * read that would wait past it gives up, the rest of the repositories are still read, and the
 * next cycle tries again. A cycle that waited an hour on one repository would hold every other
 * read behind it.
 */
function apiOf(deps: PublishDeps, repo: PollRepo): ReturnType<typeof createGitHubApi> | { readonly paused: string } {
  if (githubPaused({ access: repo.access })) {
    return { paused: repo.access_cause ?? `the repo's GitHub access is ${repo.access}` };
  }
  const clock = deps.clock ?? systemClock;
  return createGitHubApi({
    env: deps.env,
    accounts: deps.accounts,
    account: repo.account,
    repo: { owner: repo.gh_owner, name: repo.gh_name },
    limiter: deps.limiter,
    clock,
    deadlineAt: clock.now() + (deps.deadlineMs ?? RETRY_DEADLINE_MS),
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
}

/** One open managed pull request, with the etags its last read left on the row. */
interface PullRow {
  readonly id: string;
  readonly repo_id: string;
  readonly number: number;
  readonly head_sha: string | null;
  readonly pr_etag: string | null;
  readonly status_etag: string | null;
}

/** Every open managed pull request, oldest first. */
function openPulls(db: DatabaseSync): PullRow[] {
  const rows = db
    .prepare(
      `SELECT id, repo_id, number, head_sha, pr_etag, status_etag FROM managed_prs
        WHERE state NOT IN ('closed', 'merged') ORDER BY created_at, id`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    number: Number(row['number']),
    head_sha: row['head_sha'] === null || row['head_sha'] === undefined ? null : String(row['head_sha']),
    pr_etag: row['pr_etag'] === null || row['pr_etag'] === undefined ? null : String(row['pr_etag']),
    status_etag: row['status_etag'] === null || row['status_etag'] === undefined ? null : String(row['status_etag']),
  }));
}

/** Stores the etag one read answered with, so the next read of the same thing costs nothing. */
function noteEtag(db: DatabaseSync, prId: string, column: 'pr_etag' | 'status_etag', etag: string | null): void {
  if (etag === null) return;
  db.prepare(`UPDATE managed_prs SET ${column} = ? WHERE id = ?`).run(etag, prId);
}

/**
 * Reads every open managed pull request and the statuses of its head, conditionally.
 *
 * A pull request whose answer has not changed since the last cycle answers 304, which costs no
 * rate budget: that is what keeps a repository with twenty open pull requests inside the hourly
 * allowance while still looking at all of them (NFR-09.1, NFR-09.3). The answer itself is
 * interpreted by the work that owns it — the statuses by the foreign-status check, the pull by
 * the stale and landing checks — so this only records the etags and reports what happened.
 */
export async function readOpenPullRequests(given: PublishDeps, observer?: PullObserver | undefined): Promise<ReadsReport> {
  const repos = new Map(reposOf(given.db).map((repo) => [repo.id, repo]));
  const pulls = openPulls(given.db);
  const report: Omit<ReadsReport, 'unread'> = { repos: repos.size, reads: [], problems: [] };
  const unread: string[] = [];
  const clients = new Map<string, ReturnType<typeof createGitHubApi> | { readonly paused: string }>();

  for (const row of pulls) {
    if (given.signal?.aborted === true) break;
    const repo = repos.get(row.repo_id);
    if (repo === undefined) continue;
    let client = clients.get(repo.id);
    if (client === undefined) {
      client = apiOf(given, repo);
      clients.set(repo.id, client);
    }
    if ('paused' in client) {
      report.reads.push({ number: row.number, pull: 'paused', statuses: 'paused', cause: client.paused });
      continue;
    }

    const pull = await client.getPull(row.number, row.pr_etag ?? undefined);
    const pullOutcome: ReadOutcome = !pull.ok
      ? 'failed'
      : pull.notModified
        ? 'not-modified'
        : 'read';
    // The answer is consumed before its etag is stored, and an answer nothing could be done with
    // leaves no etag: what it said is read again next cycle instead of being lost to a 304.
    let consumed = true;
    let consumeCause: string | null = null;
    if (pull.ok && !pull.notModified && observer !== undefined) {
      try {
        consumed = (await observer.observe(row.id, pull.body)) === 'consumed';
      } catch (error) {
        consumed = false;
        consumeCause = error instanceof Error ? error.message : String(error);
      }
      if (!consumed) {
        report.problems.push({
          repo: repo.local_path,
          cause: consumeCause ?? `what the read of pull request ${String(row.number)} said could not be recognised yet`,
        });
      }
    }
    if (pull.ok && consumed) noteEtag(given.db, row.id, 'pr_etag', pull.etag);
    // What a step for this pull request may act on is an answer: the open state a 200 or the 304
    // that repeats it, or a merge or close the observer acted on. Anything else leaves it in doubt.
    if (!(pull.ok && consumed)) unread.push(row.id);

    if (row.head_sha === null) {
      report.reads.push({ number: row.number, pull: pullOutcome, statuses: 'failed', cause: 'the pull request has no head' });
      if (!pull.ok) report.problems.push({ repo: repo.local_path, cause: pull.cause });
      continue;
    }

    const statuses = await client.listStatuses(row.head_sha, row.status_etag ?? undefined);
    const statusOutcome: ReadOutcome = !statuses.ok
      ? 'failed'
      : statuses.notModified
        ? 'not-modified'
        : 'read';
    if (statuses.ok) noteEtag(given.db, row.id, 'status_etag', statuses.etag);

    report.reads.push({
      number: row.number,
      pull: pullOutcome,
      statuses: statusOutcome,
      ...(!pull.ok ? { cause: pull.cause } : !statuses.ok ? { cause: statuses.cause } : {}),
    });
    if (!pull.ok) report.problems.push({ repo: repo.local_path, cause: pull.cause });
    if (!statuses.ok) report.problems.push({ repo: repo.local_path, cause: statuses.cause });
  }
  return { ...report, unread };
}
