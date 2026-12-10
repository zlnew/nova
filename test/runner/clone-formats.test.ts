import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureBareClone, refreshClone, restoreClone } from '../../src/runner/clone.ts';

interface Repo {
  readonly root: string;
  readonly origin: string;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (cwd: string, args: readonly string[]) => string;
}

/** A local repository with one commit, made with the object and ref format a test asks for. */
function repo(init: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Repo {
  const root = mkdtempSync(join(tmpdir(), 'nova-runner-format-'));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@localhost',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@localhost',
    ...extraEnv,
  };
  const git = (cwd: string, args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = join(root, 'origin');
  git(root, ['init', '--quiet', '--initial-branch=main', ...init, origin]);
  writeFileSync(join(origin, 'file.txt'), 'one\n');
  git(origin, ['add', 'file.txt']);
  git(origin, ['commit', '--quiet', '-m', 'one']);
  return { root, origin, head: git(origin, ['rev-parse', 'HEAD']).trim(), env, git };
}

/** Makes the clone, uses it again, resets it as each phase does, and fetches through it. */
async function useClone(r: Repo): Promise<string> {
  const options = {
    clonesDir: join(r.root, 'clones'),
    repoId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    remoteUrl: r.origin,
    localPath: r.origin,
    env: r.env,
  };
  const clone = await ensureBareClone(options);
  await ensureBareClone(options);
  await restoreClone({ clone, remoteUrl: r.origin, localPath: r.origin, env: r.env });
  await refreshClone({ clone, localPath: r.origin, head: r.head, targetTip: r.head, env: r.env });
  assert.equal(r.git(clone, ['rev-parse', 'refs/heads/main']).trim(), r.head);
  return clone;
}

test('resetting a clone keeps the object format a sha256 repository needs', async () => {
  const r = repo(['--object-format=sha256']);
  try {
    assert.equal(r.head.length, 64);
    const clone = await useClone(r);
    assert.equal(r.git(clone, ['rev-parse', '--show-object-format']).trim(), 'sha256');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('resetting a clone keeps the ref storage a reftable clone needs', async () => {
  const r = repo([], { GIT_DEFAULT_REF_FORMAT: 'reftable' });
  try {
    const clone = await useClone(r);
    assert.equal(r.git(clone, ['rev-parse', '--show-ref-format']).trim(), 'reftable');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('resetting a clone keeps only the format settings it knows, and the local refspec', async () => {
  const r = repo(['--object-format=sha256']);
  try {
    const clone = await useClone(r);
    const config = join(clone, 'config');
    r.git(r.root, ['config', '--file', config, 'extensions.worktreeConfig', 'true']);
    r.git(r.root, ['config', '--file', config, 'extensions.partialClone', 'elsewhere']);
    await restoreClone({ clone, remoteUrl: r.origin, localPath: r.origin, env: r.env });

    const after = readFileSync(config, 'utf8');
    assert.doesNotMatch(after, /worktreeconfig|partialclone/i, 'a setting a check could plant is gone');
    assert.match(after, /objectformat = sha256/i);
    assert.equal(
      r.git(clone, ['config', '--get', 'remote.local.fetch']).trim(),
      '+refs/heads/*:refs/remotes/local/*',
    );
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});
