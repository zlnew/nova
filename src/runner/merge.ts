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
 *
 * Before either is made, the objects the two commits name are read back and hashed: git trusts a
 * loose object's name, and a check of an earlier run can write a file under that name whose
 * content is not its own. So a checkout is only made once every object reachable from the head
 * and the target tip has been proven to hash to the id it is stored under. A file that cannot be
 * proven is removed and fetched again once; if that does not settle it, the run gives no verdict
 * at all rather than judging content nobody submitted.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { refetchClone, refetchCloneHere } from './clone.ts';
import { faultPoint } from '../core/fault.ts';
import { GIT_HARDENED_ARGS, GIT_TIMEOUT_MS, gitCause, localGitEnv, runGit } from './git.ts';
import { removeTree } from './cleanup.ts';
import type { CommandResult } from '../process/command.ts';
import type { MergeOutcome } from './types.ts';

/** How much of an object listing one run may hold; a real listing is bounded by the clone. */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;

/** How many objects one proof names before it stops looking for more. */
const MAX_UNPROVEN = 32;

/** How much of git's own complaint is kept, for the cause of a call that could not read. */
const MAX_STDERR_BYTES = 4096;

/** The commit a merge commit is made by. */
export const NOVA_NAME = 'Nova';
export const NOVA_EMAIL = 'nova@localhost';

export interface CheckoutOptions {
  readonly clone: string;
  readonly worktree: string;
  readonly head: string;
  readonly targetTip: string;
  /**
   * The owner's own working copy, whose access a repair fetch uses. Absent, the repair fetches
   * with the clone's own `origin` and nothing of the owner's setup.
   */
  readonly localPath?: string | undefined;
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
  const unproven = await proveObjects(options);
  if (unproven !== null) return { outcome: null, failure: unproven };

  const created = await step(options, options.clone, ['worktree', 'add', '--detach', '--quiet', options.worktree, options.head]);
  if (created !== null) return { outcome: null, failure: `the checkout could not be made: ${created}` };
  // The checkout exists and nothing has cleaned it up: a stop here leaves the folder row 2 of the
  // recovery table removes at the next start.
  faultPoint('K02');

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
 * What reading the objects of a run's commits came to.
 *
 * `ids` are the objects the clone holds under a name that is not the content's own — a blob
 * whose bytes hash to something else, or a file git cannot read at all. `failure` is why the
 * objects could not be read, which is a reason to judge nothing rather than a list.
 */
interface Unproven {
  readonly ids: readonly string[];
  readonly failure: string | null;
}

/**
 * Proves the objects a checkout will read, and answers why it cannot, or null when it can.
 *
 * git looks a loose object up by its file name and hands back whatever bytes are in the file, so
 * the name proves nothing on its own. A file that does not hash to its id is removed — a check
 * can write that file but cannot remove what the remote still holds — and the clone fetches once
 * more, which is the one repair that cannot invent content: what comes back is the remote's own
 * object. A second look that still finds it unproven fails the run with the id, so the caller
 * records a run that decided nothing instead of a verdict about content nobody submitted.
 */
async function proveObjects(options: CheckoutOptions): Promise<string | null> {
  const first = await unprovenObjects(options);
  if (first.failure !== null) return first.failure;
  if (first.ids.length === 0) return null;

  for (const id of first.ids) removeLooseObject(options.clone, id);
  // A fetch that negotiates sends nothing for a ref the clone already has, which is why the
  // repair would find nothing: `--refetch` asks for the objects of every ref again. The refs it
  // writes are its own, so a repair made while a run holds the clone lane moves no branch head
  // of the clone and cannot race the fetch of the run that holds it.
  const fetched =
    options.localPath === undefined
      ? await refetchCloneHere({
          clone: options.clone,
          env: options.env,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        })
      : await refetchClone({
          clone: options.clone,
          localPath: options.localPath,
          env: options.env,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
  if (fetched.failure !== null || fetched.code !== 0) {
    return `the object ${first.ids[0] ?? ''} of the commits does not hash to its id, and the clone could not fetch it again: ${gitCause(fetched)}`;
  }

  const second = await unprovenObjects(options);
  if (second.failure !== null) return second.failure;
  if (second.ids.length > 0) {
    return `the object ${second.ids[0] ?? ''} is stored in the clone under that id without the content the id names, and the remote does not hold it, so a checkout would not read what was submitted`;
  }
  return null;
}

/** The objects reachable from the run's two commits that the clone cannot prove. */
async function unprovenObjects(options: CheckoutOptions): Promise<Unproven> {
  const call = {
    cwd: options.clone,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };

  const format = await runGit(['rev-parse', '--show-object-format'], call);
  const algorithm = format.stdout.trim();
  if (format.failure !== null || format.code !== 0 || (algorithm !== 'sha1' && algorithm !== 'sha256')) {
    return { ids: [], failure: `the object format of the clone could not be read: ${gitCause(format)}` };
  }

  // What a run reads is the commits between its two tips and the files of three trees: the head's,
  // the target's and their common ancestor's, which a merge reads as its base. Blobs the older
  // history holds are never read, so they are not proved: that would cost the whole repository
  // on every run.
  //
  // `--missing=print` is what makes this a listing: it names an object that is not there with a
  // leading `?` instead of stopping at it, and it leaves the content unread, which is what the
  // proof below does itself. What is absent is answered here, since there is nothing to read.
  const listing = { ...call, maxBytes: MAX_LISTING_BYTES };
  const commits = await runGit(['rev-list', '--missing=print', options.head, options.targetTip], listing);
  if (commits.failure !== null || commits.code !== 0) {
    return { ids: [], failure: `the commits of the run could not be listed: ${gitCause(commits)}` };
  }
  const bases = await mergeBases(call, options.head, options.targetTip);
  if (typeof bases === 'string') return { ids: [], failure: bases };
  const roots = [options.head, options.targetTip, ...bases];
  const trees = await runGit(
    ['rev-list', '--objects', '--no-walk', '--missing=print', '--no-object-names', ...roots],
    listing,
  );
  if (trees.failure !== null || trees.code !== 0) {
    return { ids: [], failure: `the objects the commits name could not be listed: ${gitCause(trees)}` };
  }
  const listed = { stdout: `${commits.stdout}\n${trees.stdout}` };

  const absent = new Set<string>();
  const present = new Set<string>();
  for (const line of listed.stdout.split('\n')) {
    const text = line.trim();
    if (text === '') continue;
    if (text.startsWith('?')) absent.add(text.slice(1));
    else present.add(text);
  }
  if (present.size === 0) return { ids: [...absent], failure: null };

  const proven = await proveIds(options, algorithm, [...present]);
  if (proven.failure !== null) return proven;
  return { ids: [...absent, ...proven.ids], failure: null };
}

/** The most common ancestors one run's proof follows before it gives up on a tangled history. */
const MAX_BASES = 64;

/** The ancestor lookups made for them, so a tangled history ends the proof rather than the day. */
const MAX_BASE_CALLS = 512;

/**
 * Every commit whose files a merge of `left` and `right` can read as a base, or why they cannot
 * be listed.
 *
 * A history where each side merged the other has more than one merge base, and the merge builds a
 * virtual ancestor out of them by merging them in turn, which reads the bases of those as well.
 * So the commits to prove are the closure of the common ancestors of every pair, not the one
 * `git merge-base` would print. A history with no common ancestor is not a failure: its answer
 * is the empty list.
 */
async function mergeBases(
  call: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal?: AbortSignal },
  left: string,
  right: string,
): Promise<readonly string[] | string> {
  const found = new Set<string>();
  const pending: Array<readonly [string, string]> = [[left, right]];
  let asked = 0;
  while (pending.length > 0) {
    asked += 1;
    if (asked > MAX_BASE_CALLS) {
      return 'the common ancestors of the head and the target tip need too many lookups to prove';
    }
    const pair = pending.shift();
    if (pair === undefined) break;
    const answered = await runGit(['merge-base', '--all', pair[0], pair[1]], call);
    const none = answered.failure === null && answered.code === 1 && answered.stdout.trim() === '';
    if (!none && (answered.failure !== null || answered.code !== 0)) {
      return `the common ancestors of the head and the target tip could not be listed: ${gitCause(answered)}`;
    }
    const ids = answered.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    for (const id of ids) {
      if (found.has(id)) continue;
      if (found.size >= MAX_BASES) {
        return `the head and the target tip have more than ${String(MAX_BASES)} common ancestors, which is too tangled a history to prove`;
      }
      // A new base is read together with every base already found. Each base is an ancestor of
      // both tips, so pairing it with a tip would only answer the base again.
      for (const other of found) pending.push([id, other]);
      found.add(id);
    }
  }
  return [...found];
}

/**
 * Reads every one of `ids` back and answers the ones whose content is not the id's own.
 *
 * One `cat-file --batch` answers about all of them in a single stream: a header naming the
 * object and its size, then the content, then a newline. The content is hashed here, because
 * that is the whole point — the object is in the file under its id, and only the hash says the
 * bytes belong to it.
 */
function proveIds(options: CheckoutOptions, algorithm: 'sha1' | 'sha256', ids: readonly string[]): Promise<Unproven> {
  return new Promise((resolve) => {
    const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
    if (options.signal?.aborted === true) {
      resolve({ ids: [], failure: 'the objects were not read: the run was stopped before it started' });
      return;
    }

    const child = spawn('git', [...GIT_HARDENED_ARGS, '-C', options.clone, 'cat-file', '--batch'], {
      env: localGitEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const bad: string[] = [];
    let answered = 0;
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let pending: { readonly id: string; readonly hash: ReturnType<typeof createHash>; remaining: number; eol: boolean } | null =
      null;
    let complaint = '';
    let settled = false;
    let cause: string | null = null;

    const settle = (failure: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
      resolve({ ids: bad, failure });
    };

    /** Stops reading: the first complaint is the cause, and nothing more is proven. */
    const stop = (failure: string | null): void => {
      cause ??= failure;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      settle(cause);
    };

    const cancel = (): void => stop('the objects were not read: the run was stopped');

    const take = (chunk: Buffer): void => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      for (;;) {
        if (pending === null) {
          const newline = buffer.indexOf(0x0a);
          if (newline === -1) return;
          const header = buffer.subarray(0, newline).toString('latin1');
          buffer = buffer.subarray(newline + 1);
          answered += 1;
          const [id = '', type = '', sizeText = ''] = header.split(' ');
          const size = Number(sizeText);
          if (type === '' || type === 'missing' || type === 'ambiguous' || !Number.isInteger(size) || size < 0) {
            // git says "missing" for an object it cannot read, an empty file among them.
            bad.push(id);
            if (bad.length >= MAX_UNPROVEN) return stop(null);
            continue;
          }
          pending = {
            id,
            hash: createHash(algorithm).update(`${type} ${String(size)}\u0000`),
            remaining: size,
            eol: false,
          };
          continue;
        }
        if (!pending.eol) {
          if (buffer.length === 0) return;
          const length = Math.min(pending.remaining, buffer.length);
          pending.hash.update(buffer.subarray(0, length));
          pending.remaining -= length;
          buffer = buffer.subarray(length);
          if (pending.remaining > 0) return;
          pending.eol = true;
          continue;
        }
        // The newline git writes after the content of one object.
        if (buffer.length === 0) return;
        buffer = buffer.subarray(1);
        const done = pending;
        pending = null;
        if (done.hash.digest('hex') !== done.id) {
          bad.push(done.id);
          if (bad.length >= MAX_UNPROVEN) return stop(null);
        }
      }
    };

    const timer = setTimeout(() => stop(`the objects were not read within ${String(timeoutMs)} ms`), timeoutMs);
    options.signal?.addEventListener('abort', cancel, { once: true });

    child.stdout?.on('data', take);
    child.stderr?.on('data', (chunk: Buffer) => {
      if (complaint.length < MAX_STDERR_BYTES) complaint += chunk.toString('utf8');
    });
    child.stdin?.on('error', () => {
      // A call that was stopped cannot take the rest of the list; its answer is already settling.
    });
    child.once('error', (error: Error) => stop(`git could not run: ${error.message}`));
    child.once('close', (code) => {
      if (settled) return;
      if (pending !== null || buffer.length > 0) {
        stop('the objects could not be read: git stopped in the middle of one');
        return;
      }
      if (code !== 0 && bad.length === 0) {
        const first = complaint.split('\n').map((line) => line.trim()).find((line) => line !== '');
        stop(`the objects could not be read: ${first ?? `git exited ${String(code)}`}`);
        return;
      }
      if (answered !== ids.length) {
        // A git that exited early proved only the objects it answered about.
        stop(`the objects could not be read: git answered about ${String(answered)} of ${String(ids.length)}`);
        return;
      }
      settle(null);
    });

    child.stdin?.end(`${ids.join('\n')}\n`);
  });
}

/**
 * Removes the loose object file of `id`, when the clone keeps one where an object lives.
 *
 * A folder a check replaced with a link is not where an object is kept, so nothing under it is
 * touched: the run then fails rather than deleting a file somewhere else.
 */
function removeLooseObject(clone: string, id: string): void {
  const folder = join(clone, 'objects', id.slice(0, 2));
  try {
    if (!lstatSync(folder).isDirectory()) return;
  } catch {
    return;
  }
  const path = join(folder, id.slice(2));
  try {
    if (lstatSync(path).isDirectory()) return;
  } catch {
    return;
  }
  removeTree(path);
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
