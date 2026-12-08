/**
 * Pull requests that belong to no task: asked for, adopted, and kept in step.
 *
 * A managed pull request is either a task's, or one the owner asked Nova to open or adopt
 * (FR-602.2). The two use one row of `managed_prs` with `task_id` NULL and the same lifecycle
 * words — `queued`, `verifying`, `failed`, `needs_approval`, `review`, `verified`, `merged`,
 * `closed` — without leases, retries or BLOCKED (C§10). Nothing here creates a branch: opening a
 * pull request between two branches that already exist, and adopting one that is already open, are
 * the only two things this module can do, and neither writes to the branch it is given.
 *
 * The row is written before GitHub is asked anything, so a request that dies between the two is
 * finished by the next cycle rather than lost: a row with no number is a pull request to open and
 * find, and a row with no head is one whose head is read again.
 *
 * The head is the branch's own: the poll cycle records a new one as it reads the pull request,
 * and the stale check re-runs what no longer describes it, from any open state, because there is
 * no submission to wait for (A§7).
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import type { Config } from '../config/model.ts';
import { matchRule, type RuleSelection } from '../config/rules.ts';
import { appendEvent } from '../core/events.ts';
import { internalError, notFoundError, refusedError } from '../core/errors.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { githubPaused } from '../github/access.ts';
import { firstLine, runCommand } from '../process/command.ts';
import { createGitHubApi, type GitHubApi, type PullPayload } from '../publish/client.ts';
import { composePrBody } from '../publish/body.ts';
import { systemClock } from '../publish/limiter.ts';
import { trustOf, type PublishDeps } from '../publish/publish.ts';
import { titled } from '../publish/title.ts';
import { enqueueRun, findManagedPr, type ManagedPrRow } from '../runner/queue.ts';
import type { RepoRow } from '../registry/types.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import type { PullObserver } from '../poller/reads.ts';

/** Every state one of these pull requests can hold, in the words C§10 uses. */
export const NON_TASK_STATES: readonly string[] = [
  'queued',
  'verifying',
  'failed',
  'needs_approval',
  'review',
  'verified',
  'merged',
  'closed',
];

/** The states a pull request that is still in play may hold. */
export const NON_TASK_OPEN_STATES: readonly string[] = ['queued', 'verifying', 'failed', 'needs_approval', 'review', 'verified'];

/** The repo columns every step here reads. */
export interface NonTaskRepo {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/** One registered repository, as these steps need it. */
export function nonTaskRepoOf(db: DatabaseSync, repoId: string): NonTaskRepo | undefined {
  const row = db
    .prepare('SELECT id, local_path, gh_owner, gh_name, account, access, access_cause FROM repos WHERE id = ?')
    .get(repoId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return {
    id: text(row['id']),
    local_path: text(row['local_path']),
    gh_owner: text(row['gh_owner']),
    gh_name: text(row['gh_name']),
    account: text(row['account']),
    access: text(row['access']) as RepoRow['access'],
    access_cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
  };
}

/** The repository as the owner writes it, `owner/name`. */
export function repoNameOf(repo: NonTaskRepo): string {
  return `${repo.gh_owner}/${repo.gh_name}`;
}

/** A refusal when the repository's GitHub actions are paused, and nothing else. */
export function pausedCause(repo: NonTaskRepo): string | null {
  if (!githubPaused({ access: repo.access })) return null;
  return repo.access_cause ?? `the repo's GitHub access is ${repo.access}`;
}

/** The api one step uses, or the reason the repository's GitHub actions are paused. */
export function apiFor(deps: PublishDeps, repo: NonTaskRepo): { readonly api: GitHubApi } | { readonly paused: string } {
  const paused = pausedCause(repo);
  if (paused !== null) return { paused };
  const clock = deps.clock ?? systemClock;
  return {
    api: createGitHubApi({
      env: deps.env,
      accounts: deps.accounts,
      account: repo.account,
      repo: { owner: repo.gh_owner, name: repo.gh_name },
      limiter: deps.limiter,
      clock,
      ...(deps.deadlineMs === undefined ? {} : { deadlineAt: clock.now() + deps.deadlineMs }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    }),
  };
}

/** The approved config that binds for a repo, or a refusal naming what to approve first. */
export function approvedFor(deps: PublishDeps, repoId: string): { readonly digest: string; readonly config: Config } {
  const env: DecisionEnv = deps.blobs === undefined ? {} : { blobs: deps.blobs };
  const approved = approvedConfig(deps.db, env, repoId);
  if (approved === undefined) {
    throw refusedError(
      'No config version is approved for this repo, so no rule says what a pull request gets.',
      'Approve the working copy with "nova config approve".',
    );
  }
  return { digest: approved.version.digest, config: approved.config };
}

/** The rule that governs a pair of branches now. */
export function ruleFor(config: Config, source: string, target: string): RuleSelection {
  return matchRule(config, source, target);
}

/** One live row that already holds a pull request number, whatever it belongs to. */
export function liveRowForNumber(db: DatabaseSync, repoId: string, number: number, exceptId?: string): ManagedPrRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM managed_prs p
        WHERE p.repo_id = ? AND p.number = ? AND p.state NOT IN ('closed', 'merged')
          AND (? IS NULL OR p.id != ?)
          AND (p.task_id IS NULL
               OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = p.task_id AND t.state NOT IN ('COMPLETED', 'CANCELLED')))
        ORDER BY p.created_at, p.rowid LIMIT 1`,
    )
    .get(repoId, number, exceptId ?? null, exceptId ?? null) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : findManagedPr(db, text(row['id']));
}

/** One live row that already covers a pair of branches. */
export function liveRowForBranches(db: DatabaseSync, repoId: string, source: string, target: string): ManagedPrRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM managed_prs p
        WHERE p.repo_id = ? AND p.source = ? AND p.target = ? AND p.state NOT IN ('closed', 'merged')
          AND (p.task_id IS NULL
               OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = p.task_id AND t.state NOT IN ('COMPLETED', 'CANCELLED')))
        ORDER BY p.created_at, p.rowid LIMIT 1`,
    )
    .get(repoId, source, target) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : findManagedPr(db, text(row['id']));
}

/** What the command line and the test read about one managed pull request. */
export interface PrSummary {
  readonly id: string;
  readonly number: number | null;
  readonly source: string;
  readonly target: string;
  readonly repo: string;
  readonly rule_index: number;
  readonly merger: string;
  readonly profile: string;
  readonly method: string | null;
  readonly adopted: boolean;
  readonly state: string;
  readonly head: string | null;
  readonly decision_id: string | null;
  readonly url: string | null;
}

/** One stored row, as the summary names it. */
export function summaryOf(db: DatabaseSync, pr: ManagedPrRow): PrSummary {
  const repo = nonTaskRepoOf(db, pr.repo_id);
  const name = repo === undefined ? pr.repo_id : repoNameOf(repo);
  return {
    id: pr.id,
    number: pr.number,
    source: pr.source,
    target: pr.target,
    repo: name,
    rule_index: pr.rule_index,
    merger: pr.merger,
    profile: pr.profile,
    method: pr.method === '' ? null : pr.method,
    adopted: pr.adopted,
    state: pr.state,
    head: pr.head_sha,
    decision_id: pr.decision_id,
    url: pr.number === null ? null : `https://github.com/${name}/pull/${String(pr.number)}`,
  };
}

/** Everything one managed row is written from. */
export interface NewManagedRow {
  readonly repo_id: string;
  /** The number GitHub already gives the pull request, or null when Nova opens it. */
  readonly number: number | null;
  readonly source: string;
  readonly target: string;
  readonly rule: RuleSelection;
  readonly adopted: boolean;
  /** The decision that asked for it, or null when the rule names the owner and nobody had to. */
  readonly decision_id: string | null;
  /** The head GitHub reported, when the row is written from a read of the pull request. */
  readonly head: string | null;
  /** Who wrote the row: the owner's decision, or a service operation the owner asked for. */
  readonly actor: 'owner' | 'service';
  readonly route: string;
  readonly now: Date;
}

/** Writes one managed row for a pull request that belongs to no task. */
export function insertManagedRow(db: DatabaseSync, input: NewManagedRow): ManagedPrRow {
  const id = ulid(input.now.getTime());
  db.prepare(
    `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                              state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'queued', ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
  ).run(
    id,
    input.repo_id,
    input.number,
    input.source,
    input.target,
    input.rule.rule_index,
    input.rule.merger,
    input.rule.profile,
    input.rule.method ?? '',
    input.head,
    input.head,
    input.adopted ? 1 : 0,
    input.decision_id,
    input.now.toISOString(),
  );
  const pr = findManagedPr(db, id) as ManagedPrRow;
  appendEvent(db, {
    actor: input.actor,
    route: input.route,
    type: 'pr.managed',
    subject: pr.number === null ? openSubject(pr.source, pr.target) : adoptSubject(pr.number),
    data: {
      pr: id,
      repo: pr.repo_id,
      source: pr.source,
      target: pr.target,
      number: pr.number,
      adopted: pr.adopted,
      merger: input.rule.merger,
      profile: input.rule.profile,
      method: input.rule.method,
      decision_id: input.decision_id,
    },
    at: input.now.toISOString(),
    now: input.now,
  });
  return pr;
}

/** The body a pull request Nova opens for branches is born with. */
export function initialBody(db: DatabaseSync, pr: ManagedPrRow, rule: RuleSelection): string {
  return composePrBody(
    {
      source: pr.source,
      target: pr.target,
      rule: {
        index: rule.rule_index,
        source: [...rule.source],
        target: [...rule.target],
        merger: rule.merger,
        profile: rule.profile,
        method: rule.method,
      },
      profile: rule.profile,
      trust: trustOf(db, pr.repo_id, pr.target),
    },
    null,
  );
}

/** The title a pull request Nova opens gets: the caller's, or the branches it joins. */
export function titleOf(source: string, target: string, wanted?: string | undefined): string {
  const text = wanted === undefined || wanted.trim() === '' ? `${source} -> ${target}` : wanted;
  return titled(text);
}

/** The heads a remote holds, each by name, and the branch its own HEAD reads from. */
export interface RemoteBranches {
  readonly heads: ReadonlyMap<string, string>;
  readonly default_branch: string | null;
}

/**
 * Every branch of the remote, read with one `ls-remote`.
 *
 * Opening a pull request is between two branches that already exist, so both are read here
 * before anything is written: a pull request for a branch that is not there is a refusal from
 * GitHub at best, and a row nothing can ever finish at worst.
 */
export async function remoteBranches(repo: NonTaskRepo, deps: { readonly env: NodeJS.ProcessEnv; readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }): Promise<RemoteBranches> {
  const result = await runCommand(
    'git',
    ['-C', repo.local_path, 'ls-remote', '--symref', 'origin', 'refs/heads/*', 'HEAD'],
    {
      env: { ...deps.env, GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: deps.timeoutMs ?? 20_000,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      maxBytes: 8 * 1024 * 1024,
    },
  );
  if (result.failure !== null) {
    throw refusedError(
      `git could not reach the remote of ${repoNameOf(repo)}: ${result.failure}.`,
      'Check that the clone can reach its origin, then try again.',
    );
  }
  if (result.code !== 0) {
    const cause = firstLine(result.stderr.split('\n')[0] ?? '');
    throw refusedError(
      `git could not list the branches of ${repoNameOf(repo)}${cause === '' ? '' : `: ${cause}`}.`,
      "Check the clone's origin and its credentials, then try again.",
    );
  }
  const heads = new Map<string, string>();
  let defaultBranch: string | null = null;
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('ref:')) {
      const ref = trimmed.split(/\s+/)[1] ?? '';
      if (ref.startsWith('refs/heads/')) defaultBranch = ref.slice('refs/heads/'.length);
      continue;
    }
    const [sha, ref] = trimmed.split(/\s+/);
    if (sha === undefined || ref === undefined) continue;
    if (!ref.startsWith('refs/heads/')) continue;
    heads.set(ref.slice('refs/heads/'.length), sha);
  }
  return { heads, default_branch: defaultBranch };
}

/** Reads one pull request, or refuses with what GitHub answered. */
export async function readPull(api: GitHubApi, number: number): Promise<PullPayload> {
  const read = await api.getPull(number);
  if (read.ok && !read.notModified) return read.body;
  if (read.ok) {
    throw internalError(
      `GitHub answered a conditional read of pull request ${String(number)} with nothing new.`,
      'Call again; the answer was asked for unconditionally.',
    );
  }
  if (read.kind === 'not-found') {
    throw notFoundError(
      `GitHub has no pull request ${String(number)} in this repo.`,
      'Check the number, and that the repo is the one the pull request belongs to.',
    );
  }
  throw refusedError(
    `Pull request ${String(number)} could not be read: ${read.cause}.`,
    'Try again when GitHub answers; nothing was written.',
  );
}

/**
 * True when the pull request comes from a branch this repository does not hold.
 *
 * A pull request opened from a fork names that fork as its head's repository. Nova judges the
 * commits of the repo's own remote, and pushes nothing anywhere, so a fork's branch is not
 * something it can verify or keep in step: adopting it would manage a branch it never saw.
 */
export function fromFork(pull: PullPayload, repo: NonTaskRepo): boolean {
  const headRepo = pull.head.repo;
  if (headRepo === undefined || headRepo === null) return false;
  return headRepo.full_name !== repoNameOf(repo);
}

/** The head of the source branch as the remote holds it now, or a refusal. */
export async function sourceTip(repo: NonTaskRepo, source: string, deps: { readonly env: NodeJS.ProcessEnv; readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }): Promise<string> {
  const read = await remoteBranches(repo, deps);
  const tip = read.heads.get(source);
  if (tip === undefined) {
    throw refusedError(
      `${repoNameOf(repo)} has no branch "${source}".`,
      'A pull request is opened between two branches that exist; push the branch first, or adopt a pull request that is already open.',
    );
  }
  return tip;
}

/** One branch's tip, or a refusal naming the branch the remote does not have. */
function requiredTip(read: RemoteBranches, repo: NonTaskRepo, branch: string): string {
  const tip = read.heads.get(branch);
  if (tip === undefined) {
    throw refusedError(
      `${repoNameOf(repo)} has no branch "${branch}".`,
      'Open a pull request between two branches that exist on the remote.',
    );
  }
  return tip;
}

/** The two branches a new pull request joins, both read before anything is written. */
export async function existingBranches(
  repo: NonTaskRepo,
  source: string,
  target: string,
  deps: { readonly env: NodeJS.ProcessEnv; readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined },
): Promise<{ readonly source: string; readonly target: string }> {
  if (source.trim() === '' || target.trim() === '') {
    throw refusedError('A pull request needs a source and a target branch.', 'Pass two branch names that exist on the remote.');
  }
  if (source === target) {
    throw refusedError(
      `"${source}" is its own target, so there is no pull request to open.`,
      'Name two different branches.',
    );
  }
  const read = await remoteBranches(repo, deps);
  const sourceTip = requiredTip(read, repo, source);
  const targetTip = requiredTip(read, repo, target);
  if (sourceTip === targetTip) {
    throw refusedError(
      `"${source}" and "${target}" hold the same commit, so there is nothing to pull.`,
      'Push the work to the source branch first.',
    );
  }
  return { source, target };
}

/** What the first call of `pr.open` or `pr.adopt` answers when the rule names Nova. */
export interface DecisionRequired {
  readonly kind: string;
  readonly subject: string;
  readonly input: Record<string, unknown>;
}

/** The subject an opening decision is about: the pair of branches. */
export function openSubject(source: string, target: string): string {
  return `${source} -> ${target}`;
}

/** The subject an adopting decision is about: the pull request. */
export function adoptSubject(number: number): string {
  return `#${String(number)}`;
}

/** True when the approved rule makes asking an owner decision (O11, FR-802 item 11). */
export function needsDecision(rule: RuleSelection): boolean {
  return rule.merger === 'nova';
}

/** One row by id, or a refusal when it is gone. */
function rowOf(db: DatabaseSync, prId: string): ManagedPrRow {
  const pr = findManagedPr(db, prId);
  if (pr === undefined) {
    throw notFoundError(
      'The pull request this step is about is not in the store any more.',
      'Nothing was written.',
    );
  }
  return pr;
}

/** Records the number GitHub gave the pull request, and its head, in one write. */
function recordPull(db: DatabaseSync, prId: string, number: number, head: string | null, now: Date): void {
  withTx(db, (tx) => {
    const updated = tx
      .prepare(
        `UPDATE managed_prs SET number = ?, head_sha = COALESCE(head_sha, ?), content_head = COALESCE(content_head, ?)
          WHERE id = ? AND (number IS NULL OR number != ?)`,
      )
      .run(number, head, head, prId, number);
    if (Number(updated.changes) !== 1) return;
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'pull.opened',
      subject: `#${String(number)}`,
      data: { pr: prId, number },
      now,
    });
  });
}

/** Records a head the row did not have yet: the branch's own, read from GitHub. */
function recordHead(db: DatabaseSync, prId: string, head: string, now: Date): void {
  const pr = findManagedPr(db, prId);
  if (pr === undefined || pr.head_sha === head) return;
  withTx(db, (tx) => {
    const updated = tx
      .prepare('UPDATE managed_prs SET head_sha = ?, content_head = ? WHERE id = ? AND head_sha IS NOT ?')
      .run(head, head, prId, head);
    if (Number(updated.changes) !== 1) return;
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'pull.head',
      subject: pr.number === null ? `${pr.source} -> ${pr.target}` : `#${String(pr.number)}`,
      data: { pr: prId, from: pr.head_sha, to: head },
      now,
    });
  });
}

/**
 * Records the branches GitHub now says the pull request joins, and drops the decision that named
 * the old ones.
 *
 * A pull request retargeted or rebased onto another source is not the one the owner decided, and
 * it is not what the run judged: the decision is cleared, so nothing merges it until the owner
 * decides again, and the stale check re-runs it against the branches it now joins. The row's head
 * moves with the read, because the source it came from is another one.
 */
function recordRefs(db: DatabaseSync, pr: ManagedPrRow, next: { readonly source: string; readonly target: string; readonly head: string }, now: Date): void {
  withTx(db, (tx) => {
    const updated = tx
      .prepare(
        `UPDATE managed_prs SET source = ?, target = ?, head_sha = ?, content_head = ?, decision_id = NULL
          WHERE id = ? AND (source != ? OR target != ?)`,
      )
      .run(next.source, next.target, next.head, next.head, pr.id, next.source, next.target);
    if (Number(updated.changes) !== 1) return;
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'pull.retargeted',
      subject: pr.number === null ? `${next.source} -> ${next.target}` : `#${String(pr.number)}`,
      data: { pr: pr.id, from: { source: pr.source, target: pr.target }, to: { source: next.source, target: next.target }, head: next.head },
      now,
    });
  });
}

/** True while the pull request has a run waiting or going. */
function hasActiveRun(db: DatabaseSync, prId: string): boolean {
  return db.prepare("SELECT 1 AS found FROM runs WHERE pr_id = ? AND state IN ('queued', 'running')").get(prId) !== undefined;
}

/** True when the pull request has ever had a run. */
function hasAnyRun(db: DatabaseSync, prId: string): boolean {
  return db.prepare('SELECT 1 AS found FROM runs WHERE pr_id = ?').get(prId) !== undefined;
}

/** What materialising one row was told about the pull request it already read. */
export interface MaterializeOptions {
  /** The title to open a new pull request with; the branches name it when absent. */
  readonly title?: string | undefined;
  /** The head GitHub reported, when the caller just read the pull request. */
  readonly head?: string | undefined;
  readonly now?: Date | undefined;
}

/**
 * Brings one managed row as far as GitHub goes: its head, its number, and its first run.
 *
 * A row with no head has its head read — the source tip for a pull request Nova opens, the
 * head GitHub reports for an adopted one — and a row with no number is opened and found, so a
 * request that died between writing the row and calling GitHub is finished rather than lost.
 * The first run is queued once, and only for a row that has none: a verified or failed verdict is
 * not judged again until what it judged has moved (FR-408.2).
 *
 * It is idempotent, so the operation that asks for the pull request and the poll cycle that
 * retries what did not happen may both run it.
 */
export async function materializeNonTask(deps: PublishDeps, prId: string, options: MaterializeOptions = {}): Promise<PrSummary> {
  const now = options.now ?? deps.now?.() ?? new Date();
  const pr = rowOf(deps.db, prId);
  if (pr.task_id !== null) {
    throw internalError(
      'A step for a pull request that belongs to no task was given a task\'s pull request.',
      'This is a defect in the service; nothing was changed.',
    );
  }
  const repo = nonTaskRepoOf(deps.db, pr.repo_id);
  if (repo === undefined) {
    throw notFoundError('The repo this pull request belongs to is gone.', 'Nothing was written.');
  }
  const approved = approvedFor(deps, repo.id);
  const rule = ruleFor(approved.config, pr.source, pr.target);

  let head = pr.head_sha;
  let number = pr.number;

  if (number === null) {
    // Opening: the head is the source branch's own, and both branches must be there.
    if (head === null) {
      head = await sourceTip(repo, pr.source, deps);
      recordHead(deps.db, pr.id, head, now);
    }
    const ready = apiFor(deps, repo);
    if ('paused' in ready) return summaryOf(deps.db, rowOf(deps.db, pr.id));
    const opened = await openPull(ready.api, {
      pr,
      rule,
      head,
      title: titleOf(pr.source, pr.target, options.title),
      body: initialBody(deps.db, pr, rule),
    });
    number = opened.number;
    recordPull(deps.db, pr.id, opened.number, head, now);
  } else if (head === null) {
    // Adopting: the head is the one GitHub holds for it.
    const ready = apiFor(deps, repo);
    if ('paused' in ready) return summaryOf(deps.db, rowOf(deps.db, pr.id));
    const pull = await readPull(ready.api, number);
    head = options.head ?? pull.head.sha;
    recordHead(deps.db, pr.id, head, now);
  }

  const fresh = rowOf(deps.db, pr.id);
  if (fresh.head_sha !== null && !hasActiveRun(deps.db, pr.id) && (!hasAnyRun(deps.db, pr.id) || fresh.state === 'queued')) {
    withTx(deps.db, (tx) => {
      enqueueRun(tx, { pr_id: pr.id, head: fresh.head_sha as string, config_digest: approved.digest, now });
      tx.prepare("UPDATE managed_prs SET state = 'queued' WHERE id = ? AND state NOT IN ('closed', 'merged')").run(pr.id);
    });
  }
  return summaryOf(deps.db, rowOf(deps.db, pr.id));
}

/** What opening one pull request came to. */
interface OpenedPull {
  readonly number: number;
  readonly created: boolean;
}

/**
 * Opens the pull request for a row, or finds the one a previous attempt opened.
 *
 * GitHub refuses a second pull request for one pair of branches (422), so the open list is asked
 * first and a create that is refused is answered by looking again: a request that crashed after
 * the create must adopt what it made rather than fail forever.
 */
async function openPull(
  api: GitHubApi,
  input: { readonly pr: ManagedPrRow; readonly rule: RuleSelection; readonly head: string; readonly title: string; readonly body: string },
): Promise<OpenedPull> {
  const listed = await api.listPulls({ head: input.pr.source, base: input.pr.target });
  if (listed.ok && !listed.notModified && listed.body.length > 0) {
    const found = listed.body[0];
    if (found !== undefined) return { number: found.number, created: false };
  }
  const created = await api.createPull({
    title: input.title,
    body: input.body,
    head: input.pr.source,
    base: input.pr.target,
  });
  if (created.ok && !created.notModified) return { number: created.body.number, created: true };
  if (!created.ok && created.kind !== 'unauthenticated') {
    const again = await api.listPulls({ head: input.pr.source, base: input.pr.target });
    const existing = again.ok && !again.notModified ? (again.body[0] ?? undefined) : undefined;
    if (existing !== undefined) return { number: existing.number, created: false };
    throw refusedError(
      `GitHub refused to open a pull request from "${input.pr.source}" to "${input.pr.target}": ${created.cause}.`,
      'Nothing was written; fix what GitHub named and call again.',
    );
  }
  throw refusedError(
    created.ok ? 'GitHub answered the open with nothing.' : `The pull request could not be opened: ${created.cause}.`,
    'Try again when GitHub answers.',
  );
}

/**
 * The pull requests this cycle has to finish: a row with no number, no head or nothing queued.
 *
 * Only the local rows are read here; the GitHub calls happen one row at a time in `materialise`.
 */
export function unfinishedRows(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT p.id AS id FROM managed_prs p
        WHERE p.task_id IS NULL AND p.state NOT IN ('closed', 'merged')
          AND (p.number IS NULL OR p.head_sha IS NULL
               OR (p.state = 'queued'
                   AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.pr_id = p.id AND r.state IN ('queued', 'running'))))
        ORDER BY p.created_at, p.rowid`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => text(row['id']));
}

/**
 * Finishes every row a crash or a pause left short, and says which.
 *
 * One row that cannot be finished is that row's problem: the rest still go, and the next cycle
 * tries it again.
 */
export async function materializeUnfinished(deps: PublishDeps): Promise<string[]> {
  const done: string[] = [];
  for (const id of unfinishedRows(deps.db)) {
    if (deps.signal?.aborted === true) break;
    try {
      const summary = await materializeNonTask(deps, id);
      done.push(`${String(summary.number)} ${summary.state}`);
    } catch (error) {
      deps.log?.write({
        level: 'warn',
        event: 'pr.materialise_failed',
        pr: id,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return done;
}

/** One read of a pull request, recorded on the row when it holds another head. */
export function nonTaskHeads(deps: PublishDeps): PullObserver {
  return {
    observe: async (pullId: string, body: PullPayload): Promise<'consumed' | 'retry'> => {
      const pr = findManagedPr(deps.db, pullId);
      if (pr === undefined || pr.task_id !== null) return 'consumed';
      if (body.merged || body.state !== 'open') return 'consumed';
      const now = deps.now?.() ?? new Date();
      const source = body.head.ref;
      const target = body.base.ref;
      if (source !== '' && target !== '' && (source !== pr.source || target !== pr.target)) {
        recordRefs(deps.db, pr, { source, target, head: body.head.sha }, now);
        return 'consumed';
      }
      const head = body.head.sha;
      if (head === '' || head === pr.head_sha) return 'consumed';
      recordHead(deps.db, pullId, head, now);
      return 'consumed';
    },
  };
}

/**
 * The observer a cycle gives the reads: the head first, then the landing.
 *
 * Both see the same answer, and either may say it could not be acted on. A read that recorded
 * nothing says so rather than storing an etag over an answer that was half consumed.
 */
export function withNonTaskHeads(deps: PublishDeps, observer: PullObserver | undefined): PullObserver {
  const heads = nonTaskHeads(deps);
  if (observer === undefined) return heads;
  return {
    observe: async (pullId: string, body: PullPayload): Promise<'consumed' | 'retry'> => {
      const first = await heads.observe(pullId, body);
      const second = await observer.observe(pullId, body);
      return first === 'retry' || second === 'retry' ? 'retry' : 'consumed';
    },
  };
}

/** Reads the repo row and refuses when it is gone. */
export function repoOrRefuse(db: DatabaseSync, repoId: string): NonTaskRepo {
  const repo = nonTaskRepoOf(db, repoId);
  if (repo === undefined) {
    throw notFoundError(`No repo ${repoId}.`, 'List the registered repos with "nova repo list".');
  }
  return repo;
}
