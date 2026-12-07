import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeGitHub } from './github.ts';
import type { FakeRepo } from './state.ts';

/**
 * Keeps the fake GitHub's branches and commits in step with the bare git remotes a test pushes to.
 *
 * The API and the git transport are two fakes, and a service under test uses both: it pushes a
 * commit through `ssh` and then asks the API about the branch it just wrote. Without a bridge the
 * API would answer from a state nobody updated, and a pull request would be opened for a branch
 * GitHub had never heard of. This reads each repository's bare clone — its heads and the commits
 * they reach — into the fake before the request is answered, so the two halves describe one
 * repository, as GitHub does.
 */

export interface BridgeOptions {
  /** Directory holding one `<name>.git` bare clone per fake repository. */
  readonly remotes: string;
  /** The environment git runs with: the fakes first on `PATH`, nothing reaching a real host. */
  readonly env: NodeJS.ProcessEnv;
  /** Where one repository's bare clone is; defaults to `<remotes>/<name>.git`. */
  readonly bareOf?: ((repo: FakeRepo) => string | null) | undefined;
}

interface CommitLine {
  readonly sha: string;
  readonly tree: string;
  readonly parents: readonly string[];
}

/** Every commit a bare clone can reach, as `git log` lists them. */
function commitsOf(bare: string, env: NodeJS.ProcessEnv): CommitLine[] {
  const out = execFileSync('git', ['-C', bare, 'log', '--all', '--format=%H %T %P'], { encoding: 'utf8', env, timeout: 30_000 });
  const commits: CommitLine[] = [];
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/);
    const [sha, tree, ...parents] = parts;
    if (sha === undefined || tree === undefined) continue;
    commits.push({ sha, tree, parents });
  }
  return commits;
}

/** The heads a bare clone holds, by branch name. */
function headsOf(bare: string, env: NodeJS.ProcessEnv): Array<readonly [string, string]> {
  const out = execFileSync('git', ['-C', bare, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'], {
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  const heads: Array<readonly [string, string]> = [];
  for (const line of out.split('\n')) {
    const [ref, sha] = line.trim().split(/\s+/);
    if (ref === undefined || sha === undefined) continue;
    const name = ref.replace(/^refs\/heads\//, '');
    if (name !== '') heads.push([name, sha]);
  }
  return heads;
}

/**
 * Reads one bare clone into the fake: its commits first, then the tips that point into them.
 *
 * Reading in that order matters: `branch()` records a commit of its own for a sha it has never
 * seen, and a tip recorded before its commit would leave the fake holding a commit with no
 * parents — which would make every ancestry question answer "no".
 */
export function syncRepos(fake: FakeGitHub, options: BridgeOptions): void {
  for (const repo of fake.state.repos.values()) {
    const bare = options.bareOf?.(repo) ?? join(options.remotes, `${repo.name}.git`);
    if (bare === null || !existsSync(bare)) continue;
    for (const commit of commitsOf(bare, options.env)) {
      repo.commit({ sha: commit.sha, parents: [...commit.parents], tree: commit.tree });
    }
    for (const [name, sha] of headsOf(bare, options.env)) {
      repo.branch(name, sha);
      // A push that lands the head of an open pull request on its target is a merge GitHub
      // records itself: the pull request closes, with the pushed commit as the merge commit.
      repo.push({ ref: name, sha });
    }
  }
}

/** One merge call, as the fake hands it to whoever writes the commit into a git remote. */
export interface MergeInRemoteInput {
  readonly repo: FakeRepo;
  /** The branch the pull request merges into. */
  readonly base: string;
  /** The branch the pull request comes from. */
  readonly head: string;
  readonly method: 'merge' | 'squash' | 'rebase';
}

/** The commit one merge landed, in the terms the fake and git both read it. */
export interface MergedInRemote {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly tree: string;
}

function gitIn(bare: string, env: NodeJS.ProcessEnv, args: readonly string[]): string {
  return execFileSync('git', ['-C', bare, ...args], { encoding: 'utf8', env, timeout: 30_000 }).trim();
}

/** True when `ancestor` is reachable from `descendant` in this clone. */
function isAncestor(bare: string, env: NodeJS.ProcessEnv, ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['-C', bare, 'merge-base', '--is-ancestor', ancestor, descendant], {
      env,
      timeout: 30_000,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies the branch's own commits onto the target one by one, as GitHub's rebase merge does: each
 * keeps its author and message, gets GitHub as its committer, and merge commits are left out.
 * Answers null for a branch with nothing of its own to copy.
 */
function rebaseOnto(bare: string, env: NodeJS.ProcessEnv, tip: string, head: string): MergedInRemote | null {
  const own = gitIn(bare, env, ['rev-list', '--reverse', '--topo-order', '--no-merges', head, '--not', tip])
    .split('\n')
    .filter((line) => line !== '');
  let sha = tip;
  let parent = tip;
  let tree = '';
  for (const commit of own) {
    tree = gitIn(bare, env, ['merge-tree', '--write-tree', `--merge-base=${commit}^`, sha, commit]).split('\n')[0]?.trim() ?? '';
    if (tree === '') return null;
    const [name = '', email = '', date = ''] = gitIn(bare, env, ['log', '-1', '--format=%an%x00%ae%x00%aI', commit]).split('\u0000');
    const message = gitIn(bare, env, ['log', '-1', '--format=%B', commit]);
    parent = sha;
    sha = gitIn(
      bare,
      { ...env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date },
      ['-c', 'user.name=GitHub', '-c', 'user.email=noreply@github.com', 'commit-tree', tree, '-p', sha, '-m', message],
    );
  }
  return own.length === 0 ? null : { sha, parents: [parent], tree };
}

/**
 * Makes the commit one merge of the method calls for, and moves the target branch to it.
 *
 * This is the git half of the fake GitHub's merge: a merge commit of the target tip and the head,
 * or the squashed and rebased commits, whose tree is what git itself would land — the head's own
 * tree when it already holds the target, and git's automatic merge of the two otherwise. Without
 * it a merge would exist only in the fake's memory and nothing could compare the tree that landed
 * with the tree a run judged.
 *
 * Answers null where the repository has no bare clone, or where git cannot build the merge: the
 * fake then names a commit of its own, as it does for a repository no test put on a remote.
 */
export function mergeInRemote(options: BridgeOptions, input: MergeInRemoteInput): MergedInRemote | null {
  const bare = options.bareOf?.(input.repo) ?? join(options.remotes, `${input.repo.name}.git`);
  if (bare === null || !existsSync(bare)) return null;
  const env = options.env;

  let head: string;
  let tip: string;
  let tree: string;
  try {
    head = gitIn(bare, env, ['rev-parse', `refs/heads/${input.head}^{commit}`]);
    tip = gitIn(bare, env, ['rev-parse', '--verify', '--quiet', `refs/heads/${input.base}`]);
    tree = gitIn(bare, env, ['rev-parse', `${head}^{tree}`]);
    if (!isAncestor(bare, env, tip, head)) {
      // The two sides differ: the tree that lands is git's automatic merge of both.
      tree = gitIn(bare, env, ['merge-tree', '--write-tree', tip, head]).split('\n')[0]?.trim() ?? '';
      if (tree === '') return null;
    }
  } catch {
    return null;
  }

  if (input.method === 'rebase') {
    try {
      const rebased = rebaseOnto(bare, env, tip, head);
      if (rebased !== null) {
        gitIn(bare, env, ['update-ref', `refs/heads/${input.base}`, rebased.sha]);
        return rebased;
      }
    } catch {
      return null;
    }
  }

  const parents = input.method === 'merge' ? [tip, head] : [tip];
  try {
    const sha = gitIn(bare, env, [
      '-c',
      'user.name=GitHub',
      '-c',
      'user.email=noreply@github.com',
      'commit-tree',
      tree,
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      `${input.method} ${input.head} into ${input.base}`,
    ]);
    if (sha === '') return null;
    gitIn(bare, env, ['update-ref', `refs/heads/${input.base}`, sha]);
    return { sha, parents, tree };
  } catch {
    return null;
  }
}
