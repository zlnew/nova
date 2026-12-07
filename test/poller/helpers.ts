import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { call } from '../fake/call.ts';
import type { FakeRepo } from '../fake/state.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { pushCommit, type PushOutcome } from '../../src/publish/push.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { ulid } from '../../src/store/id.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';

/** A repo whose target is behind GitHub's protection, so a status is posted and no review asked. */
export async function pollBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.trust('main', 'L1');
  return box;
}

/** A submitted change whose commit is on its branch, with its pull request open. */
export async function publishedWork(box: PublishBox): Promise<SubmittedWork> {
  const work = await box.work();
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  return work;
}

/**
 * Pushes one submitted commit the way the service does, through the task's own branch.
 *
 * A test uses it where the push itself is the thing being judged: a lease force-push, or a push
 * whose answer never reached the service.
 */
export function pushOf(box: PublishBox, work: SubmittedWork): Promise<PushOutcome> {
  return pushCommit({
    db: box.db,
    clone: bareClonePath(box.layout.clones, box.box.repoId),
    localPath: box.box.clone,
    repoId: box.box.repoId,
    branch: work.task.source,
    commit: work.commit,
    now: new Date(box.clock.now()),
    taskId: work.task.id,
    env: box.env,
  });
}

/** The git calls a test makes itself, in the owner's copy, with its environment. */
function gitIn(box: PublishBox, args: readonly string[]): string {
  return execFileSync('git', args, { cwd: box.box.clone, env: box.box.git.env, encoding: 'utf8' }).trim();
}

/** A commit made in the owner's copy and pushed to one branch, as somebody outside Nova does. */
function pushCommitAs(
  box: PublishBox,
  branch: string,
  files: Record<string, string>,
  message: string,
  author: { readonly name: string; readonly email: string },
  from: string,
): string {
  gitIn(box, ['checkout', '--quiet', '-B', branch, from]);
  for (const [path, text] of Object.entries(files)) box.box.write(path, text);
  gitIn(box, ['add', '-A']);
  gitIn(box, [
    '-c',
    `user.name=${author.name}`,
    '-c',
    `user.email=${author.email}`,
    'commit',
    '--quiet',
    '--message',
    message,
  ]);
  const commit = gitIn(box, ['rev-parse', 'HEAD']);
  gitIn(box, ['push', '--quiet', 'origin', `${commit}:refs/heads/${branch}`]);
  box.sync();
  return commit;
}

/** How far back a new branch starts when the test does not say. */
function baseOf(box: PublishBox, branch: string | null): string {
  gitIn(box, ['fetch', '--quiet', 'origin']);
  if (branch !== null) {
    try {
      return gitIn(box, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    } catch {
      // The branch is not on the remote yet: it starts at the target.
    }
  }
  return gitIn(box, ['rev-parse', 'origin/main']);
}

/** A commit somebody else put on a branch, on top of what the branch held. */
export function outsiderCommit(
  box: PublishBox,
  branch: string,
  files: Record<string, string> = { 'feature.txt': 'work by somebody else\n' },
  message = 'work by somebody else',
  author: { readonly name: string; readonly email: string } = { name: 'Somebody Else', email: 'somebody@example.test' },
): string {
  return pushCommitAs(box, branch, files, message, author, baseOf(box, branch));
}

/** The first push of a branch the remote did not have: a commit made off the target. */
export function firstPushOf(
  box: PublishBox,
  branch: string,
  files: Record<string, string> = { 'src/first.txt': 'the first push\n' },
  message = 'the first push',
): string {
  return pushCommitAs(box, branch, files, message, { name: 'Somebody Else', email: 'somebody@example.test' }, baseOf(box, null));
}

/**
 * GitHub's "update branch": a merge commit of the old head and the target tip whose tree is
 * git's own automatic merge, pushed to the branch.
 */
export function cleanUpdate(box: PublishBox, branch: string, target = 'main'): string {
  gitIn(box, ['fetch', '--quiet', 'origin']);
  const previous = gitIn(box, ['rev-parse', `origin/${branch}`]);
  const targetTip = gitIn(box, ['rev-parse', `origin/${target}`]);
  const tree = gitIn(box, ['merge-tree', '--write-tree', previous, targetTip]).split('\n')[0] ?? '';
  assert.notEqual(tree, '', 'git could build the automatic merge');
  const commit = gitIn(box, [
    '-c',
    'user.name=Updater',
    '-c',
    'user.email=updater@example.test',
    'commit-tree',
    tree,
    '-p',
    previous,
    '-p',
    targetTip,
    '-m',
    'Update branch',
  ]);
  gitIn(box, ['push', '--quiet', 'origin', `${commit}:refs/heads/${branch}`]);
  box.sync();
  return commit;
}

/** The tip the watch wrote down for one branch, or undefined when it never saw it. */
export function watchedTip(box: PublishBox, branch: string): string | undefined {
  const row = box.db
    .prepare('SELECT sha FROM branch_tips WHERE repo_id = ? AND branch = ?')
    .get(box.box.repoId, branch) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : String(row['sha']);
}

/**
 * A COMPLETED task in the repo, citing these requirements, whose landed change was this commit.
 *
 * A task that landed before the outside work is what makes the requirements it cited read "not
 * re-verified" when an outside change touches one of its files (FR-609.2).
 */
export function landedTask(box: PublishBox, reqIds: readonly string[], commit: string): string {
  const key = box.box.insertTask('COMPLETED', { reqIds });
  const task = loadTask(box.db, key);
  box.db
    .prepare('INSERT INTO submissions (id, task_id, commit_sha, summary, agent, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ulid(new Date(box.clock.now()).getTime()), task.id, commit, 'the work', 'agent', new Date(box.clock.now()).toISOString());
  return key;
}

/** The budget the fake GitHub has counted against the primary limit so far. */
export async function countedRequests(box: PublishBox): Promise<number> {
  const token = [...box.fake.state.accounts.entries()].find(([, login]) => login === 'octocat')?.[0] ?? '';
  const reply = await call(box.fake, '/repos/acme/app', { token });
  return Number(reply.headers.get('x-ratelimit-used'));
}

/** A repository added to the store and the fake, with open pull requests on it. */
export interface ExtraRepo {
  readonly id: string;
  readonly name: string;
  readonly pulls: number[];
}

/**
 * Adds repositories beside the sandbox's own, each with open pull requests.
 *
 * The rows are the ones production holds — a repository, a clone, a remote, open pull requests —
 * so a cycle reads ten repositories with twenty pull requests in them (NFR-09.1). The added
 * repositories share one tiny remote: what the criterion counts is the REST requests, and the
 * tips of ten repositories come from git either way.
 */
export function addRepos(box: PublishBox, count: number, pullsEach: number): ExtraRepo[] {
  const added: ExtraRepo[] = [];
  const at = new Date(box.clock.now()).toISOString();
  const shared = join(box.box.remotes, 'shared.git');
  execFileSync('git', ['init', '--quiet', '--bare', shared], { stdio: 'ignore', env: box.box.git.env });

  const seed = mkdtempSync(join(tmpdir(), `nova-shared-${String(process.pid)}-`));
  execFileSync('git', ['clone', '--quiet', shared, seed], { stdio: 'ignore', env: box.box.git.env });
  const seedRun = (args: readonly string[]): string =>
    execFileSync('git', args, { cwd: seed, env: box.box.git.env, encoding: 'utf8' }).trim();
  writeFileSync(join(seed, 'seed.txt'), 'seed\n');
  seedRun(['add', '-A']);
  seedRun(['-c', 'user.name=Seed', '-c', 'user.email=seed@example.test', 'commit', '--quiet', '--message', 'the seed']);
  const mainTip = seedRun(['rev-parse', 'HEAD']);
  seedRun(['push', '--quiet', 'origin', `${mainTip}:refs/heads/main`]);
  seedRun(['checkout', '--quiet', '-b', 'feature/one']);
  seedRun(['-c', 'user.name=Seed', '-c', 'user.email=seed@example.test', 'commit', '--quiet', '--allow-empty', '--message', 'feature']);
  const headTip = seedRun(['rev-parse', 'HEAD']);
  seedRun(['push', '--quiet', 'origin', `${headTip}:refs/heads/feature/one`]);

  for (let index = 0; index < count; index += 1) {
    const name = `extra${String(index + 1)}`;
    const id = ulid(new Date(box.clock.now()).getTime());
    const local = join(mkdtempSync(join(tmpdir(), `nova-extra-${String(process.pid)}-`)), name);
    mkdirSync(dirname(local), { recursive: true });
    execFileSync('git', ['clone', '--quiet', shared, local], { stdio: 'ignore', env: box.box.git.env });
    execFileSync('git', ['-C', local, 'remote', 'set-url', 'origin', 'git@github.com:acme/shared.git'], {
      stdio: 'ignore',
      env: box.box.git.env,
    });

    box.db
      .prepare(
        `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                            rights_json, access, access_cause, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        box.box.projectId,
        local,
        'acme',
        name,
        'git@github.com:acme/shared.git',
        'octocat',
        'octocat <octocat@example.com>',
        JSON.stringify({ admin: true, push: true, pull: true }),
        'ok',
        null,
        'active',
        at,
      );

    const repo: FakeRepo = box.fake.state.repo({ owner: 'acme', name, default_branch: 'main' });
    box.fake.state.grant(repo, 'octocat', { admin: true, push: true });
    repo.commit({ sha: mainTip, parents: [], tree: 'tree-main' });
    repo.commit({ sha: headTip, parents: [mainTip], tree: 'tree-head' });
    repo.branch('main', mainTip);
    repo.branch('feature/one', headTip);

    const numbers: number[] = [];
    for (let pull = 0; pull < pullsEach; pull += 1) {
      const number = 1000 + index * 10 + pull;
      repo.pull({ head: 'feature/one', base: 'main', number, title: `open ${String(number)}` });
      box.db
        .prepare(
          `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile,
                                    method, state, head_sha, content_head, review_head, adopted, decision_id,
                                    pr_etag, status_etag, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, 0, 'owner', 'standard', 'merge', 'verified', ?, NULL, NULL, 0, NULL, NULL, NULL, ?)`,
        )
        .run(`${id}-${String(pull)}`, id, number, 'feature/one', 'main', headTip, at);
      numbers.push(number);
    }
    added.push({ id, name, pulls: numbers });
  }
  return added;
}
