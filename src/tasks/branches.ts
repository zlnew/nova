/**
 * Which branches a task may not use as its own.
 *
 * The repo's default branch is where everybody reads from, so a task's work never goes there
 * directly: it reaches it through a pull request like everything else. That branch is not recorded
 * in the store; it is known once the remote has been read, so it is checked wherever that read
 * happens.
 *
 * Beyond it, only the owner closes a branch. `protected_sources` in the approved `nova.yaml` lists
 * globs of branches no task may use as its source, and the list is empty unless the owner writes
 * one. Everything else is a branch a task may work on: a branch a rule merges into, a branch
 * another live task works on, and a branch a live task merges into are all named by tasks freely,
 * and several live tasks may share one source branch. What keeps two tasks on one branch from
 * overwriting each other is settled where the push happens, not here.
 *
 * Both callers — the create and the push — apply the same rule, so a refusal says which rule
 * closed the branch and how to resolve it.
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
}

/** The first glob of the config that protects this branch, if one does. */
function protectedGlob(config: Config, branch: string): string | undefined {
  return config.protected_sources.find((glob) => globMatches(glob, branch));
}

/**
 * Whether a task may use this branch as its own, and why not when it may not.
 *
 * The answer names the first reason found: the branch the repo reads from, then one the owner
 * protected. The default branch comes from the remote, and only when a caller that has read it
 * says so; the protected globs come from the approved config.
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

  if (check.config !== undefined) {
    const glob = protectedGlob(check.config, check.branch);
    if (glob !== undefined) {
      return {
        cause: `matches the protected source "${glob}" of the approved nova.yaml`,
        hint: 'The owner lists the branches no task may work on under protected_sources in nova.yaml; name a branch outside that list, or ask the owner to change it.',
      };
    }
  }

  return null;
}
