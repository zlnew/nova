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
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { internalError } from '../core/errors.ts';
import { remoteGitEnv } from '../github/access.ts';
import { runCommand, type CommandResult } from '../process/command.ts';
import { removeTree } from './cleanup.ts';
import { gitCause, GIT_HARDENED_ARGS, GIT_NO_SUBSTITUTES, GIT_TIMEOUT_MS, localGitEnv, runGit } from './git.ts';
import { bareClonePath, commitId, pathId } from './paths.ts';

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
  /**
   * Where an absent clone takes its objects from. `origin` reaches the remote with the owner's
   * credentials; `local` copies the owner's working copy, so a submission can be fetched before
   * anything has reached the remote. Defaults to `origin`.
   */
  readonly seed?: 'origin' | 'local' | undefined;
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

/** The prefix every folder a clone is built in carries, under `clones/`. */
const TEMP_PREFIX = '.nova-clone-';

/**
 * The folder a clone is built in before it is moved under the name it is read by.
 *
 * It sits beside that name, in the same folder, so moving it into place is one rename that
 * cannot be seen half done. Its name holds a dot, which a repository id cannot, and it ends in
 * neither `.git` nor an id, so nothing that lists `clones/` for clones takes it for one; the
 * process id and a random tail say who is building it, so a sweep can tell a build a crash left
 * from one still running.
 */
export function cloneTempPath(clonesDir: string, repoId: string, owner: number = process.pid): string {
  const id = pathId(repoId, 'repo id');
  return join(clonesDir, `${TEMP_PREFIX}${id}.${owner}-${randomBytes(4).toString('hex')}`);
}

/** A clone as nova knows it: what nova itself writes into it, and nothing else. */
export interface CloneRestoreOptions extends CloneCall {
  readonly clone: string;
  /** The URL `origin` must point at. */
  readonly remoteUrl: string;
  /** The owner's working copy `local` must point at. */
  readonly localPath: string;
}

/**
 * The settings that say how a clone stores its objects and refs, with the values git gives
 * them. Anything else under `extensions` is not carried over: a check can write the config, and
 * some of those settings change what git reads or where it reads it from.
 */
const FORMAT_SETTINGS: ReadonlyArray<readonly [string, RegExp]> = [
  ['extensions.objectformat', /^(sha1|sha256)$/],
  ['extensions.refstorage', /^(files|reftable)$/],
];

/** The format settings a clone's config holds now, read before the config is replaced. */
async function cloneFormat(
  config: string,
  call: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<ReadonlyArray<readonly [string, string]>> {
  try {
    // Only a plain file is read: anything else under that name is not a config.
    if (!lstatSync(config).isFile()) return [];
  } catch {
    return [];
  }
  const found: Array<readonly [string, string]> = [];
  for (const [key, allowed] of FORMAT_SETTINGS) {
    const result = await runGit(['config', '--file', config, '--get', key], call);
    if (result.failure !== null) {
      // The read never answered. Writing a config without the format would leave the clone
      // unreadable, so nothing is changed and the phase fails.
      throw internalError(
        `nova could not check the clone config ${config} for its format: ${result.failure}`,
        'Nothing was changed; the next run reads it again.',
      );
    }
    const value = result.stdout.trim();
    if (result.code === 0 && allowed.test(value)) found.push([key, value]);
  }
  return found;
}

/**
 * Puts a clone back to exactly what nova writes into it.
 *
 * A run's checkout is a linked worktree, so the check running in it can reach the clone: it can
 * write the clone's config (a smudge filter, a merge driver, a different `origin` URL or fetch
 * program), repository-local `info/attributes`, hooks, and an alternates file. Any of those
 * would make nova's own next fetch, checkout or merge run somebody's program or read somebody's
 * objects. So before each phase nova wipes them: the config file is replaced by the settings
 * nova relies on — the two remotes with their refspecs, and the object and ref format the clone
 * was made with, without which git cannot read it — `hooks/` and `info/` are removed, and with
 * them the files that decide *which object git reads* rather than how it runs:
 *
 * - `objects/info/` holds alternate object stores and the commit-graph, so an object could be
 *   read from somewhere else or a commit's parents taken from a file;
 * - `objects/pack/multi-pack-index` and the `.graph`, `.rev` and `.bitmap` files beside a pack
 *   are caches of the same kind, and a forged one answers about a different object or history;
 * - `shallow` decides which commits count as the roots of a history;
 * - `refs/replace/` maps one object onto another, loose or packed, so every replacement ref is
 *   deleted, not only the ones in a folder;
 * - `config.worktree` holds settings that only an `extensions.worktreeConfig` key would make git
 *   read, and both go with the rest of the config.
 *
 * The dangerous keys are also pinned on the command line (see the git layer), which covers what
 * a concurrent check could write between this reset and the call — the remaining limit, which no
 * reset can close without a sweeper.
 *
 * A reset that cannot be written fails the phase: a clone whose config is unknown is not used.
 */
export async function restoreClone(options: CloneRestoreOptions): Promise<void> {
  const env = localGitEnv(options.env);
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const signal = options.signal === undefined ? {} : { signal: options.signal };

  const config = join(options.clone, 'config');
  const format = await cloneFormat(config, { env, timeoutMs, ...signal });

  removeTree(join(options.clone, 'hooks'));
  removeTree(join(options.clone, 'info'));
  removeTree(join(options.clone, 'objects', 'info'));
  removeTree(join(options.clone, 'shallow'));
  removeTree(join(options.clone, 'config.worktree'));
  removeTree(join(options.clone, 'objects', 'pack', 'multi-pack-index'));
  removeTree(join(options.clone, 'objects', 'pack', 'multi-pack-index.d'));
  removePackCaches(join(options.clone, 'objects', 'pack'));

  // The new config is built beside the old one and renamed over it only when it is complete,
  // so a write that fails leaves the clone as it was rather than a clone with no settings.
  const built = `${config}.nova-tmp`;
  removeTree(built);
  writeFileSync(built, '', { mode: 0o600 });

  const write = async (args: readonly string[]): Promise<void> => {
    const result = await runGit(['config', '--file', built, ...args], { env, timeoutMs, ...signal });
    if (result.failure !== null || result.code !== 0) {
      removeTree(built);
      throw internalError(
        `nova could not put the config of ${options.clone} back: ${gitCause(result)}`,
        'The clone is left as it was and the run fails; nothing is read through it.',
      );
    }
  };
  try {
    if (format.length > 0) await write(['core.repositoryformatversion', '1']);
    for (const [key, value] of format) await write([key, value]);
    await write(['core.bare', 'true']);
    await write(['remote.origin.url', options.remoteUrl]);
    await write(['--replace-all', 'remote.origin.fetch', ORIGIN_FETCH]);
    await write(['remote.local.url', options.localPath]);
    await write(['--replace-all', 'remote.local.fetch', LOCAL_FETCH]);
    // A config that is a link or a folder is not a config nova can replace in one rename.
    try {
      if (!lstatSync(config).isFile()) removeTree(config);
    } catch {
      // Absent, so the rename below creates it.
    }
    renameSync(built, config);
  } catch (error) {
    removeTree(built);
    throw error;
  }

  await removeReplaceRefs(options.clone, { env, timeoutMs, ...signal });
}

/**
 * The pack caches beside the packs: a commit-graph, a reverse index and a bitmap.
 *
 * None of them is needed to read a pack, and each is written by a check as easily as by git, so
 * they are removed rather than trusted: a graph answers what a commit's parents are, and a
 * bitmap which objects are present.
 */
function removePackCaches(packDir: string): void {
  let entries;
  try {
    entries = readdirSync(packDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() || !/\.(?:graph|rev|bitmap)$/.test(entry.name)) continue;
    removeTree(join(packDir, entry.name));
  }
}

/**
 * Deletes every replacement ref the clone holds, loose or packed.
 *
 * A replacement ref makes git answer about one object with another one entirely: a commit whose
 * tree, parents and content it never read. They live in `refs/replace/` or in `packed-refs`, so
 * the folder is not enough — what git lists is deleted, whichever file it is kept in. A listing
 * that cannot be read fails the phase, because a clone whose refs are unknown is not used.
 */
async function removeReplaceRefs(
  clone: string,
  call: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<void> {
  // The remains of a clone a crash cut in half is not a repository yet, and holds no ref git
  // would read; the probe after this reset decides whether it is kept at all.
  if (!holdsRefs(clone)) return;
  const listed = await runGit(['for-each-ref', '--format=%(refname)', 'refs/replace/'], { cwd: clone, ...call });
  if (listed.failure !== null || listed.code !== 0) {
    throw internalError(
      `nova could not read the refs of ${clone}: ${gitCause(listed)}`,
      'Nothing was read through the clone; the next run reads it again.',
    );
  }
  const names = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => name !== '');
  for (const name of names) {
    const removed = await runGit(['update-ref', '--no-deref', '-d', name], { cwd: clone, ...call });
    if (removed.failure !== null || removed.code !== 0) {
      throw internalError(
        `nova could not delete the ref ${name} of ${clone}: ${gitCause(removed)}`,
        'Nothing was read through the clone; the next run reads it again.',
      );
    }
  }
  removeTree(join(clone, 'refs', 'replace'));
}

/**
 * Whether the folder has the parts git reads a ref out of: a HEAD, an object store, and the ref
 * store itself — the folder of loose refs, or the one a reftable repository keeps them in.
 *
 * A folder that has only some of them is the remains of a clone, not a repository: asking git
 * about its refs there fails, and there is nothing to delete either.
 */
function holdsRefs(clone: string): boolean {
  const file = (path: string): boolean => {
    try {
      return lstatSync(path).isFile();
    } catch {
      return false;
    }
  };
  const folder = (path: string): boolean => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  return (
    file(join(clone, 'HEAD')) &&
    folder(join(clone, 'objects')) &&
    (folder(join(clone, 'refs')) || folder(join(clone, 'reftable')))
  );
}

/** What a refresh needs. */
export interface RefreshOptions extends CloneCall {
  readonly clone: string;
  readonly localPath: string;
  readonly head: string;
  /** The target tip the run was queued for; absent when the run reads it from `origin`. */
  readonly targetTip?: string | undefined;
}

/** Whether the path is a folder, without following a link at it. */
function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** What a probe of an existing folder is allowed to conclude. */
type CloneProbe =
  /** The folder is a bare repository nova may use. */
  | { readonly state: 'bare' }
  /** git ran and answered: this is not a bare repository, so it is not one of ours. */
  | { readonly state: 'not-bare' }
  /** git never finished — stopped, timed out or could not start — so nothing is known. */
  | { readonly state: 'unknown'; readonly cause: string };

/**
 * Asks git whether the folder is a bare repository, and tells "no" apart from "no answer".
 *
 * The difference decides whether the folder is deleted: a cancelled or timed-out probe knows
 * nothing about what is in it, and a stop that happens while a run waits for a clone must not
 * take that clone — with the submissions fetched into it and the objects under other runs'
 * worktrees — with it.
 */
async function probeClone(path: string, options: CloneCall): Promise<CloneProbe> {
  const result = await runGit(['rev-parse', '--is-bare-repository'], {
    cwd: path,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.failure !== null) return { state: 'unknown', cause: result.failure };
  return { state: result.code === 0 && result.stdout.trim() === 'true' ? 'bare' : 'not-bare' };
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
 * A second call for the same repository puts back everything nova writes into a clone — the
 * config, and no hooks or repository-local attributes at all — and then asks git whether what
 * is there is a bare repository. Only a definite "no" is answered by clearing the folder away
 * and cloning again, because that is the remains of a clone a crash cut in half. A probe that
 * was stopped or timed out answers nothing, so the folder stays as it is and the run fails.
 *
 * A clone is never made under the name it is read by. It is made in a folder of its own and
 * moved into place by one rename once its config names the remote, so no caller, and no watch
 * reading beside it, ever finds a clone whose `origin` is the owner's working copy: what a
 * submission fetched there would be read back as a branch the remote has.
 */
export async function ensureBareClone(options: BareCloneOptions): Promise<string> {
  const path = bareClonePath(options.clonesDir, options.repoId);
  // Two passes, because a pass that loses the race to name the clone leaves the winner's clone
  // there to be read, and nothing else does: a second pass reads it and returns it.
  for (let pass = 0; pass < 2; pass += 1) {
    if (await reuseClone(path, options)) return path;
    if (await makeClone(path, options)) return path;
  }
  throw internalError(
    `nova could not make the clone ${path} in two attempts.`,
    'Another caller keeps taking the name; the next run tries again.',
  );
}

/**
 * Whether the clone under `path` can be used, putting it back to what nova writes into one first.
 *
 * A folder under the name is put back to what nova writes into a clone and then probed; only a
 * definite "no" is answered by clearing it away — the remains of a clone a crash cut in half —
 * and by saying there is nothing here to use.
 */
async function reuseClone(path: string, options: BareCloneOptions): Promise<boolean> {
  if (!existsSync(path)) return false;
  if (!isFolder(path)) {
    // A clone is a folder. A file or a link under its name is not one of ours, and nothing in
    // it is worth keeping; the link is removed, never followed.
    removeTree(path);
    return false;
  }

  await restoreClone({
    clone: path,
    remoteUrl: options.remoteUrl,
    localPath: options.localPath,
    env: options.env,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const probe = await probeClone(path, options);
  if (probe.state === 'unknown') {
    throw internalError(
      `nova could not check the clone ${path}: ${probe.cause}`,
      'Nothing was removed; the next run checks it again.',
    );
  }
  if (probe.state === 'bare') {
    await configureClone(path, options);
    return true;
  }
  // Half a clone, left by a crash: nothing in it is worth keeping, so it is made again.
  removeTree(path);
  return false;
}

/**
 * Builds a clone beside its name and moves it into place, and says whether this call is the one
 * that did.
 *
 * The clone is made where nothing reads it, configured there, and moved onto the name by one
 * rename: the folder under that name is always a clone whose config is the one nova wrote, and
 * one that failed is cleared away rather than left half made for the next caller to find. A
 * caller that finds the name taken — the same clone, made at the same time by another caller —
 * answers false and leaves the winner's clone alone.
 */
async function makeClone(path: string, options: BareCloneOptions): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;

  mkdirSync(options.clonesDir, { recursive: true, mode: 0o700 });
  sweepCloneTemps(options.clonesDir, options.repoId);
  const temp = cloneTempPath(options.clonesDir, options.repoId);

  // A clone that must not reach the remote is seeded from the owner's working copy; everything
  // afterwards is the same, including the `origin` URL it records for later fetches.
  const seedFromLocal = options.seed === 'local';
  const source = seedFromLocal ? options.localPath : options.remoteUrl;
  const env = seedFromLocal ? localGitEnv(options.env) : await remoteEnv(options);
  try {
    const cloned = await runCommand('git', [...GIT_HARDENED_ARGS, 'clone', '--bare', '--quiet', source, temp], {
      // A clone seeded over the network runs with the owner's own environment, so what no file
      // may substitute is said again here.
      env: { ...env, ...GIT_NO_SUBSTITUTES },
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (cloned.failure !== null || cloned.code !== 0) {
      throw internalError(
        `nova could not clone ${source}: ${gitCause(cloned)}`,
        seedFromLocal
          ? "Check that the owner's working copy is still there; the submission is not fetched."
          : 'Check the repository access; the next run tries again.',
      );
    }

    await configureClone(temp, options);
    if (moveIntoPlace(temp, path)) return true;
  } catch (error) {
    // Whatever went wrong, nothing is left under the name and nothing is left beside it.
    removeTree(temp);
    throw error;
  }

  // Another caller's clone reached the name first, so this copy is not needed.
  removeTree(temp);
  return false;
}

/**
 * Moves a finished clone onto the name it is read by, and says whether this call is the one that
 * put it there.
 *
 * One rename, of a folder in the same parent, so the name never holds a clone that is half made
 * or one whose `origin` is not yet the remote. A rename refuses a folder that has anything in
 * it, so a caller that finds another caller's clone under the name is told by that refusal
 * rather than by a check it would have had to trust.
 */
function moveIntoPlace(temp: string, path: string): boolean {
  try {
    renameSync(temp, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw error;
  }
}

/** The prefix a folder a clone is built in carries, under `clones/`, for one repository. */
function cloneTempPrefix(repoId: string): string {
  return `${TEMP_PREFIX}${repoId}.`;
}

/**
 * Clears away the folders a clone was being built in by processes that are gone.
 *
 * A clone is built beside its name and moved into place, so a process killed in between leaves
 * a folder nobody will move. Each such folder is named for the process that was building it: one
 * whose process still runs is a clone being made right now — two callers can make the same clone
 * at the same time — and is left alone. What is removed holds no refs anything reads, since
 * nothing ever reads these folders for a clone; they are debris.
 */
function sweepCloneTemps(clonesDir: string, repoId: string): void {
  let entries;
  try {
    entries = readdirSync(clonesDir, { withFileTypes: true });
  } catch {
    return;
  }
  const prefix = cloneTempPrefix(repoId);
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) continue;
    if (isRunning(Number.parseInt(entry.name.slice(prefix.length), 10))) continue;
    removeTree(join(clonesDir, entry.name));
  }
}

/** Whether a process id names a process this machine is still running. */
function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process this user may not signal is running all the same.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The refspec a fetch of `origin` updates the clone's own branch heads with. */
const ORIGIN_FETCH = '+refs/heads/*:refs/heads/*';

/** The refspec a fetch of the owner's copy keeps that copy's branches under. */
const LOCAL_FETCH = '+refs/heads/*:refs/remotes/local/*';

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

  const origin = await runGit(['config', '--replace-all', 'remote.origin.url', options.remoteUrl], {
    cwd: path,
    env,
    timeoutMs,
    ...signal,
  });
  if (origin.failure !== null || origin.code !== 0) {
    throw internalError(
      `nova could not name ${options.remoteUrl} as the origin of ${path}: ${gitCause(origin)}`,
      'The state directory cannot be written; check its permissions.',
    );
  }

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
  if (local.failure !== null) {
    // The call never answered, so what `local` points at is not known; changing it could be wrong.
    throw internalError(
      `nova could not read the local remote of ${path}: ${local.failure}`,
      'Nothing was changed; the next run reads it again.',
    );
  }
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
 * One fetch of `origin` made with the owner's own access, and what it came to.
 *
 * The two keys that decide which program a fetch runs are pinned to what the owner's own setup
 * already says, so a value written into the clone's config is not what this call uses.
 */
async function fetchOrigin(
  options: CloneCall & { readonly clone: string; readonly localPath: string },
  args: readonly string[],
  refspec?: string,
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const env = await remoteEnv(options);
  const pinned = [
    '-c',
    `core.sshCommand=${env['GIT_SSH_COMMAND'] ?? 'ssh -o BatchMode=yes -o ConnectTimeout=10'}`,
    '-c',
    'remote.origin.uploadpack=git-upload-pack',
  ];
  return runCommand(
    'git',
    [
      ...GIT_HARDENED_ARGS,
      ...pinned,
      '-C',
      options.clone,
      'fetch',
      ...args,
      'origin',
      ...(refspec === undefined ? [] : [refspec]),
    ],
    {
      // The owner's own environment names the key this fetch uses, so the substitutions are
      // added to it rather than inherited from the checkout environment.
      env: { ...env, ...GIT_NO_SUBSTITUTES },
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
}

/**
 * The refspec a repair fetch maps every head to, and the flag that stops the configured one.
 *
 * The bare clone's `remote.origin.fetch` maps the remote's heads onto its own, which is what a
 * run's fetch writes and holds a lane for. A repair fetch is the same objects read again and
 * needs no ref of its own, so it writes them into a namespace of its own and leaves every branch
 * head where it is: one writer per ref, so no two fetches can race over one.
 */
const REFETCH_REFSPEC = '+refs/heads/*:refs/nova/refetch/*';

/** The flag that keeps a fetch from mapping the refs it names through `remote.origin.fetch`. */
const REFETCH_REFMAP = '--refmap=';

/** Fetches every object of every ref of `origin` again, the owner's access and all. */
export function refetchClone(
  options: CloneCall & { readonly clone: string; readonly localPath: string },
): Promise<CommandResult> {
  return fetchOrigin(options, ['--refetch', '--quiet', REFETCH_REFMAP], REFETCH_REFSPEC);
}

/**
 * The same repair for a clone with no owner's copy behind it: the caller's own environment, and
 * `origin` reached with whatever that environment already says.
 */
export function refetchCloneHere(options: CloneCall & { readonly clone: string }): Promise<CommandResult> {
  return runGit(['fetch', '--refetch', '--quiet', REFETCH_REFMAP, 'origin', REFETCH_REFSPEC], {
    cwd: options.clone,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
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
  const fetched = await fetchOrigin(options, ['--prune']);
  if (fetched.failure !== null || fetched.code !== 0) {
    throw internalError(
      `nova could not fetch ${options.clone}: ${gitCause(fetched)}`,
      'The repository access may be paused; the run is queued again once a fetch succeeds.',
    );
  }

  const commits = [commitId(options.head)];
  if (options.targetTip !== undefined) commits.push(commitId(options.targetTip));
  for (const commit of commits) {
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

/** One branch's tip as the clone holds it after a fetch of `origin`. */
export interface BranchTipOptions extends CloneCall {
  readonly clone: string;
  /** The branch name, without `refs/heads/`. */
  readonly branch: string;
}

/**
 * The tip of one branch the clone already holds, read back as a commit id.
 *
 * The name is only ever a path below `refs/heads/`, never an option or a revision expression,
 * so a branch an owner named cannot make git read something else.
 */
export async function branchTip(options: BranchTipOptions): Promise<string> {
  const branch = options.branch.trim();
  if (branch === '' || /[\u0000-\u0020\u007f]/.test(branch)) {
    throw internalError(
      `"${options.branch}" is not a branch name, so no tip is read for it.`,
      'The record that holds this target branch is damaged.',
    );
  }
  const result = await runGit(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], {
    cwd: options.clone,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.failure !== null || result.code !== 0) {
    throw internalError(
      `the branch ${branch} has no tip in the clone ${options.clone}: ${gitCause(result)}`,
      'The remote does not hold the target branch, or the fetch did not reach it; the next run reads it again.',
    );
  }
  return result.stdout.trim();
}

/** What asking about the owner's working copy needs. */
export interface OwnerCopyOptions extends CloneCall {
  readonly localPath: string;
}

/**
 * True when the owner's working copy is a shallow clone.
 *
 * A bare clone seeded from one is shallow as well, and its missing history hides what a
 * submission and the target share, so such a copy is not submitted from. A path that is not a
 * repository answers false: the fetch that follows says what is wrong with it. A git call that
 * never answered is thrown, since a guess either way could seed a shallow clone.
 */
export async function isShallowCopy(options: OwnerCopyOptions): Promise<boolean> {
  const result = await runGit(['-C', options.localPath, 'rev-parse', '--is-shallow-repository'], {
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.failure !== null) {
    throw internalError(
      `nova could not check the working copy ${options.localPath}: ${result.failure}`,
      'Nothing was submitted; submit the commit again.',
    );
  }
  return result.code === 0 && result.stdout.trim() === 'true';
}

/** What fetching one submitted commit needs. */
export interface SubmissionFetchOptions extends CloneCall {
  readonly clone: string;
  /** The owner's working copy, which the clone keeps as `local`. */
  readonly localPath: string;
  /** The commit id a caller named, already proven by the caller to be a full object id. */
  readonly commit: string;
}

/** Whether the submission was fetched, and why not when it was not. */
export type SubmissionFetch =
  | { readonly fetched: true }
  | { readonly fetched: false; readonly cause: string };

/**
 * Brings one submitted commit into the clone from the owner's working copy and proves it is a
 * commit.
 *
 * A commit the owner's copy does not hold, on no branch or with no such name, is answered
 * rather than thrown: the submission is refused with that cause and nothing is written. The
 * commit id is passed as one argument after `local`, never as an option, and the caller has
 * already proven it is hex, so a caller cannot name a ref, a flag or a path here.
 *
 * The id must name a commit object itself. An annotated tag is reachable through its own id, and
 * git peels a tag to the commit it names, so asking whether `<id>^{commit}` exists would accept
 * the tag and record a name that was never the head of anything: the object a run checks out
 * would be the tag's target while the evidence would name the tag. So the object's own type is
 * read, and anything that is not a commit is refused.
 */
export async function fetchSubmission(options: SubmissionFetchOptions): Promise<SubmissionFetch> {
  const env = localGitEnv(options.env);
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const signal = options.signal === undefined ? {} : { signal: options.signal };

  const fetched = await runGit(['fetch', '--no-tags', '--quiet', 'local', options.commit], {
    cwd: options.clone,
    env,
    timeoutMs,
    ...signal,
  });
  if (fetched.failure !== null || fetched.code !== 0) {
    return { fetched: false, cause: gitCause(fetched) };
  }

  const commit = await runGit(['cat-file', '-t', options.commit], {
    cwd: options.clone,
    env,
    timeoutMs,
    ...signal,
  });
  if (commit.failure !== null) return { fetched: false, cause: commit.failure };
  if (commit.code !== 0) return { fetched: false, cause: `${options.commit} is not in the clone` };
  const type = commit.stdout.trim();
  if (type !== 'commit') {
    return { fetched: false, cause: `${options.commit} is ${type === '' ? 'not an object' : `a ${type}`}, not a commit` };
  }
  return { fetched: true };
}
