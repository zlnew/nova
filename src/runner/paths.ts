/**
 * The paths one run owns, built from validated ids.
 *
 * Everything a run makes lives under `runs/<run-id>`: the checkout at `wt` and the folder a
 * check writes its report into at `out`. The ids arrive from the database and end up as
 * folder names, so each one is checked against the shape it must have before a path is built
 * — a name that could climb out of the state directory, or one holding a separator, never
 * becomes a path at all.
 */
import { join } from 'node:path';
import { internalError } from '../core/errors.ts';
import { GROUPS_DIR } from './groups.ts';

/** An id used as a folder name: letters, digits, `-` and `_`, and it may not start with a dot. */
const PATH_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;

/** A check name, as the config grammar allows it. */
const CHECK_NAME = /^[a-z][a-z0-9-]{0,63}$/;

/** A commit id: a full sha1, or a full sha256 where a repository uses one. */
const COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** The id as a folder name, or a refusal that no path is built from it. */
export function pathId(value: unknown, what: string): string {
  if (typeof value !== 'string' || !PATH_ID.test(value)) {
    throw internalError(
      `"${String(value)}" is not an id, so no path is built from it.`,
      `A ${what} is a short name of letters, digits, "-" and "_"; the record that holds this one is damaged.`,
    );
  }
  return value;
}

/** A check name as a path component, or a refusal. */
export function checkName(value: string): string {
  if (!CHECK_NAME.test(value)) {
    throw internalError(
      `"${value}" is not a check name, so no report path is built from it.`,
      'A check name is a lowercase slug; the approved config that names it is damaged.',
    );
  }
  return value;
}

/** A commit id, or a refusal: it is never allowed to look like a git option or a ref name. */
export function commitId(value: unknown): string {
  if (typeof value !== 'string' || !COMMIT_ID.test(value)) {
    throw internalError(
      `"${String(value)}" is not a commit id.`,
      'A run names its head and target tip by full sha; the record that holds this one is damaged.',
    );
  }
  return value;
}

/** Where one run's files live. */
export interface RunPaths {
  /** The run's own folder, holding the checkout, the check outputs and the group records. */
  readonly dir: string;
  /** The detached worktree holding the merge result. */
  readonly worktree: string;
  /** The folder the checks write into. */
  readonly out: string;
  /** The record of each check's process group, so a crash cannot leave one running. */
  readonly groups: string;
  /** Where one check's report is expected. */
  report(check: string): string;
}

/** The paths of the run `runId`, under the state directory's `runs/`. */
export function runPaths(runsDir: string, runId: unknown): RunPaths {
  const id = pathId(runId, 'run id');
  const dir = join(runsDir, id);
  const out = join(dir, 'out');
  return {
    dir,
    worktree: join(dir, 'wt'),
    out,
    groups: join(dir, GROUPS_DIR),
    report: (check: string) => join(out, checkName(check)),
  };
}

/** The bare clone of a repository: one per registered repo, named after it. */
export function bareClonePath(clonesDir: string, repoId: unknown): string {
  return join(clonesDir, `${pathId(repoId, 'repo id')}.git`);
}
