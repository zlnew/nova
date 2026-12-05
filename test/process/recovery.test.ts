import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ulid } from '../../src/store/id.ts';
import { sandbox, startService, type Sandbox } from './helpers.ts';

/** `git` for building the state a crashed run leaves: no user or system config can change it. */
function gitEnv(box: Sandbox): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: join(dirname(box.home), 'owner-home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

function git(box: Sandbox, cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv(box), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The worktrees a bare clone holds, as git lists them. */
function worktreesOf(box: Sandbox, clone: string): string[] {
  return git(box, clone, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

interface CrashLeft {
  readonly runId: string;
  readonly runDir: string;
  readonly worktree: string;
  readonly clone: string;
}

/**
 * What a run killed after its checkout was made leaves behind: a bare clone of a registered
 * repo under `clones/`, a detached worktree of a commit in it, and the run's folder holding
 * that worktree.
 */
function crashLeft(box: Sandbox): CrashLeft {
  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  const seed = join(box.root, 'seed');
  mkdirSync(seed, { recursive: true });
  git(box, seed, ['init', '--quiet', '-b', 'main']);
  writeFileSync(join(seed, 'file.txt'), 'content\n');
  git(box, seed, ['add', '.']);
  git(box, seed, ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'commit', '--quiet', '-m', 'base']);

  const clone = join(box.home, 'clones', `${ulid()}.git`);
  mkdirSync(dirname(clone), { recursive: true, mode: 0o700 });
  git(box, box.root, ['init', '--bare', '--quiet', clone]);
  git(box, clone, ['fetch', '--quiet', seed, 'main']);

  const runId = ulid();
  const runDir = join(box.home, 'runs', runId);
  const worktree = join(runDir, 'wt');
  mkdirSync(join(runDir, 'out'), { recursive: true, mode: 0o700 });
  git(box, clone, ['worktree', 'add', '--detach', '--quiet', worktree, 'FETCH_HEAD']);
  writeFileSync(join(worktree, 'check-output.txt'), 'half a check\n');

  return { runId, runDir, worktree, clone };
}

/** The log the service wrote, one parsed record per line; entries it has not written yet are absent. */
function logEntries(box: Sandbox): Record<string, unknown>[] {
  const path = join(box.home, 'log', 'service.log');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('NFR-07.2 a leftover run folder and its worktree are removed when the service starts', async () => {
  const box = sandbox();
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const left = crashLeft(box);
    assert.equal(existsSync(left.worktree), true);
    assert.deepEqual([...worktreesOf(box, left.clone)].sort(), [left.clone, left.worktree].sort());

    service = await startService(box.home);

    assert.equal(existsSync(left.runDir), false, 'the run folder a crash left is gone');
    assert.deepEqual(readdirSync(join(box.home, 'runs')), []);
    assert.deepEqual(worktreesOf(box, left.clone), [left.clone], 'the clone holds no worktree of the dead run');

    const recovered = logEntries(box).filter((entry) => entry['event'] === 'run.recovered');
    assert.deepEqual(
      recovered.map((entry) => entry['run']),
      [left.runId],
    );
  } finally {
    await service?.stop();
    box.dispose();
  }
});

test('NFR-07.2 a run folder that cannot be removed is logged and the service still starts', async () => {
  const box = sandbox();
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  const runs = join(box.home, 'runs');
  try {
    const left = crashLeft(box);
    // The entry cannot be unlinked from a folder that refuses writes, whatever is inside it.
    chmodSync(runs, 0o500);

    service = await startService(box.home);

    // The start answered on its socket, and the failure is recorded rather than thrown.
    const failed = logEntries(box).filter((entry) => entry['event'] === 'run.recovery_failed');
    assert.deepEqual(
      failed.map((entry) => entry['run']),
      [left.runId],
    );
    assert.match(String(failed[0]?.['cause']), /could not be removed/);
    assert.equal(existsSync(left.runDir), true);
  } finally {
    chmodSync(runs, 0o700);
    await service?.stop();
    box.dispose();
  }
});
