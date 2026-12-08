/**
 * The poll cycle: what moved on a watched branch, and what every open pull request holds.
 *
 * One cycle per repository does two things. It reads every open managed pull request and the
 * statuses of its head with `If-None-Match`, so a cycle in which nothing changed costs nothing
 * against GitHub's primary limit (NFR-09.1, NFR-09.3) — the answers a 304 carries are the ones the
 * store already holds. Then it compares the watched branches with the tips the remote reports and
 * records what moved without Nova behind it (FR-609.1, FR-609.2, FR-609.4), which costs one
 * `git ls-remote` and one fetch and no API budget at all.
 *
 * The reads come first because what a read says about a merge is the answer to the branch
 * comparison: a landing is accounted work on its target, and a cycle that walked the branches
 * before reading the pull requests would report the target's own merge as somebody else's push.
 * What the reads decide is the landing work's, handed over as an observer; what the walk decides
 * is here.
 *
 * A tip Nova pushed is Nova's own work; a clean update of a pull request's source from its target
 * changes what the pull request holds without changing what the owner is judging, so it is not
 * outside work either — the new head only needs a fresh run, and the stored content head keeps an
 * accepted review bound to the same change (FR-410.3, FR-609.1). A landing recognised as such is
 * the same kind of answer, and it is not built here: the merge and landing work hands this cycle a
 * predicate for it, so that a merge Nova saw land is never reported as somebody else's work.
 *
 * Nothing here throws out of a cycle. A repository whose remote cannot be reached, a clone that
 * cannot be read, a GitHub call that fails: each is a problem in the report, and the next cycle
 * tries again.
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import type { Config } from '../config/model.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { appendEvent } from '../core/events.ts';
import type { PublishDeps } from '../publish/publish.ts';
import { CLEAN_UPDATE_EVENT, contentHeadOf } from '../runner/content.ts';
import { ensureBareClone } from '../runner/clone.ts';
import { cloneLocks } from '../runner/lock.ts';
import { bareClonePath } from '../runner/paths.ts';
import { testPatternTable } from '../runner/integrity.ts';
import { withTx } from '../store/db.ts';
import { branchReader, fetchHeads, remoteHeadsOf, type CommitLine, type PollRepoGit } from './git.ts';
import { recordOutsideWork, reportedOutsideCommits, requirementsTouchedBy, type OutsideEntry, type OutsideInput } from './outside.ts';
import { readOpenPullRequests, type PullObserver, type PullRead } from './reads.ts';
import { reposOf, type PollRepo } from './repos.ts';
import { statusObserver } from './statuses.ts';
import { watchList, type Watch } from './watched.ts';

/** The landing recognition the landing work owns; the watch only asks it. */
export interface LandingSeam {
  /**
   * True when this commit on this branch is what a managed pull request's landing put there, in
   * one of the three merge methods (FR-608). A landing is accounted work, never outside work.
   */
  isLanding(repoId: string, branch: string, sha: string): boolean;
  /** The head of the pull request that landed as `sha`, when the store knows it. */
  headOf?(repoId: string, branch: string, sha: string): string | null;
}

/** No landing is recognised by this build: the watch sees every move as Nova's or as outside. */
export const NO_LANDINGS: LandingSeam = { isLanding: () => false };

/**
 * What the cycle needs from the landing work: the watch's predicate, and what a read of a pull
 * request is handed to.
 *
 * The observer is what keeps a 200 answer from being thrown away: a read that reports a merge or a
 * close is consumed where it arrives, before the etag of that answer is stored, so a later 304 —
 * in this cycle or after a restart — cannot be the reason nobody noticed (FR-608.1).
 */
export interface LandingWiring {
  readonly seam: LandingSeam;
  readonly observe: PullObserver | undefined;
}

/** No landing is recognised and no read is consumed: the watch on its own. */
export const NO_LANDING_WIRING: LandingWiring = { seam: NO_LANDINGS, observe: undefined };

/** One outside change the cycle found, as the log and the report read it. */
export interface OutsideFound {
  readonly id: string;
  readonly branch: string;
  readonly kind: string;
  readonly commits: number;
  readonly files: readonly string[];
  readonly touched: readonly string[];
  /** The accounts the outside commits are authored by, in the order git listed them. */
  readonly authors: readonly string[];
}

/** What one cycle came to. */
export interface PollReport {
  readonly repos: number;
  readonly outside: OutsideFound[];
  readonly reads: PullRead[];
  readonly problems: Array<{ readonly repo: string; readonly cause: string }>;
}

/** The clone the object reads run in: the service's bare one, made when a cycle finds none. */
interface PollGit {
  readonly ok: true;
  readonly repo: PollRepoGit;
}

/** The clone could not be made, so nothing of this repository could be read. */
interface PollGitFailed {
  readonly ok: false;
  readonly cause: string;
}

/**
 * The bare clone the watch reads in, made first when no run has made it yet.
 *
 * The owner's working copy is never the watch's clone: a fetch there would write the watch's refs
 * into the copy the owner works in, and the `origin` it has configured is not the repository's
 * remote (FR-609.1, FR-609.4). A clone that cannot be made — an unreachable remote — leaves the
 * branches of that repository unread for this cycle rather than read somewhere else.
 *
 * The clone is made under the lane the submissions and runs take it in, so a cycle and a run can
 * never be making or repairing the same clone at once.
 */
async function pollGitOf(deps: PublishDeps, repo: PollRepo): Promise<PollGit | PollGitFailed> {
  const bare = bareClonePath(deps.layout.clones, repo.id);
  if (existsSync(bare)) return { ok: true, repo: { clone: bare, localPath: repo.local_path } };
  try {
    const clone = await cloneLocks.withClone(bare, () =>
      ensureBareClone({
        clonesDir: deps.layout.clones,
        repoId: repo.id,
        remoteUrl: repo.remote_url,
        localPath: repo.local_path,
        env: deps.env,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      }),
    );
    return { ok: true, repo: { clone, localPath: repo.local_path } };
  } catch (error) {
    // Nothing is read from the owner's copy instead: a tip nobody could read is not a baseline,
    // and the branch is left as it was for the next cycle to read again.
    return { ok: false, cause: error instanceof Error ? error.message : String(error) };
  }
}

/** The approved config, when one binds and its bytes can be read. */
function configOf(deps: PublishDeps, repoId: string): Config | undefined {
  const env: DecisionEnv = deps.blobs === undefined ? {} : { blobs: deps.blobs };
  try {
    return approvedConfig(deps.db, env, repoId)?.config;
  } catch {
    // A config version that cannot be read answers nothing about the branches; the cycle that
    // needs it says so through the access check, and this read only shapes the watched set.
    return undefined;
  }
}

/**
 * The files one set of commits changes, each against its own first parent.
 *
 * A range is the wrong question when only some of the commits in it are outside work: the files of
 * a landing a push was made under belong to the landing, and reporting them as the push's would
 * claim requirement coverage the push never touched (FR-609.2).
 */
export async function filesOfCommits(
  reader: ReturnType<typeof branchReader>,
  commits: readonly string[],
): Promise<string[]> {
  const files: string[] = [];
  for (const sha of commits) {
    const parents = await reader.parentsOf(sha);
    const from = parents === null || parents.length === 0 ? null : (parents[0] ?? null);
    if (from === null) continue;
    for (const file of (await reader.filesBetween(from, sha)) ?? []) if (!files.includes(file)) files.push(file);
  }
  return files;
}

/** The globs a profile's test patterns name, with the defaults for anything it does not. */
export function testPatternGlobs(config: Config | undefined): string[] {
  const globs = new Set<string>();
  const overrides: ReadonlyArray<Readonly<Record<string, unknown>>> =
    config === undefined ? [] : Object.values(config.profiles).map((profile) => profile.test_patterns);
  for (const override of overrides.length === 0 ? [{}] : overrides) {
    const table = testPatternTable(override);
    for (const row of table.rows) for (const glob of row.files) globs.add(glob);
    for (const glob of table.snapshots.files) globs.add(glob);
  }
  return [...globs];
}

/**
 * True when a `pushes` row says Nova pushed this commit to this branch.
 *
 * A push the remote never answered stays an `intent`, and it may have landed all the same: the row
 * says Nova tried exactly this commit on exactly this branch, and the branch holding it is holding
 * Nova's work. A `failed` row is an attempt the remote refused, so it accounts for nothing.
 */
function pushedByNova(db: DatabaseSync, repoId: string, branch: string, sha: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS found FROM pushes WHERE repo_id = ? AND branch = ? AND sha = ? AND state IN ('done', 'intent') LIMIT 1",
    )
    .get(repoId, branch, sha) as Record<string, unknown> | undefined;
  return row !== undefined;
}

/** The files each COMPLETED task on the repo landed, as the read of one cycle sees them. */
export async function landedFilesOf(
  db: DatabaseSync,
  repoId: string,
  reader: ReturnType<typeof branchReader>,
): Promise<Map<string, readonly string[]>> {
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.source_base AS source_base,
              (SELECT s.commit_sha FROM submissions s WHERE s.task_id = t.id
                ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1) AS submitted
         FROM tasks t
        WHERE t.repo_id = ? AND t.state = 'COMPLETED'
        ORDER BY t.created_at, t.id`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
  const landed = new Map<string, readonly string[]>();
  for (const row of rows) {
    const commit = row['submitted'] === null || row['submitted'] === undefined ? '' : String(row['submitted']);
    if (commit === '') continue;
    const base = row['source_base'] === null || row['source_base'] === undefined ? null : String(row['source_base']);
    let from = base;
    if (from === null) {
      const parents = await reader.parentsOf(commit);
      from = parents === null || parents.length === 0 ? null : (parents[0] ?? null);
    }
    if (from === null) continue;
    const files = await reader.filesBetween(from, commit);
    if (files !== null) landed.set(String(row['id']), files);
  }
  return landed;
}

/** The record of one outside change, built from what the reads answered. */
async function outsideOf(input: {
  readonly repoId: string;
  readonly branch: string;
  readonly from: string;
  readonly to: string;
  readonly reader: ReturnType<typeof branchReader>;
  readonly db: DatabaseSync;
  readonly config: Config | undefined;
  /** Read only once it is needed, so a cycle that finds no outside work reads nothing. */
  readonly landed: () => Promise<ReadonlyMap<string, readonly string[]>>;
}): Promise<{ readonly commits: readonly CommitLine[]; readonly files: readonly string[]; readonly touched: readonly string[] }> {
  const commits = (await input.reader.commitsBetween(input.from, input.to)) ?? [];
  const files = (await input.reader.filesBetween(input.from, input.to)) ?? [];
  const touched = requirementsTouchedBy(input.db, input.repoId, files, {
    landedFiles: await input.landed(),
    testPatterns: testPatternGlobs(input.config),
    checkFiles: [],
  });
  return { commits, files, touched };
}

/** How many commits of one branch move a walk follows before it gives up and reports the rest. */
const MAX_WALK = 500;

/**
 * A clean update of a pull request's source from its target, as the head it replaced. (FR-609.1)
 *
 * GitHub's "update branch" makes a merge commit whose parents are the previous tip and a commit
 * on the target's first-parent history, holding exactly the tree git's own merge of the two
 * would hold. Recognising that shape is what keeps an update nobody in Nova made from reading as
 * outside work — it changes what the branch holds, not what the pull request is about.
 */
async function cleanUpdateOf(
  reader: ReturnType<typeof branchReader>,
  watch: Watch,
  head: string,
): Promise<string | null> {
  if (watch.prTargets.length === 0) return null;
  const parents = await reader.parentsOf(head);
  if (parents === null || parents.length !== 2) return null;
  const [first, second] = parents;
  if (first === undefined || second === undefined) return null;

  for (const target of watch.prTargets) {
    if ((await reader.onFirstParent(target, second)) !== true) continue;
    const tree = await reader.treeOf(head);
    if (tree === null) continue;
    const automatic = await reader.automaticMergeTree(first, second);
    if (automatic !== null && automatic === tree) return first;
  }
  return null;
}

/** What one first-parent walk from the new tip down to the tip it started from came to. */
interface RangeWalk {
  /** The commits nobody in Nova made, newest first. */
  readonly outside: readonly string[];
  /** The accounted commit the outside commits sit on, or the baseline when none did. */
  readonly boundary: string;
  /** The clean updates met on the way down, with the head each replaced. */
  readonly clean: ReadonlyArray<{ readonly previous: string; readonly head: string }>;
}

/**
 * Walks the first parents from the new tip down to the tip the branch is compared from.
 *
 * A commit Nova pushed accounts for the branch it carries, so the walk stops there: everything
 * below it came with Nova's push. A clean update of a pull request's source is accounted for by
 * its shape and the walk goes on below it, because the commits under it are the ones the branch
 * held before. A landing of a managed pull request is accounted for by the run its verdict came
 * from, and the walk goes on below it for the same reason: what a landing put on the target says
 * nothing about the commit it was made on top of, which may be a push nobody in Nova made.
 * Anything else is outside work, and the walk keeps going under it so the whole change is
 * recorded, not only its tip.
 */
async function walkRange(
  db: DatabaseSync,
  repoId: string,
  reader: ReturnType<typeof branchReader>,
  watch: Watch,
  tip: string,
  baseline: string,
  landings: LandingSeam,
): Promise<RangeWalk> {
  const outside: string[] = [];
  const clean: Array<{ readonly previous: string; readonly head: string }> = [];
  // What an earlier row already reports is not reported again: a landing can carry commits below
  // it, and the row that named them the first time is still the record of them.
  const reported = reportedOutsideCommits(db, repoId, watch.branch);
  let boundary = baseline;
  let sha: string | null = tip;
  // Set once the walk has gone below a landing: the commit it was made on top of can be older
  // than the tip this branch is compared from, and nothing below that is in the range judged here.
  let lowered = false;
  // The commits under a rebase landing that are its copies of the pull request's own.
  const copies = new Set<string>();

  for (let step = 0; step < MAX_WALK && sha !== null && sha !== baseline; step += 1) {
    const current: string = sha;
    if (lowered && (await reader.ancestor(current, baseline)) === true) break;
    if (pushedByNova(db, repoId, watch.branch, current)) {
      boundary = current;
      break;
    }
    const landing = copies.has(current) || landings.isLanding(repoId, watch.branch, current);
    const previous: string | null = landing ? null : await cleanUpdateOf(reader, watch, current);
    if (previous !== null) {
      clean.push({ previous, head: current });
      sha = previous;
      boundary = previous;
      continue;
    }
    if (landing) {
      // Accounted work: the commit itself is not outside work, and what it was made on top of is
      // judged on its own.
      boundary = current;
      lowered = true;
      const head = copies.has(current) ? null : (landings.headOf?.(repoId, watch.branch, current) ?? null);
      if (head !== null) for (const copy of await reader.rebaseCopies(current, head)) copies.add(copy);
    } else if (!reported.has(current)) {
      outside.push(current);
    }
    const parents = await reader.parentsOf(current);
    sha = parents === null || parents.length === 0 ? null : (parents[0] ?? null);
    if (sha !== null) boundary = sha;
  }
  // What is below the tip the branch is compared from is not part of what moved, so a walk that
  // ended there reports the range it was given rather than one that starts under it.
  if (outside.length > 0 && boundary !== baseline && (await reader.ancestor(boundary, baseline)) === true) {
    boundary = baseline;
  }
  return { outside, boundary, clean };
}

/**
 * Records a clean update on the pull requests whose source it moved.
 *
 * The head a person sees is the new merge commit; the content it holds is the one it held
 * before, because a clean update brings the target in without changing the change. Recording
 * both keeps an accepted review bound to the same content (FR-410.3), and the head it is bound to
 * is the one a later run judges, so the fresh run FR-609.1 asks for is the next submission's.
 *
 * The updates are applied oldest first, and each only while the row still holds the head it
 * replaced: several updates can land between two cycles, and the newest is the one the branch
 * holds. Returns whether any row moved.
 */
function recordCleanUpdate(
  db: DatabaseSync,
  repoId: string,
  watch: Watch,
  head: string,
  previous: string,
  now: Date,
): boolean {
  return withTx(db, (tx) => {
    const rows = tx
      .prepare(
        `SELECT id FROM managed_prs
          WHERE repo_id = ? AND source = ? AND state NOT IN ('closed', 'merged')
          ORDER BY created_at, id`,
      )
      .all(repoId, watch.branch) as Array<Record<string, unknown>>;
    let moved = false;
    for (const row of rows) {
      const id = String(row['id']);
      const content = contentHeadOf(tx, id, previous);
      // Only a row that still holds the head this update replaced moves: a submission that
      // arrived after the update, or a newer update on top of it, is the newer truth.
      const updated = tx
        .prepare('UPDATE managed_prs SET head_sha = ?, content_head = ? WHERE id = ? AND head_sha = ?')
        .run(head, content, id, previous);
      if (Number(updated.changes) !== 1) continue;
      appendEvent(tx, {
        actor: 'service',
        route: 'service',
        type: CLEAN_UPDATE_EVENT,
        subject: id,
        data: { from: previous, to: head },
        now,
      });
      moved = true;
    }
    return moved;
  });
}

/** The tip a branch holds now, as the watch writes it down for the next cycle. */
function noteTip(db: DatabaseSync, repoId: string, branch: string, sha: string, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO branch_tips (repo_id, branch, sha, seen_at, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (repo_id, branch) DO UPDATE SET sha = excluded.sha, seen_at = excluded.seen_at`,
  ).run(repoId, branch, sha, at, at);
}

/** What one repository's branch watch came to. */
interface RepoWatchResult {
  readonly outside: OutsideFound[];
  readonly problems: string[];
}

/**
 * Compares one repository's watched branches with the remote, and records what moved.
 *
 * A branch the remote no longer has is left as it is: a deletion is not a claim about the
 * commits that were there, and the next watch compares whatever appears under the name again.
 */
async function watchRepo(
  deps: PublishDeps,
  repo: PollRepo,
  now: Date,
  landings: LandingSeam,
): Promise<RepoWatchResult> {
  const outside: OutsideFound[] = [];
  const problems: string[] = [];
  // A repository whose git half does not authenticate cannot be read without a prompt Nova may
  // not make, so the watch leaves it to the access check instead of waiting on it every cycle.
  if (repo.access === 'git_failed') {
    return { outside, problems: [repo.access_cause ?? 'the repo cannot reach its remote'] };
  }
  const made = await pollGitOf(deps, repo);
  // A repository whose clone cannot be made is not read anywhere else and says so, the way a
  // remote that cannot be reached does: nothing of its branches is judged this cycle.
  if (!made.ok) return { outside, problems: [made.cause] };
  const git = made.repo;

  const remote = await remoteHeadsOf(git, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  if (!remote.ok) return { outside, problems: [remote.cause] };

  const fetched = await fetchHeads(git, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  // A fetch that failed still leaves the refs of an earlier cycle in place, and a comparison
  // against those is better than none: the problem is reported and the walk goes on.
  if (!fetched.ok) problems.push(fetched.cause);

  const config = configOf(deps, repo.id);
  const watches = watchList({ db: deps.db, repoId: repo.id, heads: remote.heads, ...(config === undefined ? {} : { config }) });
  const reader = branchReader(git, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  // The landed files of the completed tasks are read only when an outside change is found: a
  // cycle that finds none reads nothing about them.
  let landed: ReadonlyMap<string, readonly string[]> | null = null;
  const landedFiles = async (): Promise<ReadonlyMap<string, readonly string[]>> => {
    if (landed === null) landed = await landedFilesOf(deps.db, repo.id, reader);
    return landed;
  };

  for (const watch of watches) {
    const tip = remote.heads.get(watch.branch);
    if (tip === undefined) continue;
    if (watch.baseline === tip) {
      noteTip(deps.db, repo.id, watch.branch, tip, now);
      continue;
    }

    // Nothing is judged about a commit this clone cannot read: a fetch that failed, or a head
    // that moved between the listing and the fetch, leaves a tip nobody here can walk. The branch
    // is left as it was and its tip is not written down, so the next cycle reads it again.
    if ((await reader.treeOf(tip)) === null) {
      problems.push(`the tip ${tip} of ${watch.branch} could not be read, so the branch was not judged`);
      continue;
    }

    try {
      let recorded: OutsideInput | null = null;

      if (pushedByNova(deps.db, repo.id, watch.branch, tip)) {
        // Nova pushed this head, whether or not the answer reached it: what the branch carries is
        // Nova's own work, and a lease force-push is the same answer as a plain one (FR-609.1).
      } else if (watch.baseline === null) {
        // The branch did not exist when it started being watched, so anything it holds now was
        // put there by somebody other than Nova — the first push included (FR-609.4).
        const target = watch.targets.length === 0 ? undefined : remote.heads.get(watch.targets[0] ?? '');
        if (target === undefined) {
          problems.push(`the tip of ${watch.targets[0] ?? 'the target'} could not be read, so the pushes to ${watch.branch} were not judged`);
          continue;
        }
        const found = await outsideOf({
          repoId: repo.id,
          branch: watch.branch,
          from: target,
          to: tip,
          reader,
          db: deps.db,
          config,
          landed: landedFiles,
        });
        recorded = { repo_id: repo.id, branch: watch.branch, from_sha: target, to_sha: tip, kind: 'push', ...found };
      } else if ((await reader.ancestor(watch.baseline, tip)) === false) {
        // The branch no longer holds where it was: the whole change is outside work.
        const found = await outsideOf({
          repoId: repo.id,
          branch: watch.branch,
          from: watch.baseline,
          to: tip,
          reader,
          db: deps.db,
          config,
          landed: landedFiles,
        });
        recorded = {
          repo_id: repo.id,
          branch: watch.branch,
          from_sha: watch.baseline,
          to_sha: tip,
          kind: 'rewrite',
          ...found,
        };
      } else {
        const walk = await walkRange(deps.db, repo.id, reader, watch, tip, watch.baseline, landings);
        for (const update of [...walk.clean].reverse()) {
          recordCleanUpdate(deps.db, repo.id, watch, update.head, update.previous, now);
        }
        if (walk.outside.length > 0) {
          const commits = await reader.commitsBetween(walk.boundary, tip);
          // The files of the commits reported as outside, not of the whole range: a landing can
          // sit inside the range, and its files are not this push's to claim (FR-609.2).
          const files = await filesOfCommits(reader, walk.outside);
          const moved = walk.outside;
          recorded = {
            repo_id: repo.id,
            branch: watch.branch,
            from_sha: walk.boundary,
            to_sha: tip,
            kind: 'push',
            commits: (commits ?? []).filter((commit) => moved.includes(commit.sha)),
            files,
            touched: requirementsTouchedBy(deps.db, repo.id, files, {
              landedFiles: await landedFiles(),
              testPatterns: testPatternGlobs(config),
              checkFiles: [],
            }),
          };
        }
      }

      if (recorded !== null) {
        const entry = recordOutsideWork(deps.db, recorded, now);
        outside.push({
          id: entry.id,
          branch: entry.branch,
          kind: entry.kind,
          commits: entry.commits.length,
          files: entry.files,
          touched: entry.touched,
          authors: [...new Set(entry.commits.map((commit) => commit.author))],
        });
      }
      noteTip(deps.db, repo.id, watch.branch, tip, now);
    } catch (error) {
      problems.push(`${watch.branch}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { outside, problems };
}

/**
 * Compares every repository's watched branches with its remote, once.
 *
 * The report says what was recorded and what could not be read; nothing throws.
 */
export async function pollWatchedBranches(
  given: PublishDeps,
  landings: LandingSeam = NO_LANDINGS,
): Promise<PollReport> {
  const now = given.now?.() ?? new Date();
  const repos = reposOf(given.db);
  const report: { repos: number; outside: OutsideFound[]; reads: PullRead[]; problems: PollReport['problems'] } = {
    repos: repos.length,
    outside: [],
    reads: [],
    problems: [],
  };
  for (const repo of repos) {
    if (given.signal?.aborted === true) break;
    const result = await watchRepo(given, repo, now, landings);
    report.outside.push(...result.outside);
    for (const cause of result.problems) report.problems.push({ repo: repo.local_path, cause });
  }
  return report;
}

/**
 * One whole poll cycle: the branches first, then the GitHub reads.
 *
 * The branch half costs no API budget, so a repository whose GitHub access is paused still gets
 * its outside work recorded; the reads are skipped for it and reported as paused.
 */
export async function pollCycle(given: PublishDeps, landings: LandingWiring = NO_LANDING_WIRING): Promise<PollReport> {
  // The reads come first, so a merge or a close is consumed before the branches are compared: a
  // landing recognised here is then accounted work on the target rather than somebody else's push
  // in the same cycle (FR-608, FR-609.1). The branch half costs no API budget, so a repository
  // whose GitHub access is paused is still walked, whatever the reads answered.
  //
  // A foreign status is recorded where its answer arrives, and it is reported with the outside
  // work of the same cycle: it is work nobody in Nova did, and a `nova/verify` line is the one a
  // person reads as a verdict (FR-609.2, FR-609.3).
  const foreign: OutsideEntry[] = [];
  const reads = await readOpenPullRequests(given, landings.observe, statusObserver(given, foreign));
  const branches = await pollWatchedBranches(given, landings.seam);
  return {
    repos: branches.repos,
    outside: [
      ...branches.outside,
      ...foreign.map((entry) => ({
        id: entry.id,
        branch: entry.branch,
        kind: entry.kind,
        commits: entry.commits.length,
        files: entry.files,
        touched: entry.touched,
        authors: [...new Set(entry.commits.map((commit) => commit.author))],
      })),
    ],
    reads: reads.reads,
    problems: [...branches.problems, ...reads.problems],
  };
}
