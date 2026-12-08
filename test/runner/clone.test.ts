import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bareClones, cloneTempPath, ensureBareClone, refreshClone, restoreClone } from '../../src/runner/clone.ts';
import { runPaths } from '../../src/runner/paths.ts';
import { fixture } from './helpers.ts';

/** The URL a clone's config names as `origin`, or null when there is no config to read yet. */
function originOf(config: string): string | null {
  let text: string;
  try {
    text = readFileSync(config, 'utf8');
  } catch {
    return null;
  }
  const section = /\[remote "origin"\]([^[]*)/.exec(text);
  if (section === null) return null;
  const url = /^\s*url\s*=\s*(.*)$/m.exec(section[1] ?? '');
  return url === null ? null : (url[1] ?? '').trim();
}

/** A git that takes its time over the call naming the remote as the clone's origin. */
function slowOriginGit(root: string): string {
  const bin = join(root, 'bin-slow-origin');
  mkdirSync(bin, { recursive: true });
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\ncase "$*" in *remote.origin.url*) sleep 0.5 ;; esac\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  return bin;
}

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

test('a check cut short by a stop leaves the clone where it is', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    const refs = f.git(clone, ['rev-parse', 'refs/heads/main']).trim();

    await assert.rejects(
      ensureBareClone({
        clonesDir: f.layout.clones,
        repoId: f.repo.id,
        remoteUrl: f.repo.remote_url,
        localPath: f.repo.clone_path,
        env: f.env,
        signal: AbortSignal.abort(),
      }),
      /could not (check the clone|put)/,
    );

    assert.equal(existsSync(clone), true, 'a stopped check deletes nothing');
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), refs);
  } finally {
    f.dispose();
  }
});

test('a probe that gave no answer leaves the clone where it is', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });

    // A git that answers everything but the probe, which hangs past the call's timeout: git
    // never finished, so nothing is known about the folder.
    const bin = join(f.root, 'bin-slow-probe');
    mkdirSync(bin, { recursive: true });
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--is-bare-repository" ]; then sleep 5; exit 0; fi\ndone\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );

    await assert.rejects(
      ensureBareClone({
        clonesDir: f.layout.clones,
        repoId: f.repo.id,
        remoteUrl: f.repo.remote_url,
        localPath: f.repo.clone_path,
        env: { ...f.env, PATH: `${bin}:${f.env['PATH'] ?? ''}` },
        timeoutMs: 300,
      }),
      /could not check the clone/,
    );

    assert.equal(existsSync(clone), true, 'a probe that gave no answer deletes nothing');
  } finally {
    f.dispose();
  }
});

test('a run aborted while it waits for the clone deletes nothing', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const first = await f.run({ head, targetTip: tip });
    assert.equal(first.failure, null);
    const refs = f.git(f.bare(), ['rev-parse', 'refs/heads/main']).trim();

    // A clone lock another run holds: this run waits, and the stop arrives while it waits.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocking = {
      withClone: async <T>(_clone: string, work: () => Promise<T>): Promise<T> => {
        await held;
        return work();
      },
      withRemote: async <T>(_clone: string, work: () => Promise<T>): Promise<T> => work(),
    };
    const control = new AbortController();
    const pending = f.run({ head, targetTip: tip, deps: { locks: blocking, signal: control.signal } });
    control.abort();
    release();
    const result = await pending;

    assert.match(result.failure ?? '', /cancelled/);
    assert.equal(result.merge, null);
    assert.equal(existsSync(f.bare()), true, 'the clone survives a stop that arrives while waiting');
    assert.equal(f.git(f.bare(), ['rev-parse', 'refs/heads/main']).trim(), refs);
  } finally {
    f.dispose();
  }
});

test('a file where the clone belongs is cleared away and the clone made', async () => {
  const f = fixture();
  try {
    const clone = join(f.layout.clones, `${f.repo.id}.git`);
    mkdirSync(f.layout.clones, { recursive: true });
    writeFileSync(clone, 'not a clone\n');

    const made = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });

    assert.equal(made, clone);
    assert.equal(f.git(clone, ['rev-parse', '--is-bare-repository']).trim(), 'true');
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), f.rev('main'));
  } finally {
    f.dispose();
  }
});

test('a clone is never readable under its name before its origin is the remote', async () => {
  const f = fixture();
  try {
    const clone = join(f.layout.clones, `${f.repo.id}.git`);
    const config = join(clone, 'config');
    // The window this test looks for is the one between git writing the clone and nova naming
    // the remote as its origin, so that call is made slow enough to be seen.
    const bin = slowOriginGit(f.root);

    // Distinct values only: the loop reads thousands of times, and a failure that collected
    // every reading would spend minutes and gigabytes printing it.
    const wrong = new Set<string>();
    let watching = true;
    const watcher = (async (): Promise<void> => {
      while (watching) {
        const origin = existsSync(clone) ? originOf(config) : null;
        if (origin !== null && origin !== f.repo.remote_url) wrong.add(origin);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    try {
      const made = await ensureBareClone({
        clonesDir: f.layout.clones,
        repoId: f.repo.id,
        remoteUrl: f.repo.remote_url,
        localPath: f.repo.clone_path,
        seed: 'local',
        env: { ...f.env, PATH: `${bin}:${f.env['PATH'] ?? ''}` },
      });
      assert.equal(made, clone);
    } finally {
      watching = false;
      await watcher;
    }

    assert.deepEqual(
      [...wrong],
      [],
      'the folder under the clone name was never one whose origin is anything but the remote',
    );
    assert.equal(originOf(config), f.repo.remote_url, 'the clone is under its name with the remote as origin');
  } finally {
    f.dispose();
  }
});

test('two callers that make the same clone at once both end with the one clone', async () => {
  const f = fixture();
  try {
    const clone = join(f.layout.clones, `${f.repo.id}.git`);
    const options = {
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    };

    const [first, second] = await Promise.all([ensureBareClone(options), ensureBareClone(options)]);

    assert.equal(first, clone);
    assert.equal(second, clone);
    assert.equal(f.git(clone, ['rev-parse', '--is-bare-repository']).trim(), 'true');
    assert.equal(f.git(clone, ['remote', 'get-url', 'origin']).trim(), f.repo.remote_url);
    assert.equal(f.git(clone, ['remote', 'get-url', 'local']).trim(), f.repo.clone_path);
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), f.rev('main'));
    assert.deepEqual(readdirSync(f.layout.clones), [`${f.repo.id}.git`], 'nothing a caller built beside it stays');
  } finally {
    f.dispose();
  }
});

test('a clone that fails leaves nothing behind under the clones folder', async () => {
  const f = fixture();
  try {
    await assert.rejects(
      ensureBareClone({
        clonesDir: f.layout.clones,
        repoId: f.repo.id,
        remoteUrl: f.repo.remote_url,
        localPath: join(f.root, 'not-a-working-copy'),
        seed: 'local',
        env: f.env,
      }),
      /could not clone/,
    );

    assert.equal(existsSync(join(f.layout.clones, `${f.repo.id}.git`)), false);
    assert.deepEqual(existsSync(f.layout.clones) ? readdirSync(f.layout.clones) : [], []);
  } finally {
    f.dispose();
  }
});

test('a half-built folder a dead process left is cleared away, and a live one is left alone', async () => {
  const f = fixture();
  try {
    mkdirSync(f.layout.clones, { recursive: true });
    // One folder a process that is gone was building the clone in, and one a live process is
    // building it in right now, which is what two callers making the same clone look like.
    const abandoned = cloneTempPath(f.layout.clones, f.repo.id, 9_999_999);
    const building = cloneTempPath(f.layout.clones, f.repo.id);
    for (const folder of [abandoned, building]) {
      mkdirSync(join(folder, 'objects'), { recursive: true });
      writeFileSync(join(folder, 'config'), '[core]\n\tbare = true\n');
    }

    assert.deepEqual(bareClones(f.layout.clones), [], 'a folder a clone is built in is not one of the clones');

    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });

    assert.equal(clone, join(f.layout.clones, `${f.repo.id}.git`));
    assert.equal(existsSync(abandoned), false, 'the folder the dead process left is gone');
    assert.equal(existsSync(building), true, 'the folder a live process is building in stays');
  } finally {
    f.dispose();
  }
});

test('a reset that fails leaves the clone settings as they were', async () => {
  const f = fixture();
  try {
    const clone = await ensureBareClone({
      clonesDir: f.layout.clones,
      repoId: f.repo.id,
      remoteUrl: f.repo.remote_url,
      localPath: f.repo.clone_path,
      env: f.env,
    });
    f.git(clone, ['config', 'nova.sentinel', 'kept']);

    // A git that answers everything but writing the clone's new config.
    const bin = join(f.root, 'bin-no-config-write');
    mkdirSync(bin, { recursive: true });
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *".nova-tmp"*) exit 1 ;; esac\nexec '${real}' "$@"\n`, {
      mode: 0o755,
    });

    await assert.rejects(
      restoreClone({
        clone,
        remoteUrl: f.repo.remote_url,
        localPath: f.repo.clone_path,
        env: { ...f.env, PATH: `${bin}:${f.env['PATH'] ?? ''}` },
      }),
      /could not put the config/,
    );

    // The settings the clone had are still there, and nothing half-written is left beside them.
    assert.equal(f.git(clone, ['config', '--get', 'nova.sentinel']).trim(), 'kept');
    assert.equal(f.git(clone, ['remote', 'get-url', 'origin']).trim(), f.repo.remote_url);
    assert.equal(existsSync(join(clone, 'config.nova-tmp')), false);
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
