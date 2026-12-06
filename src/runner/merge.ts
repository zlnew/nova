/**
 * The fresh checkout and the merge result a run verifies.
 *
 * A run verifies what would land, not what was submitted: a detached worktree of the head, and
 * — when the target has moved on — a merge commit of the head and the target tip, made by
 * Nova, with the head as first parent. That is the shape GitHub's own "update branch" gives, so
 * the tree a run judges is the tree a merge would land.
 *
 * The worktree is a checkout of somebody's content, so every call here runs with the hardened
 * environment of the git layer: no hook, no signing, no program a global config could name.
 * When the head already contains the target tip, no merge is made at all and the head itself
 * is the merge result. A head that shares no commit with the target is not merged either: it
 * comes back as an `unrelated` outcome, which is a verdict about the change, not a failure.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GIT_TIMEOUT_MS, gitCause, localGitEnv, runGit } from './git.ts';
import type { CommandResult } from '../process/command.ts';
import type { MergeOutcome } from './types.ts';

/** The commit a merge commit is made by. */
export const NOVA_NAME = 'Nova';
export const NOVA_EMAIL = 'nova@localhost';

export interface CheckoutOptions {
  readonly clone: string;
  readonly worktree: string;
  readonly head: string;
  readonly targetTip: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface CheckoutResult {
  /** The merge result, or the conflicts; null when the checkout itself failed. */
  readonly outcome: MergeOutcome | null;
  readonly failure: string | null;
}

/** Runs one git call for this checkout and reports why it failed, or null when it worked. */
async function step(
  options: CheckoutOptions,
  cwd: string,
  args: readonly string[],
): Promise<string | null> {
  const result = await runGit(args, {
    cwd,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.failure !== null) return gitCause(result);
  if (result.code !== 0) return gitCause(result);
  return null;
}

/**
 * Checks out `head` detached and builds the merge result.
 *
 * A failure to create the checkout or to run git is returned as a cause, because a damaged
 * clone or a full disk is not a verdict about the change: the caller records an undecided run.
 * A conflict is a verdict, and comes back with its paths.
 */
export async function checkoutAndMerge(options: CheckoutOptions): Promise<CheckoutResult> {
  const created = await step(options, options.clone, ['worktree', 'add', '--detach', '--quiet', options.worktree, options.head]);
  if (created !== null) return { outcome: null, failure: `the checkout could not be made: ${created}` };

  const ancestor = await runGit(['merge-base', '--is-ancestor', options.targetTip, options.head], {
    cwd: options.worktree,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (ancestor.failure !== null) return { outcome: null, failure: `git could not run: ${ancestor.failure}` };
  // 0: the head already holds the target tip. 1: it does not, so the two are merged.
  if (ancestor.code !== 0 && ancestor.code !== 1) {
    return { outcome: null, failure: `the head and the target tip could not be compared: ${gitCause(ancestor)}` };
  }

  if (ancestor.code === 0) {
    const tree = await revParse(options, options.head, '^{tree}');
    return tree.ok ? { outcome: { kind: 'head', commit: options.head, tree: tree.value }, failure: null } : { outcome: null, failure: tree.cause };
  }

  // The head does not hold the target tip, so the two are merged. A history the target does not
  // share at all cannot be merged into it, and that is a judgement about the change rather than
  // a failure of the runner: it is asked for before the merge, not read out of what git says.
  const base = await ask(options, options.worktree, ['merge-base', options.targetTip, options.head]);
  if (base.failure !== null) return { outcome: null, failure: `git could not run: ${base.failure}` };
  if (base.code === 0) return merge(options);
  if (base.code !== 1) {
    return { outcome: null, failure: `the head and the target tip could not be compared: ${gitCause(base)}` };
  }

  // Exit 1 is no common commit, unless one of the two histories is cut short: there a parent
  // that was never fetched hides whatever lay beyond it. Only whole histories decide, and a cut
  // somewhere neither of them reaches changes nothing.
  const cut = await historyCut(options);
  if (cut.failure !== null) return { outcome: null, failure: cut.failure };
  if (cut.cut) {
    return {
      outcome: null,
      failure: 'the head and the target tip share no commit, and a shallow clone cannot tell a history it never fetched from one that does not exist',
    };
  }

  return { outcome: { kind: 'unrelated' }, failure: null };
}

/**
 * True when the history of the head or of the target tip stops at a boundary of a shallow
 * clone: git lists such a commit among the roots, and the clone's `shallow` file names it.
 */
async function historyCut(
  options: CheckoutOptions,
): Promise<{ readonly cut: boolean; readonly failure: null } | { readonly cut: false; readonly failure: string }> {
  const unreadable = (cause: string) => ({ cut: false, failure: `the history could not be read: ${cause}` }) as const;

  const path = await ask(options, options.worktree, ['rev-parse', '--git-path', 'shallow']);
  if (path.failure !== null) return unreadable(path.failure);
  if (path.code !== 0) return unreadable(gitCause(path));
  let boundaries: Set<string>;
  try {
    boundaries = new Set(readFileSync(resolve(options.worktree, path.stdout.trim()), 'utf8').split('\n').filter((line) => line !== ''));
  } catch (error) {
    // No such file is a whole clone; anything else leaves the question open.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { cut: false, failure: null };
    return unreadable((error as Error).message);
  }

  const roots = await ask(options, options.worktree, ['rev-list', '--max-parents=0', options.targetTip, options.head]);
  if (roots.failure !== null) return unreadable(roots.failure);
  if (roots.code !== 0) return unreadable(gitCause(roots));
  return { cut: roots.stdout.split('\n').some((root) => boundaries.has(root)), failure: null };
}

/** Runs one git call in the checkout and hands back its result, whatever its exit code. */
async function ask(options: CheckoutOptions, cwd: string, args: readonly string[]): Promise<CommandResult> {
  return runGit(args, {
    cwd,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

/** Makes the merge commit, or reports what stopped it. */
async function merge(options: CheckoutOptions): Promise<CheckoutResult> {
  const identity: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: NOVA_NAME,
    GIT_AUTHOR_EMAIL: NOVA_EMAIL,
    GIT_COMMITTER_NAME: NOVA_NAME,
    GIT_COMMITTER_EMAIL: NOVA_EMAIL,
  };
  const merged = await runGit(
    [
      '-c',
      `user.name=${NOVA_NAME}`,
      '-c',
      `user.email=${NOVA_EMAIL}`,
      'merge',
      '--no-ff',
      '--no-edit',
      options.targetTip,
    ],
    {
      cwd: options.worktree,
      env: { ...localGitEnv(options.env), ...identity },
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  if (merged.failure !== null) return { outcome: null, failure: `the merge could not run: ${merged.failure}` };

  if (merged.code !== 0) {
    const conflicts = await unmergedPaths(options);
    if (conflicts === null) return { outcome: null, failure: `the merge failed: ${gitCause(merged)}` };
    if (conflicts.length === 0) return { outcome: null, failure: `the merge failed: ${gitCause(merged)}` };
    return { outcome: { kind: 'conflict', paths: conflicts }, failure: null };
  }

  const commit = await revParse(options, 'HEAD');
  if (!commit.ok) return { outcome: null, failure: commit.cause };
  const tree = await revParse(options, 'HEAD', '^{tree}');
  if (!tree.ok) return { outcome: null, failure: tree.cause };
  const parentLine = await runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], {
    cwd: options.worktree,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (parentLine.failure !== null || parentLine.code !== 0) {
    return { outcome: null, failure: `the merge result could not be read back: ${gitCause(parentLine)}` };
  }
  const [, first, second] = parentLine.stdout.trim().split(/\s+/);
  if (first !== options.head || second !== options.targetTip) {
    return {
      outcome: null,
      failure: `the merge result ${commit.value} has parents ${String(first)} and ${String(second)}, not the head and the target tip`,
    };
  }
  return { outcome: { kind: 'merged', commit: commit.value, tree: tree.value, parents: [options.head, options.targetTip] }, failure: null };
}

/** The paths a merge left unmerged, NUL-separated so a space or a newline in a name is one name. */
async function unmergedPaths(options: CheckoutOptions): Promise<readonly string[] | null> {
  const result = await runGit(['diff', '--name-only', '-z', '--diff-filter=U'], {
    cwd: options.worktree,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBytes: 8 * 1024 * 1024,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.failure !== null || result.code !== 0) return null;
  const seen = new Set<string>();
  for (const name of result.stdout.split('\0')) if (name !== '') seen.add(name);
  return [...seen];
}

type RevParse = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly cause: string };

/** One revision read from the checkout. */
async function revParse(options: CheckoutOptions, revision: string, suffix = ''): Promise<RevParse> {
  const result = await runGit(['rev-parse', '--verify', `${revision}${suffix}`], {
    cwd: options.worktree,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.failure !== null || result.code !== 0) {
    return { ok: false, cause: `the checkout could not be read back: ${gitCause(result)}` };
  }
  return { ok: true, value: result.stdout.trim() };
}
