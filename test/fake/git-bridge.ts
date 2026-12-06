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
    for (const [name, sha] of headsOf(bare, options.env)) repo.branch(name, sha);
  }
}
