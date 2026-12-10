import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkoutAndMerge } from '../../src/runner/merge.ts';
import { fixture, type Fixture } from './helpers.ts';

/** The merge result a run reports, refusing a shape the test did not expect. */
function merged(result: { merge: unknown }): { commit: string; tree: string; parents: readonly [string, string] } {
  const merge = result.merge as { kind?: unknown } | null;
  assert.equal(merge?.kind, 'merged');
  return merge as unknown as { commit: string; tree: string; parents: readonly [string, string] };
}

test('FR-402.1 a fresh checkout holds the merge of the head and the target tip', async () => {
  const f: Fixture = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'src/feature.txt': 'feature\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');

    let checkout = '';
    let checkedOut = '';
    let merged_files: string[] = [];
    const result = await f.run({
      head,
      targetTip: tip,
      deps: {
        store: (evidence) => {
          checkout = join(f.layout.runs, evidence.run_id, 'wt');
          checkedOut = f.git(checkout, ['rev-parse', 'HEAD']).trim();
          merged_files = f.git(checkout, ['ls-files'])
            .split('\n')
            .filter((line) => line !== '');
        },
      },
    });

    const merge = merged(result);
    assert.deepEqual(merge.parents, [head, tip], 'the merge has the head first and the target tip second');
    assert.notEqual(merge.commit, head);
    assert.deepEqual(merged_files.sort(), ['README.md', 'src/feature.txt', 'src/target.txt']);

    // The evidence step ran while the merge result was on disk, in that checkout.
    assert.equal(checkedOut, merge.commit);

    // The tree is the merge commit's, read from the clone the run built.
    assert.equal(f.git(f.bare(), ['rev-parse', `${merge.commit}^{tree}`]).trim(), merge.tree);
    assert.equal(f.git(f.bare(), ['rev-parse', `${merge.commit}^1`]).trim(), head);
    assert.equal(f.git(f.bare(), ['rev-parse', `${merge.commit}^2`]).trim(), tip);
  } finally {
    f.dispose();
  }
});

test('FR-402.1 the merge commit is made by Nova, not by any configured identity', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'src/feature.txt': 'feature\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const result = await f.run({ head, targetTip: tip });
    const merge = merged(result);

    const authors = f.git(f.bare(), ['log', '-1', '--format=%an <%ae>|%cn <%ce>', merge.commit]).trim();
    assert.equal(authors, 'Nova <nova@localhost>|Nova <nova@localhost>');
  } finally {
    f.dispose();
  }
});

test('FR-402.1 when the head already contains the target tip, the merge result is the head', async () => {
  const f = fixture();
  try {
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const head = f.commit('feature/x', 'main', { 'src/feature.txt': 'feature\n' }, 'feature work');

    const result = await f.run({ head, targetTip: tip });
    assert.equal(result.merge?.kind, 'head');
    assert.equal(result.merge?.commit, head);
    assert.equal(result.merge?.tree, f.git(f.bare(), ['rev-parse', `${head}^{tree}`]).trim());
    // No merge commit was made between the target tip and the head.
    assert.equal(f.git(f.bare(), ['rev-list', '--merges', `${tip}..${head}`]).trim(), '');
  } finally {
    f.dispose();
  }
});

test('FR-402.1 a head equal to the target tip is its own merge result', async () => {
  const f = fixture();
  try {
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const result = await f.run({ head: tip, targetTip: tip });
    assert.equal(result.merge?.kind, 'head');
    assert.equal(result.merge?.commit, tip);
  } finally {
    f.dispose();
  }
});

test('what was verified is read from the merge commit by its sha, after the checkout is gone', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'nova.yaml': 'version: 1\nchecks: {}\n' }, 'a config on the head');
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');

    const result = await f.run({ head, targetTip: tip });
    const merge = merged(result);

    // The caller reads the merge result out of the clone the run names, by the commit's sha,
    // because a check may have changed the worktree and its HEAD.
    assert.equal(result.clone, f.bare());
    assert.equal(f.git(result.clone, ['show', `${merge.commit}:nova.yaml`]).trim(), 'version: 1\nchecks: {}');
    assert.equal(f.git(result.clone, ['rev-parse', `${merge.commit}^{tree}`]).trim(), merge.tree);
    assert.equal(existsSync(join(f.layout.runs, result.run_id, 'wt')), false);
  } finally {
    f.dispose();
  }
});

test('FR-402.2 a conflicting merge fails the run and lists every conflicting path', async () => {
  const f = fixture();
  try {
    f.commit('main', 'main', { 'a b.txt': 'base\n', 'we\nird.txt': 'base\n', 'ok.txt': 'base\n' }, 'base files');
    const head = f.commit(
      'feature/x',
      'main',
      { 'a b.txt': 'feature\n', 'we\nird.txt': 'feature\n' },
      'feature work',
    );
    const tip = f.commit('main', 'main', { 'a b.txt': 'target\n', 'we\nird.txt': 'target\n' }, 'target work');

    const result = await f.run({ head, targetTip: tip });
    assert.equal(result.merge?.kind, 'conflict');
    assert.deepEqual([...(result.merge?.paths ?? [])].sort(), ['a b.txt', 'we\nird.txt']);
    assert.deepEqual(result.checks, [], 'no check runs on a merge result that does not exist');
    assert.equal(result.failure, null);
  } finally {
    f.dispose();
  }
});

const GIT_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];

/**
 * Two histories that share no commit, in one repository a clone can be made of.
 *
 * `main` and `unrelated` are orphan branches of each other: they hold different files and have
 * no commit in common, which is what a commit built somewhere else and pasted in looks like.
 */
function unrelatedWorld(): {
  readonly root: string;
  readonly seed: string;
  readonly main: string;
  readonly orphan: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (cwd: string, args: readonly string[]) => string;
} {
  const root = mkdtempSync(join(tmpdir(), `nova-unrelated-${String(process.pid)}-`));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: root,
    TMPDIR: tmpdir(),
    LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (cwd: string, args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  git(seed, ['init', '--quiet', '-b', 'main']);
  writeFileSync(join(seed, 'README.md'), 'base\n');
  git(seed, [...GIT_IDENTITY, 'add', 'README.md']);
  git(seed, [...GIT_IDENTITY, 'commit', '--quiet', '-m', 'base']);
  const main = git(seed, ['rev-parse', 'HEAD']);

  git(seed, ['checkout', '--quiet', '--orphan', 'unrelated']);
  git(seed, ['rm', '--quiet', '-rf', '.']);
  writeFileSync(join(seed, 'elsewhere.txt'), 'built somewhere else\n');
  git(seed, [...GIT_IDENTITY, 'add', '-A']);
  git(seed, [...GIT_IDENTITY, 'commit', '--quiet', '-m', 'an unrelated history']);
  const orphan = git(seed, ['rev-parse', 'HEAD']);
  git(seed, ['checkout', '--quiet', 'main']);
  return { root, seed, main, orphan, env, git };
}

test('a commit that shares no history with the target is not merged, and is judged as unrelated', async () => {
  const world = unrelatedWorld();
  try {
    const clone = join(world.root, 'clone');
    const worktree = join(world.root, 'wt');
    world.git(world.root, ['clone', '--quiet', `file://${world.seed}`, clone]);

    const result = await checkoutAndMerge({
      clone,
      worktree,
      head: world.orphan,
      targetTip: world.main,
      env: world.env,
      timeoutMs: 30_000,
    });

    assert.equal(result.failure, null, 'nothing about an unrelated commit is a runner failure');
    assert.equal(result.outcome?.kind, 'unrelated');
  } finally {
    rmSync(world.root, { recursive: true, force: true });
  }
});

test('a shallow clone does not turn a history it never fetched into an unrelated verdict', async () => {
  const world = unrelatedWorld();
  try {
    const clone = join(world.root, 'shallow');
    const worktree = join(world.root, 'wt');
    world.git(world.root, ['clone', '--quiet', '--depth', '1', '--branch', 'unrelated', `file://${world.seed}`, clone]);
    world.git(clone, ['fetch', '--quiet', '--depth', '1', 'origin', 'main']);
    assert.equal(world.git(clone, ['rev-parse', '--is-shallow-repository']), 'true');

    const result = await checkoutAndMerge({
      clone,
      worktree,
      head: world.orphan,
      targetTip: world.main,
      env: world.env,
      timeoutMs: 30_000,
    });

    assert.equal(result.outcome, null, 'a shallow clone explains nothing, so it decides nothing');
    assert.match(String(result.failure), /shallow/);
  } finally {
    rmSync(world.root, { recursive: true, force: true });
  }
});

test('a boundary outside both histories does not stop an unrelated verdict', async () => {
  const world = unrelatedWorld();
  try {
    world.git(world.seed, ['checkout', '--quiet', '--orphan', 'stale']);
    for (const text of ['one', 'two']) {
      writeFileSync(join(world.seed, 'stale.txt'), `${text}\n`);
      world.git(world.seed, [...GIT_IDENTITY, 'add', '-A']);
      world.git(world.seed, [...GIT_IDENTITY, 'commit', '--quiet', '-m', `stale ${text}`]);
    }
    world.git(world.seed, ['checkout', '--quiet', 'main']);

    const clone = join(world.root, 'partly');
    world.git(world.root, ['clone', '--quiet', '--single-branch', '--branch', 'main', `file://${world.seed}`, clone]);
    world.git(clone, ['fetch', '--quiet', 'origin', 'unrelated']);
    world.git(clone, ['fetch', '--quiet', '--depth', '1', 'origin', 'stale']);
    assert.equal(world.git(clone, ['rev-parse', '--is-shallow-repository']), 'true');

    const result = await checkoutAndMerge({
      clone,
      worktree: join(world.root, 'wt'),
      head: world.orphan,
      targetTip: world.main,
      env: world.env,
      timeoutMs: 30_000,
    });

    assert.equal(result.failure, null, 'both histories are complete, so the question has an answer');
    assert.equal(result.outcome?.kind, 'unrelated');
  } finally {
    rmSync(world.root, { recursive: true, force: true });
  }
});
