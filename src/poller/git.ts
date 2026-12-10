/**
 * The git reads the branch watch makes: what the remote holds, and what a moved branch carries.
 *
 * The tips come from one `git ls-remote` per repository, which costs nothing against the API
 * budget (NFR-09.1). A tip alone is not enough to say what moved: the commits behind it have to
 * be readable here, so one fetch brings every head into a namespace of its own under
 * `refs/nova/poller/`, and every question below is answered from those refs. Reading into a
 * namespace rather than into `origin/*` keeps the watch from moving the refs a run reads while
 * it is judging a submission.
 *
 * Nothing here reaches the remote with anything but the owner's own credentials, in batch mode
 * with no prompt (NFR-09.4), and nothing here writes outside the service's bare clone.
 */
import { remoteGitEnv } from '../github/access.ts';
import { GIT_NO_SUBSTITUTES, GIT_TIMEOUT_MS, gitCause, localGitEnv, runGit } from '../runner/git.ts';

/** The namespace the watch fetches heads into, so a commit the remote reports can be read. */
export const POLL_REF_PREFIX = 'refs/nova/poller/';

/** How the watch calls git: the service's environment, and when it must stop. */
export interface PollGitDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

/** The clone the object reads run in, and the owner's copy the remote calls use. */
export interface PollRepoGit {
  /** The service's bare clone of the repository, whose `origin` is the repository's remote. */
  readonly clone: string;
  /** The owner's working copy, whose SSH command and keys a remote call uses. */
  readonly localPath: string;
}

/** The commit one branch holds on the remote; a branch the remote lacks is absent. */
export interface RemoteHead {
  readonly sha: string;
}

/** One commit of a moved branch, as the record keeps it. */
export interface CommitLine {
  readonly sha: string;
  readonly author: string;
  readonly email: string;
  readonly subject: string;
}

/** The branches the remote has now, or the reason it could not be read. */
export async function remoteHeadsOf(
  repo: PollRepoGit,
  deps: PollGitDeps,
): Promise<{ readonly ok: true; readonly heads: Map<string, string> } | { readonly ok: false; readonly cause: string }> {
  const env = await remoteGitEnv(repo.localPath, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  const result = await runGit(['-C', repo.clone, 'ls-remote', 'origin', 'refs/heads/*'], {
    env: { ...env, ...GIT_NO_SUBSTITUTES },
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBytes: 8 * 1024 * 1024,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}` };
  if (result.code !== 0) return { ok: false, cause: `git ls-remote failed: ${gitCause(result)}` };

  const heads = new Map<string, string>();
  for (const line of result.stdout.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha === undefined || ref === undefined || !ref.startsWith('refs/heads/')) continue;
    heads.set(ref.slice('refs/heads/'.length), sha);
  }
  return { ok: true, heads };
}

/** Fetches every head into the watch's own namespace, so a tip the remote reported can be read. */
export async function fetchHeads(
  repo: PollRepoGit,
  deps: PollGitDeps,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly cause: string }> {
  const env = await remoteGitEnv(repo.localPath, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  // The refspec names the refs, and `--refmap=` keeps the destination the one written here: the
  // clone's configured fetch would map the same heads into `refs/heads/*` as well, which is what a
  // run's own fetch holds a lane on. One write per ref, so the two can never race.
  const result = await runGit(
    ['-C', repo.clone, 'fetch', '--quiet', '--no-tags', '--prune', '--refmap=', 'origin', `+refs/heads/*:${POLL_REF_PREFIX}*`],
    {
      env: { ...env, ...GIT_NO_SUBSTITUTES },
      timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    },
  );
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}` };
  if (result.code !== 0) return { ok: false, cause: `git fetch failed: ${gitCause(result)}` };
  return { ok: true };
}

/** What a branch's commits answer, answered from the watch's own refs. */
export interface BranchReader {
  /** True when `ancestor` is reachable from `descendant`; null when git could not say. */
  ancestor(ancestor: string, descendant: string): Promise<boolean | null>;
  /** The parents of one commit, in the order git holds them. */
  parentsOf(sha: string): Promise<readonly string[] | null>;
  /** The tree one commit holds. */
  treeOf(sha: string): Promise<string | null>;
  /** The tree git's own automatic merge of the two commits holds, or null when it conflicts. */
  automaticMergeTree(first: string, second: string): Promise<string | null>;
  /** True when `sha` is on the branch's first-parent history. */
  onFirstParent(branch: string, sha: string): Promise<boolean | null>;
  /** Every commit reachable from `to` and not from `from`, oldest last. */
  commitsBetween(from: string, to: string): Promise<readonly CommitLine[] | null>;
  /** The files one range changes, as git names them. */
  filesBetween(from: string, to: string): Promise<readonly string[] | null>;
  /**
   * The commits under `landing` that a rebase merge copied from `head`'s own, newest first.
   *
   * GitHub rebases a branch as a chain of new commits and names only the last. A commit counts
   * while the chain is unbroken: the one above it counts, it changes what one of the head's
   * commits changes, and it was committed by whoever committed the landing. Empty when the
   * landing itself copies nothing, or git could not say.
   */
  rebaseCopies(landing: string, head: string): Promise<readonly string[]>;
}

/** One local read: the arguments, and whether an empty answer is a failure. */
async function localRead(
  deps: PollGitDeps,
  args: readonly string[],
  options: { readonly allowEmpty?: boolean } = {},
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly code: number | null; readonly cause: string }> {
  const result = await runGit(args, {
    env: localGitEnv(deps.env),
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (result.failure !== null) {
    return { ok: false, stdout: '', code: result.code, cause: `git could not run: ${result.failure}` };
  }
  if (result.code !== 0) return { ok: false, stdout: '', code: result.code, cause: gitCause(result) };
  const stdout = result.stdout.trim();
  if (options.allowEmpty !== true && stdout === '') {
    return { ok: false, stdout: '', code: 0, cause: 'git answered nothing' };
  }
  return { ok: true, stdout, code: 0, cause: '' };
}

/** A reader over one clone, for the questions the watch asks about commits it has fetched. */
export function branchReader(repo: PollRepoGit, deps: PollGitDeps): BranchReader {
  const cwd = repo.clone;
  const read = (args: readonly string[], options: { readonly allowEmpty?: boolean } = {}) =>
    localRead(deps, args, options);

  return {
    ancestor: async (ancestor, descendant) => {
      const result = await read(['-C', cwd, 'merge-base', '--is-ancestor', ancestor, descendant], { allowEmpty: true });
      if (result.ok) return true;
      // `--is-ancestor` answers 1 for "no", which is an answer, not a failure to read.
      return result.code === 1 ? false : null;
    },
    parentsOf: async (sha) => {
      const result = await read(['-C', cwd, 'rev-list', '--parents', '-n', '1', sha]);
      if (!result.ok) return null;
      return result.stdout.split(/\s+/).slice(1);
    },
    treeOf: async (sha) => {
      const result = await read(['-C', cwd, 'rev-parse', `${sha}^{tree}`]);
      return result.ok ? result.stdout : null;
    },
    automaticMergeTree: async (first, second) => {
      const result = await read(['-C', cwd, 'merge-tree', '--write-tree', first, second], { allowEmpty: true });
      if (!result.ok) return null;
      // The first line is the tree; a conflict is reported on the lines after it, with an exit
      // code, so a failed call is never a tree.
      return result.stdout.split('\n')[0]?.trim() ?? null;
    },
    onFirstParent: async (branch, sha) => {
      const result = await read(['-C', cwd, 'rev-list', '--first-parent', `${POLL_REF_PREFIX}${branch}`], {
        allowEmpty: true,
      });
      if (!result.ok) return null;
      return result.stdout.split('\n').some((line) => line.trim() === sha);
    },
    commitsBetween: async (from, to) => {
      const result = await read(['-C', cwd, 'log', '--format=%H%x00%an%x00%ae%x00%s', `${to}`, '--not', from], {
        allowEmpty: true,
      });
      if (!result.ok) return null;
      const commits: CommitLine[] = [];
      for (const line of result.stdout.split('\n')) {
        if (line.trim() === '') continue;
        const [sha, author, email, ...subject] = line.split('\u0000');
        if (sha === undefined || author === undefined || email === undefined) continue;
        commits.push({ sha, author, email, subject: subject.join('\u0000') });
      }
      return commits;
    },
    filesBetween: async (from, to) => {
      const result = await read(['-C', cwd, 'diff', '--name-only', from, to], { allowEmpty: true });
      if (!result.ok) return null;
      return result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
    },
    rebaseCopies: async (landing, head) => {
      const result = await read(
        ['-C', cwd, 'log', '--left-right', '--cherry-mark', '--format=%m%x00%H%x00%P%x00%cn%x00%ce', `${landing}...${head}`],
        { allowEmpty: true },
      );
      if (!result.ok) return [];
      const rows = new Map<string, { equal: boolean; parents: string[]; committer: string }>();
      for (const line of result.stdout.split('\n')) {
        const [mark, sha, parents = '', name = '', email = ''] = line.split('\u0000');
        if (sha === undefined) continue;
        rows.set(sha, { equal: mark === '=', parents: parents.split(' ').filter((p) => p !== ''), committer: `${name} ${email}` });
      }
      const top = rows.get(landing);
      if (top === undefined || !top.equal || top.parents.length !== 1) return [];
      const copies: string[] = [];
      let sha = top.parents[0];
      while (sha !== undefined) {
        const row = rows.get(sha);
        if (row === undefined || !row.equal || row.parents.length !== 1 || row.committer !== top.committer) break;
        copies.push(sha);
        sha = row.parents[0];
      }
      return copies;
    },
  };
}
