/**
 * The bare clone a repository's runs work in, and the refresh that fills it.
 *
 * Nova keeps one bare clone per repository under `clones/<repo-id>.git`, with the clone's URL
 * as `origin` and the owner's working copy as `local`. The owner's clone is only ever read
 * from — its config is read to learn which SSH command it uses, and it is the `local` remote a
 * submission is fetched from — so nothing here writes into it.
 *
 * Reaching `origin` uses the owner's credentials, so those calls go through the access layer
 * and its environment: no prompt, no askpass, batch-mode SSH. The commit a run asks for must
 * then be in the clone. A submission fetched from `local` put the head there, a fetch of
 * `origin` put the target tip there, and a commit that is in neither is reported rather than
 * looked for somewhere else.
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { internalError } from '../core/errors.ts';
import { remoteGitEnv } from '../github/access.ts';
import { runCommand } from '../process/command.ts';
import { removeTree } from './cleanup.ts';
import { gitCause, GIT_HARDENED_ARGS, GIT_TIMEOUT_MS, localGitEnv, runGit } from './git.ts';
import { bareClonePath, commitId } from './paths.ts';

interface CloneCall {
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

/** What making (or reusing) a bare clone needs. */
export interface BareCloneOptions extends CloneCall {
  readonly clonesDir: string;
  readonly repoId: string;
  /** The URL the clone was made from, which `origin` keeps. */
  readonly remoteUrl: string;
  /** The owner's working copy, which `local` keeps. */
  readonly localPath: string;
}

/** The bare clones that exist under `clones/`, for a start that has no database to ask. */
export function bareClones(clonesDir: string): readonly string[] {
  let entries;
  try {
    entries = readdirSync(clonesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.git'))
    .map((entry) => join(clonesDir, entry.name));
}

/** What a refresh needs. */
export interface RefreshOptions extends CloneCall {
  readonly clone: string;
  readonly localPath: string;
  readonly head: string;
  readonly targetTip: string;
}

/** Whether the path holds a bare repository nova may use. */
async function isBareRepository(path: string, options: CloneCall): Promise<boolean> {
  const result = await runGit(['rev-parse', '--is-bare-repository'], {
    cwd: path,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return result.failure === null && result.code === 0 && result.stdout.trim() === 'true';
}

/** The environment a call that reaches `origin` runs with: the owner's own credentials. */
async function remoteEnv(options: CloneCall & { readonly localPath: string }): Promise<NodeJS.ProcessEnv> {
  return remoteGitEnv(options.localPath, {
    env: options.env,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

/**
 * The bare clone of one repository, made if it is absent.
 *
 * A second call for the same repository returns the clone that exists, with the two settings a
 * run relies on put back if they are missing: the fetch refspec, and the owner's copy as
 * `local`. A folder that is not a bare repository at all is a clone that a crash cut in half,
 * so it is cleared away and made again; nothing in it can be trusted to be whole.
 */
export async function ensureBareClone(options: BareCloneOptions): Promise<string> {
  const path = bareClonePath(options.clonesDir, options.repoId);
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;

  if (existsSync(path)) {
    if (await isBareRepository(path, options)) {
      await configureClone(path, options);
      return path;
    }
    // A clone killed while it was being made is a folder of half-written files, not a clone:
    // it is cleared away and made again, because nothing in it is worth keeping.
    removeTree(path);
  }

  mkdirSync(options.clonesDir, { recursive: true, mode: 0o700 });
  const env = await remoteEnv(options);
  const cloned = await runCommand('git', [...GIT_HARDENED_ARGS, 'clone', '--bare', '--quiet', options.remoteUrl, path], {
    env,
    timeoutMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (cloned.failure !== null || cloned.code !== 0) {
    throw internalError(
      `nova could not clone ${options.remoteUrl}: ${gitCause(cloned)}`,
      'Check the repository access; the next run tries again.',
    );
  }

  await configureClone(path, options);
  return path;
}

/** The refspec a fetch of `origin` updates the clone's own branch heads with. */
const ORIGIN_FETCH = '+refs/heads/*:refs/heads/*';

/**
 * Makes a bare clone fit to work in.
 *
 * A bare clone from `git clone --bare` has no fetch refspec, so a plain `git fetch origin` would
 * ask for `HEAD` and fetch nothing; and a crash between the clone and the next step can leave
 * the owner's copy unnamed. Both are repaired here, once, so every later refresh is a plain
 * fetch.
 */
async function configureClone(path: string, options: BareCloneOptions): Promise<void> {
  const env = localGitEnv(options.env);
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const signal = options.signal === undefined ? {} : { signal: options.signal };

  const configured = await runGit(['config', '--replace-all', 'remote.origin.fetch', ORIGIN_FETCH], {
    cwd: path,
    env,
    timeoutMs,
    ...signal,
  });
  if (configured.failure !== null || configured.code !== 0) {
    throw internalError(
      `nova could not set the fetch refspec of ${path}: ${gitCause(configured)}`,
      'The state directory cannot be written; check its permissions.',
    );
  }

  const local = await runGit(['remote', 'get-url', 'local'], { cwd: path, env, timeoutMs, ...signal });
  if (local.code === 0 && local.stdout.trim() === options.localPath) return;

  await runGit(['remote', 'remove', 'local'], { cwd: path, env, timeoutMs, ...signal });
  const added = await runGit(['remote', 'add', 'local', options.localPath], { cwd: path, env, timeoutMs, ...signal });
  if (added.failure !== null || added.code !== 0) {
    throw internalError(
      `nova could not name ${options.localPath} as the local remote of ${path}: ${gitCause(added)}`,
      'The state directory cannot be written; check its permissions.',
    );
  }
}

/**
 * Fetches `origin` and proves the clone holds both commits the run is about.
 *
 * The head comes from a submission fetched into this clone, the target tip from parsing the
 * remote's branches, so a commit that is in neither is a damaged record, not something to go
 * looking for in the owner's clone.
 */
export async function refreshClone(options: RefreshOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const env = await remoteEnv(options);

  const fetched = await runCommand('git', [...GIT_HARDENED_ARGS, '-C', options.clone, 'fetch', '--prune', 'origin'], {
    env,
    timeoutMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (fetched.failure !== null || fetched.code !== 0) {
    throw internalError(
      `nova could not fetch ${options.clone}: ${gitCause(fetched)}`,
      'The repository access may be paused; the run is queued again once a fetch succeeds.',
    );
  }

  for (const commit of [commitId(options.head), commitId(options.targetTip)]) {
    const present = await runGit(['cat-file', '-e', `${commit}^{commit}`], {
      cwd: options.clone,
      env: localGitEnv(options.env),
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (present.failure !== null || present.code !== 0) {
      throw internalError(
        `the commit ${commit} is not in the clone ${options.clone}.`,
        'The run names a commit nobody fetched; the next submission of that branch replaces it.',
      );
    }
  }
}
