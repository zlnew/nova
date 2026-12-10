import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { forgetCheckGroup, killRecordedGroups, recordCheckGroup } from '../../src/runner/groups.ts';

/** A process in a group of its own, as a check is started, and its pid. */
function inGroup(script: string): ChildProcess {
  const child = spawn('bash', ['-c', script], { detached: true, stdio: 'ignore' });
  assert.ok(child.pid !== undefined);
  return child;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && alive(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a group recorded by a run that was cut short is ended at start, and the record goes with it', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-groups-${String(process.pid)}-`));
  const runDir = join(root, 'runs', 'run');
  const child = inGroup('sleep 30');
  try {
    const file = await recordCheckGroup(join(runDir, 'groups'), child.pid as number);
    assert.ok(file !== null, 'the group was recorded');
    assert.equal(existsSync(file), true);

    const ended = await killRecordedGroups(runDir);
    assert.deepEqual(ended, [child.pid]);
    await gone(child.pid as number);
    assert.equal(alive(child.pid as number), false, 'the group is gone');
    assert.deepEqual(readdirSync(join(runDir, 'groups')), [], 'the record is cleared with it');
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a record whose pid now belongs to another process is cleared without a signal', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-groups-${String(process.pid)}-`));
  const runDir = join(root, 'runs', 'run');
  const dir = join(runDir, 'groups');
  mkdirSync(dir, { recursive: true });
  // The pid is real and is a group leader; the start marker is not the one it was recorded with,
  // so it is a process the record cannot be about.
  const child = inGroup('sleep 30');
  const pid = child.pid as number;
  try {
    writeFileSync(join(dir, `${String(pid)}.json`), JSON.stringify({ pid, pgid: pid, started: 'Thu Jan  1 00:00:00 1970' }));

    assert.deepEqual(await killRecordedGroups(runDir), []);
    assert.equal(alive(pid), true, 'a group that cannot be matched is never signalled');
    assert.deepEqual(readdirSync(dir), [], 'the stale record is dropped');
  } finally {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('the record of a check that ended normally is cleared and never signalled', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-groups-${String(process.pid)}-`));
  const runDir = join(root, 'runs', 'run');
  const child = inGroup('sleep 30');
  const pid = child.pid as number;
  try {
    const file = await recordCheckGroup(join(runDir, 'groups'), pid);
    assert.ok(file !== null);
    forgetCheckGroup(file);

    assert.deepEqual(await killRecordedGroups(runDir), []);
    assert.equal(alive(pid), true, 'a group whose record was cleared is not signalled');
  } finally {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a record a check planted cannot make a start end a group the check did not run in', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-groups-${String(process.pid)}-`));
  const runDir = join(root, 'runs', 'run');
  const dir = join(runDir, 'groups');
  mkdirSync(dir, { recursive: true });
  // Two real groups of the owner's: one the record names as its pid, one it names as its group.
  const leader = inGroup('sleep 30');
  const victim = inGroup('sleep 30');
  const pid = leader.pid as number;
  const victimGroup = victim.pid as number;
  try {
    const own = await recordCheckGroup(join(root, 'scratch'), pid);
    assert.ok(own !== null, 'the leader is a process the system can describe');
    const started = (JSON.parse(readFileSync(own, 'utf8')) as { started: string }).started;
    writeFileSync(join(dir, `${String(pid)}.json`), JSON.stringify({ pid, pgid: victimGroup, started }));
    // A file under another name is not a record nova wrote, whatever it holds.
    writeFileSync(join(dir, 'planted.json'), JSON.stringify({ pid, pgid: pid, started }));

    assert.deepEqual(await killRecordedGroups(runDir), []);
    assert.equal(alive(victimGroup), true, 'the group the record named is not signalled');
    assert.equal(alive(pid), true, 'a record with a group that is not its own pid is dropped, not obeyed');
    assert.deepEqual(readdirSync(dir), [], 'every planted file is dropped');
  } finally {
    for (const group of [pid, victimGroup]) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
