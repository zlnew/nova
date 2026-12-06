/**
 * Running git over a repository whose content is not trusted.
 *
 * A repository holds files, and git is asked to act on them: make a checkout, build a merge.
 * Nothing in those files may decide how that happens. So the calls that touch a checkout get
 * their own environment, in which no system or user config is read at all — a global
 * `core.fsmonitor`, `core.hooksPath` or `commit.gpgsign` cannot run a program, prompt for a
 * passphrase or hang the call — and the arguments turn off the second route to the same
 * programs: hooks, signing, the askpass and credential programs, submodule recursion, and the
 * user's attributes and excludes files. The clone's own config is read, because nova writes it
 * — and a check running in a linked worktree can write it too, so the clone layer resets it to
 * what nova writes before every phase, while the keys pinned here also hold for a write that
 * lands between that reset and the call.
 *
 * What that leaves is a limit no amount of pinning closes: a check of a verification running at
 * the same moment can write the clone between the reset and the call, and a value that is not
 * pinned then still applies. The pinned keys are the ones that make git run a program; a check
 * runs as the owner's user and can do anything that user can, which is outside what this layer
 * can prevent.
 *
 * The other half of the same problem is which *objects* git reads. A check can write a
 * replacement ref, a graft file, a commit-graph or a multi-pack-index into the clone, and each of
 * them makes git answer about one object with another one — a commit whose content it never
 * looked at, a parent it never had, a history that is cut somewhere else. So every call is told
 * to ignore all four, whether or not the reset before it had a chance to remove them.
 *
 * Calls that reach a remote are different, and are not run from here: they need the owner's
 * credentials, so they use the owner's own config (see the access layer).
 */
import { gitEnv } from '../github/access.ts';
import { runCommand, type CommandResult } from '../process/command.ts';

/** How long one git call may take; a large checkout or fetch needs more than a probe. */
export const GIT_TIMEOUT_MS = 120_000;

/**
 * The config every call carries, whatever the caller's config says.
 *
 * `core.hooksPath` points at nothing, so no hook of the repository or of a global config can
 * run; signing is off, so a merge commit never waits for a key; the askpass and credential
 * programs are emptied, so nothing can ask for input; and automatic maintenance is off, so a
 * call cannot start a repack of somebody else's clone.
 */
export const GIT_HARDENED_ARGS: readonly string[] = [
  // No replacement ref may stand in for an object, and the caches that would answer ancestry
  // questions instead of the commits themselves are not read at all.
  '--no-replace-objects',
  '-c',
  'core.commitGraph=false',
  '-c',
  'core.multiPackIndex=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.fsmonitor=false',
  // No attributes or excludes file of the user's: a check could plant one, and a tracked
  // `.gitattributes` is enough for an owner's own rules.
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.excludesFile=/dev/null',
  // A fetch or a checkout never reaches into submodules, whose URLs are code from the content.
  '-c',
  'fetch.recurseSubmodules=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'core.askPass=',
  '-c',
  'credential.interactive=never',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  // The graft file the environment names is read, and git advises against reading one at all:
  // eight lines of advice that are not an error and would be the first line of one.
  '-c',
  'advice.graftFileDeprecated=false',
];

/**
 * The environment a call needs so that no file can substitute an object for another: no
 * replacement ref is followed, and the graft file git would read is an empty one. A call that
 * builds its own environment from the owner's, rather than from `localGitEnv`, carries these
 * too.
 */
export const GIT_NO_SUBSTITUTES: Readonly<Record<string, string>> = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: '/dev/null',
};

/**
 * The environment of a call that works on a checkout.
 *
 * Only what git itself needs is copied, and no config outside the clone is read: an empty
 * global and system config, and no system config at all. The four environment variables the
 * machine's tooling expects are the same ones a check gets, so a tool that works inside a
 * check works here too. What a file in the clone could put in place of an object is left out
 * (`GIT_NO_SUBSTITUTES`): no replacement ref and no graft file decides what is read.
 */
export function localGitEnv(serviceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = gitEnv({
    PATH: serviceEnv['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    ...(serviceEnv['HOME'] === undefined ? {} : { HOME: serviceEnv['HOME'] }),
    ...(serviceEnv['LANG'] === undefined ? {} : { LANG: serviceEnv['LANG'] }),
    ...(serviceEnv['TMPDIR'] === undefined ? {} : { TMPDIR: serviceEnv['TMPDIR'] }),
  });
  return {
    ...base,
    ...GIT_NO_SUBSTITUTES,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

/** What one git call may be given. */
export interface GitOptions {
  readonly env: NodeJS.ProcessEnv;
  /** The repository, given as `-C`; omitted for a call that names paths itself. */
  readonly cwd?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
}

/** Runs git with the hardened arguments, in `cwd`. Never rejects on an exit code. */
export function runGit(args: readonly string[], options: GitOptions): Promise<CommandResult> {
  const prefix = options.cwd === undefined ? [] : ['-C', options.cwd];
  return runCommand('git', [...GIT_HARDENED_ARGS, ...prefix, ...args], {
    env: options.env,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

/** Advice git prints about itself, never the reason a call failed. */
const ADVICE = /^hint:/i;

/**
 * The first non-empty line of a git failure, for a cause kept to one line.
 *
 * A `hint:` line explains a deprecation or how to silence the advice; it says nothing about what
 * went wrong, so it is never the cause even when git printed it before the line that is.
 */
export function gitCause(result: CommandResult): string {
  if (result.failure !== null) return `git could not run: ${result.failure}`;
  for (const line of result.stderr.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '' && !ADVICE.test(trimmed)) return trimmed;
  }
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '' && !ADVICE.test(trimmed)) return trimmed;
  }
  return `git exited ${String(result.code)}`;
}
