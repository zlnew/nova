/**
 * Merge targets: which branches a repo's approved rules merge into, and how far GitHub holds
 * them.
 *
 * A target is a remote branch the `target` globs of an approved `nova.yaml` name. Its trust
 * level is read from GitHub — classic protection and rulesets both — and stored with the
 * reason that decided it, so `nova target list` and `nova status` show what GitHub enforces
 * now without asking it again.
 *
 * Reading is the only thing that happens here. A repo whose GitHub access failed is not
 * called at all: its rows keep the last answer until the access check lifts the pause.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { globMatches } from '../config/rules.ts';
import type { Config } from '../config/model.ts';
import { appendEvent } from '../core/events.ts';
import type { GitHubAccounts } from '../github/accounts.ts';
import { GIT_NO_PROMPT_ARGS, gitEnv, githubPaused } from '../github/access.ts';
import { readTrust, type TrustLevel } from '../github/protection.ts';
import { firstLine, runCommand } from '../process/command.ts';
import type { BlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import type { RepoRow } from './types.ts';

/** One stored target, as the CLI and `nova status` read it. */
export interface TargetRow {
  readonly repo_id: string;
  /** `owner/name` of the repo the branch belongs to. */
  readonly repo: string;
  readonly branch: string;
  readonly trust: TrustLevel;
  /** `not protected`, `nova/verify not required`, `not strict`, `admins bypass`, `unreadable (…)`. */
  readonly reason: string;
  readonly paused: boolean;
  /** Pull requests waiting to merge into it. */
  readonly queue: number;
  /** When the level was last read from GitHub. */
  readonly checked_at: string;
}

/** What reading a target needs: the environment, the tokens, and the approved config bytes. */
export interface TargetGate {
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  readonly blobs: BlobStore;
  /** Set when the caller stops: a cancelled read writes nothing more. */
  readonly signal?: AbortSignal | undefined;
}

/** A read that gave up on one repo, as the log keeps it. */
export interface TargetNote {
  readonly event: string;
  /** The clone the read was about, which is how the owner knows the repo. */
  readonly repo: string;
  readonly cause: string;
}

/** Who is reading, and where a repo that could not be read is reported. */
export interface TargetRun {
  readonly actor: string;
  readonly route: string;
  /** The service log, or a test's collector; a repo that could not be read is named here. */
  readonly report?: ((note: TargetNote) => void) | undefined;
  readonly now?: Date | undefined;
}

/** Reads a clone's remote branch names. The poller passes the reader it already uses. */
export type HeadReader = (repo: TargetRepo) => Promise<readonly string[]>;

export interface TargetOptions {
  /** Replaces the `git ls-remote` reader, for a caller that already listed the heads. */
  readonly heads?: HeadReader | undefined;
  /** Reads one repo only; every repo is read when absent. */
  readonly repo?: string | undefined;
}

/** The repo columns a target read needs. */
export interface TargetRepo {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly rights_json: string;
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
}

/** One line naming why a read gave up, without a stack or a path repeated twice. */
function causeOf(error: unknown): string {
  return error instanceof Error ? firstLine(error.message) : String(error);
}

function text(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  return value === null || value === undefined ? '' : String(value);
}

function repoOf(row: Record<string, unknown>): TargetRepo {
  return {
    id: text(row, 'id'),
    local_path: text(row, 'local_path'),
    gh_owner: text(row, 'gh_owner'),
    gh_name: text(row, 'gh_name'),
    account: text(row, 'account'),
    rights_json: text(row, 'rights_json'),
    access: text(row, 'access') as RepoRow['access'],
    access_cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
  };
}

/** True when the repo row records the admin right classic protection needs. */
export function adminOf(rightsJson: string): boolean {
  try {
    const rights: unknown = JSON.parse(rightsJson);
    return typeof rights === 'object' && rights !== null && (rights as Record<string, unknown>)['admin'] === true;
  } catch {
    // A record that cannot be read grants nothing.
    return false;
  }
}

/**
 * The branches the approved rules merge into, out of the ones the remote has.
 *
 * Only names are needed, so this is the one git call a read makes; a repo whose remote cannot
 * be listed has no targets read, and its stored rows stay as they are.
 */
export async function readRemoteHeads(
  repo: TargetRepo,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal | undefined,
): Promise<readonly string[]> {
  const result = await runCommand(
    'git',
    [...GIT_NO_PROMPT_ARGS, '-C', repo.local_path, 'ls-remote', '--heads', 'origin'],
    {
      env: gitEnv(env),
      timeoutMs: 10_000,
      ...(signal === undefined ? {} : { signal }),
      maxBytes: 8 * 1024 * 1024,
    },
  );
  if (result.failure !== null) throw new Error(`git could not run: ${result.failure}`);
  if (result.code !== 0) {
    throw new Error(`git ls-remote failed: ${firstLine(result.stderr) || `git exited ${String(result.code)}`}`);
  }

  const heads = new Set<string>();
  for (const line of result.stdout.split('\n')) {
    const name = /^[0-9a-f]{40,64}[ \t]+refs\/heads\/(.+)$/.exec(line.trim())?.[1];
    if (name !== undefined) heads.add(name);
  }
  return [...heads].sort();
}

/** The branches of `heads` that any rule of `config` merges into. */
export function targetsOf(config: Config, heads: readonly string[]): string[] {
  const globs = config.rules.flatMap((rule) => rule.target);
  return heads.filter((branch) => globs.some((glob) => globMatches(glob, branch))).sort();
}

/** Every stored target, by repo path and branch. */
export function listTargets(db: DatabaseSync, repoId?: string | undefined): TargetRow[] {
  const where = repoId === undefined ? '' : 'WHERE t.repo_id = ?';
  const sql = `SELECT t.repo_id, t.branch, t.paused, t.trust, t.reason, t.checked_at,
                      r.gh_owner, r.gh_name,
                      (SELECT COUNT(*) FROM merge_queue q
                        WHERE q.repo_id = t.repo_id AND q.target = t.branch
                          AND q.state IN ('waiting', 'merging')) AS queue
                 FROM targets t JOIN repos r ON r.id = t.repo_id
                 ${where}
                ORDER BY r.local_path, t.branch`;
  const rows = repoId === undefined ? db.prepare(sql).all() : db.prepare(sql).all(repoId);
  return rows.map((row) => {
    const record = row as Record<string, unknown>;
    const owner = text(record, 'gh_owner');
    const name = text(record, 'gh_name');
    return {
      repo_id: text(record, 'repo_id'),
      repo: `${owner}/${name}`,
      branch: text(record, 'branch'),
      trust: text(record, 'trust') === 'L1' ? ('L1' as const) : ('L0' as const),
      reason: text(record, 'reason'),
      paused: Number(record['paused']) === 1,
      queue: Number(record['queue'] ?? 0),
      checked_at: text(record, 'checked_at'),
    };
  });
}

const UPSERT = `INSERT INTO targets (repo_id, branch, paused, trust, reason, checked_at, created_at)
  VALUES (?, ?, 0, ?, ?, ?, ?)
  ON CONFLICT(repo_id, branch) DO UPDATE SET
    trust = excluded.trust, reason = excluded.reason, checked_at = excluded.checked_at`;

/**
 * Records one target's level, and the event that says it moved.
 *
 * A read that finds what is already stored writes the new check time and no event, so a
 * fifteen-minute cycle of an unchanged repo leaves the chain alone.
 */
function writeTarget(
  db: DatabaseSync,
  repoId: string,
  branch: string,
  trust: TrustLevel,
  reason: string,
  run: TargetRun,
): void {
  const at = run.now ?? new Date();
  withTx(db, (tx) => {
    const before = tx.prepare('SELECT trust, reason FROM targets WHERE repo_id = ? AND branch = ?').get(repoId, branch) as
      | { trust: string; reason: string | null }
      | undefined;
    tx.prepare(UPSERT).run(repoId, branch, trust, reason, at.toISOString(), at.toISOString());
    if (before !== undefined && before.trust === trust && (before.reason ?? '') === reason) return;
    appendEvent(tx, {
      actor: run.actor,
      route: run.route,
      type: 'target.trust_changed',
      subject: branch,
      data: {
        repo: repoId,
        branch,
        trust,
        reason,
        previous_trust: before?.trust ?? null,
        previous_reason: before?.reason ?? null,
      },
      ...(run.now === undefined ? {} : { now: run.now }),
    });
  });
}

/**
 * Why a repo's targets cannot be read: the failing half as the access check recorded it.
 *
 * The same words are used by every path that finds a repo paused, so a row says why without
 * the reader having to know which path wrote it.
 */
export function pausedCause(accessCause: string | null): string {
  const cause = accessCause === null || accessCause === '' ? '' : `: ${accessCause}`;
  return `the repo's GitHub access failed${cause}`;
}

/**
 * Marks every stored target of a repo L0 with `unreadable (<cause>)`.
 *
 * A repo that cannot be asked — paused, its clone unlistable, its approved config unreadable
 * — has targets nothing can be read about. Repeating the level from a read that once worked
 * would report L1 for a protection nobody can check, so the rows say what is true now: it
 * cannot be read, and why. Nothing is called, no branch is forgotten, and a row that already
 * says this is left alone, so a cycle over the same paused repo writes nothing.
 */
export function markTargetsUnreadable(db: DatabaseSync, repoId: string, cause: string, run: TargetRun): void {
  const reason = `unreadable (${firstLine(cause)})`;
  const rows = db.prepare('SELECT branch, trust, reason FROM targets WHERE repo_id = ? ORDER BY branch').all(repoId) as Array<{
    branch: string;
    trust: string;
    reason: string | null;
  }>;
  // One transaction for the repo: every row of it moves together or none does.
  withTx(db, () => {
    for (const row of rows) {
      if (row.trust === 'L0' && (row.reason ?? '') === reason) continue;
      writeTarget(db, repoId, row.branch, 'L0', reason, run);
    }
  });
}

/** Drops the rows of branches that are no longer a merge target. */
function forgetTargets(db: DatabaseSync, repo: TargetRepo, keep: readonly string[]): void {
  const placeholders = keep.map(() => '?').join(', ');
  db.prepare(`DELETE FROM targets WHERE repo_id = ? AND branch NOT IN (${placeholders === '' ? "''" : placeholders})`).run(
    repo.id,
    ...keep,
  );
}

/**
 * Reads one repo's targets and records what changed.
 *
 * A repo whose GitHub access failed is never called; a repo with no approved config has no
 * targets, because its branches come from the rules the owner approved.
 */
export async function refreshRepoTargets(
  db: DatabaseSync,
  gate: TargetGate,
  repo: TargetRepo,
  run: TargetRun,
  heads?: HeadReader | undefined,
): Promise<void> {
  // A signal read through a call, so a cancellation landing during a read is seen.
  const cancelled = (): boolean => gate.signal?.aborted === true;

  // A paused repo is not called at all, and its stored targets stop claiming a level.
  if (githubPaused(repo)) {
    if (!cancelled()) markTargetsUnreadable(db, repo.id, pausedCause(repo.access_cause), run);
    return;
  }

  let config: Config;
  try {
    const approved = approvedConfig(db, { blobs: gate.blobs }, repo.id);
    if (approved === undefined) {
      forgetTargets(db, repo, []);
      return;
    }
    config = approved.config;
  } catch (error) {
    const cause = causeOf(error);
    run.report?.({ event: 'target.unreadable', repo: repo.local_path, cause });
    if (!cancelled()) markTargetsUnreadable(db, repo.id, `the approved config could not be read: ${cause}`, run);
    return;
  }

  const reader = heads ?? ((row: TargetRepo) => readRemoteHeads(row, gate.env, gate.signal));
  let branches: readonly string[];
  try {
    branches = await reader(repo);
  } catch (error) {
    const cause = causeOf(error);
    run.report?.({ event: 'target.unreadable', repo: repo.local_path, cause });
    if (!cancelled()) markTargetsUnreadable(db, repo.id, `the clone's branches could not be read: ${cause}`, run);
    return;
  }

  const targets = targetsOf(config, branches);
  for (const branch of targets) {
    if (cancelled()) return;
    const trust = await readTrust(
      {
        owner: repo.gh_owner,
        name: repo.gh_name,
        branch,
        account: repo.account,
        admin: adminOf(repo.rights_json),
      },
      { env: gate.env, accounts: gate.accounts, ...(gate.signal === undefined ? {} : { signal: gate.signal }) },
    );
    if (cancelled()) return;
    writeTarget(db, repo.id, branch, trust.level, trust.reason, run);
  }
  forgetTargets(db, repo, targets);
}

/**
 * Reads every registered repo's targets — or one, when `repo` names it — and returns what is
 * stored afterwards.
 *
 * This is the one entry point the triggers share: the service reads through it when the
 * target list is asked for, and the poller, the activation of a repo and a merge that Nova
 * is about to make call the same function, so what they see is what GitHub said.
 */
export async function refreshTargets(
  db: DatabaseSync,
  gate: TargetGate,
  run: TargetRun,
  options: TargetOptions = {},
): Promise<TargetRow[]> {
  const sql = options.repo === undefined ? 'SELECT * FROM repos ORDER BY local_path' : 'SELECT * FROM repos WHERE id = ? ORDER BY local_path';
  const rows = options.repo === undefined ? db.prepare(sql).all() : db.prepare(sql).all(options.repo);

  for (const row of rows) {
    if (gate.signal?.aborted === true) break;
    const repo = repoOf(row as Record<string, unknown>);
    try {
      await refreshRepoTargets(db, gate, repo, run, options.heads);
    } catch (error) {
      // A read that threw says nothing about the target, and must never stop the others.
      run.report?.({ event: 'target.unreadable', repo: repo.local_path, cause: causeOf(error) });
    }
  }
  return listTargets(db);
}
