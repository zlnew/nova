import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ulid } from '../../src/store/id.ts';
import { connectMcp, dataOf } from '../mcp/helpers.ts';
import { submitFixture } from '../submit/fixture.ts';
import { sandbox, startService, waitFor, type Sandbox } from './helpers.ts';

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

/** True while the process answers, as a check left running by a killed service would. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  'a check does not outlive the service that started it, and the restart ends it before the rerun',
  { timeout: 120_000 },
  async () => {
    // The check records its own pid and waits, and on a later run it says whether the pid the
    // killed service left behind was still running when the rerun started.
    const fixture = await submitFixture({
      checkRun:
        'if [ -f "$HOME/old-pid" ]; then ' +
        'if kill -0 "$(cat "$HOME/old-pid")" 2>/dev/null; then echo alive > "$HOME/rerun-saw"; ' +
        'else echo gone > "$HOME/rerun-saw"; fi; fi; ' +
        'echo $$ >> "$HOME/check-pids"; sleep 30',
    });
    const ownerHome = join(fixture.box.root, 'owner-home');
    // The check's HOME, which it writes its evidence into.
    mkdirSync(ownerHome, { recursive: true });
    const pids = join(ownerHome, 'check-pids');
    const rerunSaw = join(ownerHome, 'rerun-saw');
    let service = await startService(fixture.home, { env: fixture.env });
    const mcp = await connectMcp(fixture.home, fixture.env);
    let pid = 0;

    try {
      const lease = String(dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }))['lease_id']);
      const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' }, message: 'the work' });
      assert.notEqual((await mcp.call('nova_submit', { task: fixture.taskKey, lease_id: lease, commit })).isError, true);

      await waitFor(() => existsSync(pids) && readFileSync(pids, 'utf8').trim() !== '', 30_000, 'the check to start');
      pid = Number.parseInt(readFileSync(pids, 'utf8').trim().split('\n')[0] as string, 10);
      assert.ok(pid > 1);

      // The record of the group is written a moment after the check starts, so the service is
      // not killed before it exists.
      await waitFor(
        () => readdirSync(fixture.home, { recursive: true }).some((entry) => String(entry).endsWith(`groups/${String(pid)}.json`)),
        30_000,
        'the group of the check to be recorded',
      );

      // The service dies with the check still running: nothing in it runs any cleanup.
      writeFileSync(join(ownerHome, 'old-pid'), String(pid));
      await service.stop('SIGKILL');
      assert.equal(alive(pid), true, 'the check of the killed service is still running');

      service = await startService(fixture.home, { env: fixture.env });
      await waitFor(() => existsSync(rerunSaw), 60_000, 'the rerun of the check');
      assert.equal(readFileSync(rerunSaw, 'utf8').trim(), 'gone', 'the rerun started beside the check of the dead service');
      // A process that was ended is gone once whoever adopted it has reaped it.
      await waitFor(() => !alive(pid), 15_000, 'the check of the killed service to be reaped');
      assert.equal(alive(pid), false, 'the check of the killed service is gone');

      const stopped = logEntries(fixture.box).filter((entry) => entry['event'] === 'run.check_stopped');
      assert.deepEqual(stopped.map((entry) => entry['groups']), [1], 'the start says which group it ended');
    } finally {
      if (pid > 1) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await mcp.close();
      await service.stop();
      await fixture.dispose();
    }
  },
);
