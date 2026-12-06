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
 * A branch a live task works on belongs to that task. Its open pull request is on it, and the
 * verification the owner is reading is about the head that pull request holds: a second task
 * writing there would change what is being verified, end up sharing the pull request of the
 * first, and could overwrite a commit the first task already pushed. While that task is live —
 * not COMPLETED, not CANCELLED — the branch is taken. A create refuses it on the strength of the
 * task alone, so a second task cannot start on it at all; a push asks whether that task has
 * already used the branch, which it has as soon as a push is recorded or a pull request row
 * exists, because a create is not the only way a row comes to exist, and two workers can meet.
 * Once the task is done, the branch is free again for a second attempt.
 *
 * The same branch may not be a task's target while it is a live task's source. A pull request
 * that merges into it would land the work of one task on the branch of another, and that task's
 * own next push would be refused every cycle after; the branch is a place to land again once the
 * task on it is done.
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
  /**
   * The step asking. A create refuses a branch another live task merely names as its source; a
   * push refuses one another live task has already pushed to or opened a pull request for.
   */
  readonly step: 'create' | 'push';
}

/** The states a task is no longer live in: it is done, or the owner gave up on it. */
const DEAD_STATES = "('COMPLETED', 'CANCELLED')";

/** The live task of this repo whose target is this branch, if there is one. */
function liveTaskTargeting(db: DatabaseSync, repoId: string, branch: string): string | null {
  const row = db
    .prepare(
      `SELECT key FROM tasks WHERE repo_id = ? AND target = ? AND state NOT IN ${DEAD_STATES} ORDER BY created_at, rowid LIMIT 1`,
    )
    .get(repoId, branch) as Record<string, unknown> | undefined;
  return row === undefined ? null : String(row['key']);
}

/** Another live task of this repo whose source branch is this one, and what it has done there. */
interface BranchUser {
  readonly key: string;
  /** A push Nova attempted for the branch, whatever became of it. */
  readonly pushed: boolean;
  /** A pull request row of that task, whether or not it ever got a number. */
  readonly pulled: boolean;
  /** The pull request's number, when it has one. */
  readonly number: number | null;
}

/**
 * The other live task that works on this branch, with what it has already done there.
 *
 * A pull request row exists from the moment a run is claimed, before GitHub has answered for it,
 * and a push row exists from the moment a push is attempted, whatever its answer: either one says
 * the task has taken the branch. A number is only worth reporting, never the test, because a
 * pull request GitHub refused to open leaves the row without one.
 */
function liveTaskOn(db: DatabaseSync, repoId: string, branch: string, exceptTaskId: string | null): BranchUser | null {
  const row = db
    .prepare(
      `SELECT t.key AS key,
              (SELECT MAX(p.number) FROM managed_prs p WHERE p.task_id = t.id) AS number,
              EXISTS (SELECT 1 FROM managed_prs p WHERE p.task_id = t.id) AS pulled,
              EXISTS (SELECT 1 FROM pushes u WHERE u.repo_id = t.repo_id AND u.branch = t.source) AS pushed
         FROM tasks t
        WHERE t.repo_id = ? AND t.source = ? AND t.state NOT IN ${DEAD_STATES} AND t.id != ?
        ORDER BY t.created_at, t.rowid LIMIT 1`,
    )
    .get(repoId, branch, exceptTaskId ?? '') as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    key: String(row['key']),
    pushed: Number(row['pushed'] ?? 0) === 1,
    pulled: Number(row['pulled'] ?? 0) === 1,
    number: row['number'] === null || row['number'] === undefined ? null : Number(row['number']),
  };
}

/** The refusal for a branch another live task works on, saying how far that task has got with it. */
function branchUserRefusal(user: BranchUser): BranchTaken {
  const reached =
    user.number !== null
      ? `, which has its pull request ${String(user.number)}`
      : user.pushed
        ? ', which nova has already pushed to'
        : user.pulled
          ? ', which has a pull request of its own'
          : '';
  return {
    cause: `is the source branch of the live task ${user.key}${reached}`,
    hint: 'A branch belongs to the one live task that works on it; finish or cancel that task, or name a branch of its own.',
  };
}

/**
 * Whether this branch is the source of another live task of the repo, and why nothing may merge
 * into it then.
 *
 * A task's work lives on its own source branch until it lands. A pull request into that branch
 * would put two tasks' work in one place, and the task that works there would find its next push
 * refused for as long as the other one is live.
 */
export function targetTaken(db: DatabaseSync, repoId: string, branch: string): BranchTaken | null {
  const row = db
    .prepare(`SELECT key FROM tasks WHERE repo_id = ? AND source = ? AND state NOT IN ${DEAD_STATES} ORDER BY created_at, rowid LIMIT 1`)
    .get(repoId, branch) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    cause: `is the source branch of the live task ${String(row['key'])}`,
    hint: 'Work merges into a branch that outlives it; name the branch that task merges into, or wait until that task is done.',
  };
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
 * then the branch another live task works on. Every one of them is read from the store or the
 * approved config; only the default branch comes from the remote, and only when a caller that
 * has read it says so.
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

  const user = liveTaskOn(db, check.repoId, check.branch, check.exceptTaskId ?? null);
  if (user === null) return null;
  // A create refuses on the name alone; a push needs the branch to have been used, so a row
  // written another way can still publish a branch nobody else has touched. Both ask before any
  // ref moves.
  if (check.step === 'push' && !user.pushed && !user.pulled) return null;
  return branchUserRefusal(user);
}
