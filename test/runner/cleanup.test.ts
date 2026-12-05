import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureBareClone, refreshClone } from '../../src/runner/clone.ts';
import { recoverRuns } from '../../src/runner/cleanup.ts';
import { ulid } from '../../src/store/id.ts';
import { check, fixture, pathsUnder, worktreesOf } from './helpers.ts';

test('FR-402.3 the checkout is removed after the evidence is stored, and the logs stay', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    let worktreeAtStore = false;
    let runDirs: string[] = [];
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'echo tests passed; echo "<testsuite/>" > "$NOVA_REPORT"')],
      deps: {
        store: (evidence) => {
          worktreeAtStore = existsSync(join(f.layout.runs, evidence.run_id, 'wt'));
          runDirs = readdirSync(f.layout.runs);
        },
      },
    });

    assert.equal(worktreeAtStore, true, 'the evidence was stored while the checkout was there');
    assert.deepEqual(runDirs, [result.run_id], 'one directory per run, named after it');
    assert.equal(result.cleaned, true);
    assert.deepEqual(pathsUnder(f.layout.runs), [], 'nothing is left under runs/');
    assert.equal(existsSync(join(f.layout.runs, result.run_id, 'wt')), false);
    assert.deepEqual(worktreesOf(f, f.bare()), [f.bare()], 'the clone holds no worktree of the run');

    // The bytes the run kept are in the store, not in the checkout.
    const log = result.checks[0]?.artifacts.find((entry) => entry.name === 'log');
    assert.ok(log !== undefined);
    assert.match(Buffer.from(f.blobs.get(log.digest)).toString('utf8'), /tests passed/);
  } finally {
    f.dispose();
  }
});

test('FR-402.3 a conflicting merge leaves no checkout behind either', async () => {
  const f = fixture();
  try {
    f.commit('main', 'main', { 'file.txt': 'base\n' }, 'base');
    const head = f.commit('feature/x', 'main', { 'file.txt': 'feature\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'file.txt': 'target\n' }, 'target work');

    const result = await f.run({ head, targetTip: tip });
    assert.equal(result.merge?.kind, 'conflict');
    assert.equal(result.cleaned, true);
    assert.deepEqual(pathsUnder(f.layout.runs), []);
  } finally {
    f.dispose();
  }
});

test('FR-402.3 a run that never reached a merge result still leaves no checkout', async () => {
  const f = fixture();
  try {
    const result = await f.run({ head: 'a'.repeat(40), targetTip: 'b'.repeat(40) });

    assert.match(result.failure ?? '', /is not in the clone/);
    assert.equal(result.merge, null);
    assert.deepEqual(result.checks, []);
    assert.equal(result.cleaned, true);
    assert.deepEqual(pathsUnder(f.layout.runs), []);
  } finally {
    f.dispose();
  }
});

test('NFR-07.2 read-only directories a check left do not stop the cleanup', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check(
          'unit',
          'mkdir -p ro/deep/deeper && echo content > ro/deep/deeper/file && chmod 500 ro/deep/deeper && chmod 500 ro/deep && chmod 500 ro && echo made',
        ),
      ],
    });

    assert.equal(result.checks[0]?.result, 'PASS');
    assert.equal(result.cleaned, true);
    assert.deepEqual(pathsUnder(f.layout.runs), []);
  } finally {
    f.dispose();
  }
});

test('NFR-07.2 a symlink a check made is removed and what it points at survives', async () => {
  const f = fixture();
  try {
    const outside = join(f.root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'keep me\n');
    writeFileSync(join(f.root, 'outside.txt'), 'outside\n');

    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check(
          'unit',
          `ln -s "${outside}" "escape-dir"; ln -s "${join(f.root, 'outside.txt')}" "escape-file"; echo linked`,
        ),
      ],
    });

    assert.equal(result.cleaned, true);
    assert.deepEqual(pathsUnder(f.layout.runs), []);
    assert.deepEqual(readdirSync(outside), ['keep.txt']);
    assert.deepEqual(worktreesOf(f, f.bare()), [f.bare()], 'the clone holds no worktree of the run');
    assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep me\n');
    assert.equal(readFileSync(join(f.root, 'outside.txt'), 'utf8'), 'outside\n');
  } finally {
    f.dispose();
  }
});

test('NFR-07.2 a checkout a check replaced with a link is removed, and nothing behind it', async () => {
  const f = fixture();
  try {
    const outside = join(f.root, 'outside-tree');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'keep me\n');

    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', `cd .. && rm -rf wt && ln -s "${outside}" wt && echo replaced`)],
    });

    assert.equal(result.cleaned, true);
    assert.deepEqual(pathsUnder(f.layout.runs), []);
    assert.deepEqual(readdirSync(outside), ['keep.txt']);
    assert.deepEqual(worktreesOf(f, f.bare()), [f.bare()], 'the clone holds no worktree of the run');
  } finally {
    f.dispose();
  }
});

test('NFR-07.2 a crash leaves one directory per run, and the next start removes it', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    await refreshClone({ clone, localPath: f.repo.clone_path, head, targetTip: tip, env: f.env });

    // A run that was killed after its checkout was made: the folder and the worktree remain.
    const crashed = ulid();
    const crashedTree = join(f.layout.runs, crashed, 'wt');
    f.git(clone, ['worktree', 'add', '--detach', '--quiet', crashedTree, head]);
    assert.ok(worktreesOf(f, clone).includes(crashedTree));

    // A run that is still going, and a folder that is not a run at all, stay.
    const live = ulid();
    mkdirSync(join(f.layout.runs, live, 'out'), { recursive: true });
    mkdirSync(join(f.layout.runs, 'not-a-run'), { recursive: true });

    const removed = await recoverRuns({
      runsDir: f.layout.runs,
      live: new Set([live]),
      clones: [clone],
      env: f.env,
    });

    assert.deepEqual(removed, [crashed]);
    assert.equal(existsSync(join(f.layout.runs, crashed)), false);
    assert.equal(existsSync(join(f.layout.runs, live, 'out')), true);
    assert.equal(existsSync(join(f.layout.runs, 'not-a-run')), true);
    const worktrees = worktreesOf(f, clone);
    assert.equal(worktrees.includes(crashedTree), false, 'the clone no longer holds the dead worktree');
  } finally {
    f.dispose();
  }
});

test('NFR-07.2 a folder that cannot be removed is reported, and the others are still tried', async () => {
  const f = fixture();
  try {
    mkdirSync(f.layout.runs, { recursive: true, mode: 0o700 });
    const first = ulid();
    const second = ulid();
    mkdirSync(join(f.layout.runs, first, 'out'), { recursive: true });
    mkdirSync(join(f.layout.runs, second, 'out'), { recursive: true });
    // Nothing can be unlinked from a folder that refuses writes, so neither can go.
    chmodSync(f.layout.runs, 0o500);
    const failures: string[] = [];
    try {
      const removed = await recoverRuns({
        runsDir: f.layout.runs,
        live: new Set(),
        clones: [],
        env: f.env,
        onFailure: (run) => failures.push(run),
      });
      assert.deepEqual(removed, []);
      assert.deepEqual(failures.sort(), [first, second].sort());
    } finally {
      chmodSync(f.layout.runs, 0o700);
    }

    // With the folder writable again, the same call clears both.
    const removed = await recoverRuns({ runsDir: f.layout.runs, live: new Set(), clones: [], env: f.env });
    assert.deepEqual([...removed].sort(), [first, second].sort());
    assert.deepEqual(pathsUnder(f.layout.runs), []);
  } finally {
    f.dispose();
  }
});

test('a check that leaves a process in its own session is reported, not silently left', async () => {
  const f = fixture();
  const pidFile = join(f.root, 'escaped.pid');
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    // The check starts a process in a session of its own, which the group kill cannot reach,
    // and that process keeps the run's folder from being removed.
    const escape = [
      'echo report > "$NOVA_REPORT"',
      'r="$(dirname "$(dirname "$(dirname "$NOVA_REPORT")")")"',
      `printf '#!/bin/sh\\nchmod 500 "%s"\\necho $$ > "%s"\\nwhile :; do sleep 1; done\\n' "$r" '${pidFile}' > escape.sh`,
      'chmod +x escape.sh',
      'setsid ./escape.sh &',
      'while [ -w "$r" ]; do sleep 0.01; done',
      'echo escaped',
    ].join('\n');

    const result = await f.run({ head, targetTip: tip, checks: [check('unit', escape)] });
    assert.equal(result.checks[0]?.result, 'PASS');

    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    assert.equal(alive, true, 'the check left a process its group kill cannot reach');

    // The folder it kept unwritable is reported to the caller instead of being dropped quietly.
    assert.equal(result.cleaned, false);
    assert.match(result.cleanup_cause ?? '', /could not be removed/);
    assert.equal(existsSync(join(f.layout.runs, result.run_id)), true);

    process.kill(pid, 'SIGKILL');
  } finally {
    chmodSync(f.layout.runs, 0o700);
    f.dispose();
  }
});

test('a store step that fails still takes the checkout away', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    await assert.rejects(
      f.run({
        head,
        targetTip: tip,
        deps: {
          store: () => {
            throw new Error('the database is busy');
          },
        },
      }),
      /the database is busy/,
    );
    assert.deepEqual(pathsUnder(f.layout.runs), []);
  } finally {
    f.dispose();
  }
});
