/**
 * Taking a run's checkout away, and taking away what a crash left.
 *
 * The worktree and its outputs are the one thing a run owns, and they must not outlive it: a
 * checkout that stays is disk nobody asked for, and the next run of the same pull request
 * would find the paths taken. So the checkout is removed whatever happened — a conflict, a
 * timeout, a check that filled a folder with read-only directories, even an error while the
 * evidence was being stored.
 *
 * A check writes into this folder as the owner's user, so it decides what is in there: a
 * symbolic link to a file nobody asked nova to touch, a folder it made its own entries
 * unwritable, a name with a newline in it. The remover looks at each entry without following a
 * link, removes the entry itself rather than what it names, and makes a folder writable before
 * emptying it, so nothing outside the run's folder is ever deleted.
 *
 * A crash cannot run any of that, so the same thing is done by name at start: a check group the
 * dead service left recorded is ended, a folder under `runs/` whose run is not running is
 * removed, and each clone is told to prune the worktrees it no longer has.
 */
import { chmodSync, existsSync, lstatSync, readdirSync, rmdirSync, unlinkSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { GIT_TIMEOUT_MS, localGitEnv, runGit } from './git.ts';
import { killRecordedGroups } from './groups.ts';
import { isUlid } from '../store/id.ts';

/**
 * Removes one folder and everything under it.
 *
 * Symbolic links are removed, never followed; a folder is made writable before it is emptied,
 * so a check that protected its own directories cannot keep them; and the whole walk uses an
 * explicit stack, so a deeply nested tree cannot overflow it.
 */
export function removeTree(root: string): void {
  const stack: { readonly path: string; readonly expanded: boolean }[] = [{ path: root, expanded: false }];
  // A folder that stays non-empty is given a few tries and then reported, never retried forever.
  const retries = new Map<string, number>();
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break;

    let stats;
    try {
      stats = lstatSync(item.path);
    } catch {
      // Already gone: something under it removed it, or it was never made.
      continue;
    }

    if (!stats.isDirectory()) {
      try {
        unlinkSync(item.path);
      } catch {
        // A file another process removed first is as gone as it needs to be.
      }
      continue;
    }

    if (item.expanded) {
      try {
        rmdirSync(item.path);
      } catch {
        // Not empty, because something was written after it was listed: list it once more.
        const attempts = (retries.get(item.path) ?? 0) + 1;
        if (attempts > 3) {
          throw new Error(`${item.path} could not be removed: something keeps writing into it`);
        }
        retries.set(item.path, attempts);
        stack.push({ path: item.path, expanded: false });
      }
      continue;
    }

    try {
      chmodSync(item.path, 0o700);
    } catch {
      // A folder that cannot be opened will fail below, which the caller reports.
    }
    stack.push({ path: item.path, expanded: true });
    let entries: string[] = [];
    try {
      entries = readdirSync(item.path);
    } catch {
      entries = [];
    }
    for (const entry of entries) stack.push({ path: join(item.path, entry), expanded: false });
  }
}

export interface RunCleanupOptions {
  readonly runDir: string;
  readonly worktree: string;
  readonly clone: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface CleanupResult {
  readonly removed: boolean;
  /** Why the folder is still there, or null. */
  readonly cause: string | null;
}

/** Removes a run's worktree and folder. Best effort: it reports what is left, never throws. */
export async function removeRun(options: RunCleanupOptions): Promise<CleanupResult> {
  let cause: string | null = null;
  if (options.clone !== '') {
    const timeoutMs = options.timeoutMs ?? 30_000;
    // A worktree remove that fails (a folder a check made unwritable, or one already emptied)
    // leaves git's own bookkeeping behind; the prune after the folder is gone clears it.
    await runGit(['worktree', 'remove', '--force', options.worktree], {
      cwd: options.clone,
      env: localGitEnv(options.env),
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  try {
    removeTree(options.runDir);
  } catch (error) {
    cause = error instanceof Error ? error.message : String(error);
  }

  if (options.clone !== '' && existsSync(options.clone)) {
    await runGit(['worktree', 'prune'], {
      cwd: options.clone,
      env: localGitEnv(options.env),
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  const removed = !existsSync(options.runDir);
  return { removed, cause: removed ? null : (cause ?? `${options.runDir} is still there`) };
}

export interface RecoveryOptions {
  /** The state directory's `runs/`. */
  readonly runsDir: string;
  /** The runs the service is working on; their folders stay. */
  readonly live: ReadonlySet<string>;
  /** The bare clones whose worktrees are pruned. */
  readonly clones: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  /** Called for each folder that could not be removed; the folders after it are still removed. */
  readonly onFailure?: ((runId: string, cause: string) => void) | undefined;
  /** Called for each run whose still-running check groups were ended before its folder went. */
  readonly onGroupsEnded?: ((runId: string, groups: readonly number[]) => void) | undefined;
}

/**
 * At start: removes what a crash left under `runs/` and prunes the worktrees of the clones.
 *
 * A folder whose name is not a run id, or which is a link, is left alone: it was not made by a
 * run, and deleting something this code cannot explain is not recovery. A folder that cannot
 * be removed is reported through `onFailure` and the walk goes on, because one state directory
 * entry that refuses to go must not keep the service from starting.
 */
export async function recoverRuns(options: RecoveryOptions): Promise<readonly string[]> {
  const removed: string[] = [];
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(options.runsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (options.live.has(entry.name)) continue;
    // A run is named by its ULID; anything else in this folder was not put there by a run.
    if (!isUlid(entry.name)) continue;
    const path = join(options.runsDir, entry.name);
    try {
      // A crash runs no cleanup, so a check of this run may still be going; it is ended before
      // the folder that records it is taken away, and before any run is queued again.
      const groups = await killRecordedGroups(path);
      if (groups.length > 0) options.onGroupsEnded?.(entry.name, groups);
      removeTree(path);
    } catch (error) {
      options.onFailure?.(entry.name, error instanceof Error ? error.message : String(error));
      continue;
    }
    if (existsSync(path)) {
      options.onFailure?.(entry.name, `${path} is still there`);
      continue;
    }
    removed.push(entry.name);
  }

  for (const clone of options.clones) {
    if (!existsSync(clone)) continue;
    await runGit(['worktree', 'prune'], {
      cwd: clone,
      env: localGitEnv(options.env),
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  return removed;
}
