import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fetchHeads } from '../../src/poller/git.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { pushFastForward } from '../../src/publish/push.ts';
import { ensureBareClone, refreshClone } from '../../src/runner/clone.ts';
import { createCloneLocks } from '../../src/runner/lock.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { publishBox, type PublishBox } from '../publish/helpers.ts';
import { commitIn } from '../submit/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { fixture } from './helpers.ts';

/** One git call in a folder, with the environment the fixture reaches its remote with. */
function git(env: NodeJS.ProcessEnv, cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();
}

/** Every branch head a folder holds, and the commit each names. */
function heads(env: NodeJS.ProcessEnv, cwd: string): string {
  return git(env, cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']);
}

/** True when the folder holds this commit object. */
function holds(env: NodeJS.ProcessEnv, cwd: string, sha: string): boolean {
  try {
    return git(env, cwd, ['cat-file', '-t', sha]) === 'commit';
  } catch {
    return false;
  }
}

/** The tip one branch holds on the sandbox's bare remote. */
function remoteTip(sandbox: TaskSandbox, branch: string): string {
  return git(sandbox.git.env, join(sandbox.remotes, 'app.git'), ['rev-parse', `refs/heads/${branch}`]);
}

test('a poll fetch reads the remote into its own namespace and moves no branch head of the clone', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    await refreshClone({ clone, localPath: f.repo.clone_path, head: f.rev('main'), targetTip: f.rev('main'), env: f.env });
    const before = heads(f.env, clone);

    // The target moves on the remote, so a fetch of `origin` has something to bring.
    const base = f.rev('main');
    const moved = f.commit('main', 'main', { 'moved.txt': 'moved\n' }, 'the target moved');
    assert.notEqual(moved, base);

    const polled = await fetchHeads({ clone, localPath: f.repo.clone_path }, { env: f.env });
    assert.deepEqual(polled, { ok: true });

    assert.equal(heads(f.env, clone), before, 'the poll left the branch heads of the clone where they were');
    assert.equal(git(f.env, clone, ['rev-parse', 'refs/nova/poller/main']), moved, 'the tip is in the poll refs');
    assert.equal(holds(f.env, clone, moved), true, 'its objects are in the clone');
  } finally {
    f.dispose();
  }
});

test('a push check that fetches one branch moves no branch head of the clone', async () => {
  const box: PublishBox = await publishBox();
  try {
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    const work = await box.work();
    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));

    // Somebody else puts a commit on the task's branch, which the clone has never seen.
    box.git(['fetch', '--quiet', 'origin']);
    box.git(['checkout', '--quiet', '-B', 'feature/one', 'origin/feature/one']);
    const elsewhere = commitIn(box.box, { 'other.txt': 'somebody else\n' }, 'work by somebody else');
    box.git(['push', '--quiet', 'origin', 'HEAD:refs/heads/feature/one']);
    box.sync();

    const before = heads(box.env, clone);
    assert.equal(holds(box.env, clone, elsewhere), false, 'the clone does not hold it yet');

    // A merge result that would fast-forward onto what the branch holds is refused on a read of
    // the branch: the check fetches it, and that fetch is a side effect here.
    const outcome = await pushFastForward({
      db: box.db,
      clone,
      localPath: box.box.clone,
      repoId: box.box.repoId,
      branch: 'feature/one',
      commit: work.commit,
      expected: elsewhere,
      now: new Date(box.clock.now()),
      env: box.env,
    });
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.kind === 'failed' ? outcome.refusal : '', 'history', JSON.stringify(outcome));

    assert.equal(heads(box.env, clone), before, 'the push check left the branch heads of the clone where they were');
    assert.equal(holds(box.env, clone, elsewhere), true, 'it read the commit itself');
  } finally {
    await box.close();
  }
});

test('a create that reads the default branch moves no branch head of the clone', async () => {
  const box = taskSandbox();
  try {
    const clone = bareClonePath(box.clones, box.repoId);
    assert.equal(existsSync(clone), false, 'no clone before the create');

    // The remote moves ahead of the owner's working copy, so the read the create makes has
    // something to bring that the copy the clone is seeded from does not hold.
    execFileSync('git', ['-C', box.clone, 'checkout', '--quiet', '-B', 'main', 'origin/main'], { env: box.git.env });
    const ahead = commitIn(box, { 'target.txt': 'work on the target\n' }, 'work on the target');
    execFileSync('git', ['-C', box.clone, 'push', '--quiet', 'origin', 'main'], { env: box.git.env });
    execFileSync('git', ['-C', box.clone, 'reset', '--quiet', '--hard', box.main], { env: box.git.env });

    const task = await box.create({ target: 'release/9', create_target: true });
    assert.equal(task.target, 'release/9');
    assert.equal(remoteTip(box, 'release/9'), ahead, 'the branch was made at the tip read here');

    // The read brought the commit, which is all the push needs: the clone's own branch head is
    // still the one the copy it was seeded from holds.
    assert.equal(git(box.git.env, clone, ['rev-parse', 'refs/heads/main']), box.main, 'the read moved no branch head');
    assert.equal(holds(box.git.env, clone, ahead), true, 'the commit the remote holds is in the clone');
  } finally {
    box.close();
  }
});

test('a poll and a run fetching in one clone at the same time both succeed', async () => {
  const f = fixture();
  try {
    // The first run makes the clone and fetches into it.
    const first = f.run({ head: f.rev('main'), targetTip: f.rev('main') });
    assert.equal((await first).failure, null);

    const moved = f.commit('main', 'main', { 'again.txt': 'again\n' }, 'the target moved');
    const inner = createCloneLocks();
    let polled: { readonly ok: boolean } | null = null;
    const locks = {
      withClone: inner.withClone,
      // The run's fetch of `origin` and the poll's fetch of the same remote start together, as
      // they do when a cycle walks the branches while a run is fetching.
      withRemote: <T>(clone: string, work: () => Promise<T>): Promise<T> =>
        inner.withRemote(clone, async () => {
          const run = work();
          const poll = fetchHeads({ clone, localPath: f.repo.clone_path }, { env: f.env });
          const [runResult, pollResult] = await Promise.allSettled([run, poll]);
          polled = pollResult.status === 'fulfilled' ? pollResult.value : { ok: false };
          if (runResult.status === 'rejected') throw runResult.reason;
          return runResult.value;
        }),
    };

    const result = await f.run({ head: moved, targetTip: moved, deps: { locks } });
    assert.equal(result.failure, null, `the run failed: ${String(result.failure)}`);
    assert.deepEqual(polled, { ok: true }, 'the poll fetch succeeded beside the run');
  } finally {
    f.dispose();
  }
});
