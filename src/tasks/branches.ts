/**
 * Which branches a task may not use as its own.
 *
 * A task works on a branch of its own and merges into a branch that is shared. Pushing a task's
 * commit straight to a shared branch would put work nobody has verified where everybody reads it,
 * so the branches a change reaches only through a pull request are closed to it: the repo's
 * default branch, the target of any task that is still live, and the target of any rule of the
 * approved `nova.yaml`. The default branch is not recorded in the store; it is known once the
 * remote has been read, so it is checked wherever that read happens.
 *
 * A branch another live task has already published is that task's own too. Its open pull request
 * is on it, and the verification the owner is reading is about the head that pull request holds:
 * a second task writing there would change what is being verified, and would end up sharing the
 * pull request of the first. While that task is live — not COMPLETED, not CANCELLED — the branch
 * is taken. Once it is done, the branch is free again for a second attempt.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/model.ts';
import { globMatches } from '../config/rules.ts';

/** Why a branch may not be a task's own, and what to do instead. */
export interface BranchTaken {
  /** The fact, as a sentence about the branch: "is the default branch of acme/app". */
  readonly cause: string;
  /** One line the person reading the refusal can act on. */
  readonly hint: string;
}

/** What is being asked about one branch. */
export interface BranchCheck {
  readonly repoId: string;
  readonly branch: string;
  /** The default branch as the remote holds it, when it has been read; absent at create. */
  readonly defaultBranch?: string | null;
  /** The config that binds for the repo, when a version of it is approved. */
  readonly config?: Config | undefined;
  /** The task whose own open pull request is not another owner: the task asking. */
  readonly exceptTaskId?: string | null;
}

/** The states a task is no longer live in: it is done, or the owner gave up on it. */
const DEAD_STATES = "('COMPLETED', 'CANCELLED')";

/** The pull request states a live pull request is not in. */
const DEAD_PULL_STATES = "('closed', 'merged', 'cancelled')";

/** The live task of this repo whose target is this branch, if there is one. */
function liveTaskTargeting(db: DatabaseSync, repoId: string, branch: string): string | null {
  const row = db
    .prepare(
      `SELECT key FROM tasks WHERE repo_id = ? AND target = ? AND state NOT IN ${DEAD_STATES} ORDER BY created_at, rowid LIMIT 1`,
    )
    .get(repoId, branch) as Record<string, unknown> | undefined;
  return row === undefined ? null : String(row['key']);
}

/** The live task whose open pull request is on this branch, if there is one. */
function liveTaskPublishing(db: DatabaseSync, repoId: string, branch: string, exceptTaskId: string | null): { key: string; number: number } | null {
  const row = db
    .prepare(
      `SELECT t.key AS key, p.number AS number
         FROM managed_prs p JOIN tasks t ON t.id = p.task_id
        WHERE p.repo_id = ? AND p.source = ? AND p.number IS NOT NULL AND p.state NOT IN ${DEAD_PULL_STATES}
          AND t.state NOT IN ${DEAD_STATES} AND t.id != ?
        ORDER BY p.number LIMIT 1`,
    )
    .get(repoId, branch, exceptTaskId ?? '') as Record<string, unknown> | undefined;
  return row === undefined ? null : { key: String(row['key']), number: Number(row['number']) };
}

/** The first rule whose target globs match this branch, or -1 when none does. */
function ruleTargeting(config: Config, branch: string): number {
  return config.rules.findIndex((rule) => rule.target.some((glob) => globMatches(glob, branch)));
}

/**
 * Whether a task may use this branch as its own, and why not when it may not.
 *
 * The answer names the first reason found, in the order an owner would fix them: the branch the
 * repo reads from, then the branch a live task merges into, then the branch a rule merges into,
 * then the branch another live task has published. Every one of them is read from the store or
 * the approved config; only the default branch comes from the remote, and only when a caller
 * that has read it says so.
 */
export function branchTaken(db: DatabaseSync, check: BranchCheck): BranchTaken | null {
  const name = db.prepare('SELECT gh_owner, gh_name FROM repos WHERE id = ?').get(check.repoId) as
    | Record<string, unknown>
    | undefined;
  const repoName = name === undefined ? 'this repo' : `${String(name['gh_owner'])}/${String(name['gh_name'])}`;

  if (check.defaultBranch !== null && check.defaultBranch !== undefined && check.defaultBranch === check.branch) {
    return {
      cause: `is the default branch of ${repoName}`,
      hint: 'A task works on a branch of its own and reaches the default branch through a pull request; name a branch of its own.',
    };
  }

  const targeting = liveTaskTargeting(db, check.repoId, check.branch);
  if (targeting !== null) {
    return {
      cause: `is the target of the live task ${targeting}`,
      hint: 'Work reaches that branch through a pull request; name a source branch of its own, or wait until that task is done.',
    };
  }

  if (check.config !== undefined) {
    const rule = ruleTargeting(check.config, check.branch);
    if (rule !== -1) {
      return {
        cause: `matches the target of rule ${String(rule + 1)} of the approved nova.yaml`,
        hint: 'Work reaches that branch through a pull request; name a source branch of its own.',
      };
    }
  }

  const publishing = liveTaskPublishing(db, check.repoId, check.branch, check.exceptTaskId ?? null);
  if (publishing !== null) {
    return {
      cause: `carries the open pull request ${String(publishing.number)} of the live task ${publishing.key}`,
      hint: 'A branch belongs to the live task whose pull request is on it; finish or cancel that task, or name a branch of its own.',
    };
  }

  return null;
}
