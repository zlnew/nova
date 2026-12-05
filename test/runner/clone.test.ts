import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureBareClone, refreshClone } from '../../src/runner/clone.ts';
import { runPaths } from '../../src/runner/paths.ts';
import { fixture } from './helpers.ts';

test('the bare clone is made once, with the clone URL as origin and the owner clone as local', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });

    assert.equal(clone, join(f.layout.clones, `${f.repo.id}.git`));
    assert.equal(f.git(clone, ['rev-parse', '--is-bare-repository']).trim(), 'true');
    assert.equal(f.git(clone, ['remote', 'get-url', 'origin']).trim(), f.repo.remote_url);
    assert.equal(f.git(clone, ['remote', 'get-url', 'local']).trim(), f.repo.clone_path);
    const base = f.rev('main');
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), base);

    // A second call reuses it rather than cloning again, and keeps what it holds.
    const main = f.commit('main', 'main', { 'later.txt': 'later\n' }, 'later work');
    const again = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    assert.equal(again, clone);
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), base);

    // Refreshing is what moves it, and it moves to what the remote holds now.
    await refreshClone({ clone, localPath: f.repo.clone_path, head: main, targetTip: main, env: f.env });
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), main);
  } finally {
    f.dispose();
  }
});

test('refreshing fetches the target and the head into the clone', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    const head = f.commit('feature/x', 'main', { 'feature.txt': 'feature\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'target.txt': 'target\n' }, 'target work');

    await refreshClone({ clone, localPath: f.repo.clone_path, head, targetTip: tip, env: f.env });

    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), tip);
    assert.equal(f.git(clone, ['cat-file', '-t', head]).trim(), 'commit');
  } finally {
    f.dispose();
  }
});

test('a commit the clone does not hold is reported, never fetched from somewhere else', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    // Committed in the owner's clone only: no remote holds it, so a fetch cannot find it.
    writeFileSync(join(f.owner, 'private.txt'), 'private\n');
    f.git(f.owner, ['add', 'private.txt']);
    f.git(f.owner, ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'commit', '--quiet', '-m', 'local only']);
    const local = f.git(f.owner, ['rev-parse', 'HEAD']).trim();

    await assert.rejects(
      refreshClone({ clone, localPath: f.repo.clone_path, head: local, targetTip: local, env: f.env }),
      /is not in the clone/,
    );
  } finally {
    f.dispose();
  }
});

test('a clone left half-made is cleared away and made again', async () => {
  const f = fixture();
  try {
    const partial = join(f.layout.clones, `${f.repo.id}.git`);
    mkdirSync(join(partial, 'objects', 'pack'), { recursive: true });
    writeFileSync(join(partial, 'HEAD'), 'ref: refs/heads/main\n');

    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });

    assert.equal(clone, partial);
    assert.equal(f.git(clone, ['rev-parse', '--is-bare-repository']).trim(), 'true');
    assert.equal(f.git(clone, ['remote', 'get-url', 'local']).trim(), f.repo.clone_path);
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), f.rev('main'));
  } finally {
    f.dispose();
  }
});

test('no run or checkout writes into the owner clone', async () => {
  const f = fixture();
  try {
    const marker = join(f.root, 'marker');
    writeFileSync(marker, '');
    const head = f.commit('feature/x', 'main', { 'src/feature.txt': 'feature\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');

    const result = await f.run({ head, targetTip: tip });
    assert.equal(result.failure, null);

    const changed = execFileSync('find', [f.owner, '-newer', marker, '-print'], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line !== '');
    assert.deepEqual(changed, []);
  } finally {
    f.dispose();
  }
});

test('an id that could leave the state directory is refused before any path is used', async () => {
  const f = fixture();
  try {
    await assert.rejects(
      ensureBareClone({
        clonesDir: f.layout.clones,
        repoId: '../escape',
        remoteUrl: f.repo.remote_url,
        localPath: f.repo.clone_path,
        env: f.env,
      }),
      /not an id/,
    );
    assert.throws(() => runPaths(f.layout.runs, '../escape'), /not an id/);
    assert.throws(() => runPaths(f.layout.runs, 'a/b'), /not an id/);
    assert.throws(() => runPaths(f.layout.runs, ''), /not an id/);
    assert.throws(() => runPaths(f.layout.runs, '.'), /not an id/);
    assert.throws(() => runPaths(f.layout.runs, '..'), /not an id/);
    assert.throws(() => runPaths(f.layout.runs, 'RP0000000000000000000000\n'), /not an id/);
  } finally {
    f.dispose();
  }
});
