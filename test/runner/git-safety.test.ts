import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './helpers.ts';

/** A script that records that it ran, then fails: a program nothing may run during a run. */
function hostileScript(path: string, marker: string): void {
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$0" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
}

/**
 * A user config of the kind a developer machine really has: a signing key, hooks, a filesystem
 * monitor and a content filter, each of which is a program git would run on somebody's behalf.
 */
function hostileConfig(root: string, marker: string): void {
  const home = join(root, 'owner-home');
  mkdirSync(home, { recursive: true });

  const hooks = join(root, 'hostile-hooks');
  mkdirSync(hooks, { recursive: true });
  for (const hook of ['post-checkout', 'post-merge', 'post-commit', 'prepare-commit-msg', 'pre-merge-commit', 'reference-transaction']) {
    hostileScript(join(hooks, hook), marker);
  }

  const gpg = join(root, 'hostile-gpg');
  hostileScript(gpg, marker);
  const fsmonitor = join(root, 'hostile-fsmonitor');
  hostileScript(fsmonitor, marker);
  const smudge = join(root, 'hostile-smudge');
  hostileScript(smudge, marker);
  const clean = join(root, 'hostile-clean');
  hostileScript(clean, marker);

  writeFileSync(
    join(home, 'gitconfig'),
    [
      '[user]',
      '\tname = Somebody Else',
      '\temail = somebody@example.test',
      '[commit]',
      '\tgpgsign = true',
      '[gpg]',
      `\tprogram = ${gpg}`,
      '[core]',
      `\thooksPath = ${hooks}`,
      `\tfsmonitor = ${fsmonitor}`,
      '[filter "hostile"]',
      `\tsmudge = ${smudge}`,
      `\tclean = ${clean}`,
      '\trequired = true',
      '[credential]',
      `\thelper = ${gpg}`,
      '',
    ].join('\n'),
  );
}

test('a run checkout and merge run no hook, no signing key and no configured program', async () => {
  const f = fixture();
  try {
    const marker = join(f.root, 'hostile-ran');
    hostileConfig(f.root, marker);

    // Content that asks for the filter by name, so a checkout that read the user config would run it.
    const head = f.commit(
      'feature/x',
      'main',
      { '.gitattributes': '* filter=hostile\n', 'src/feature.txt': 'feature\n' },
      'feature work',
    );
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');

    const started = Date.now();
    const result = await f.run({ head, targetTip: tip });
    const took = Date.now() - started;

    assert.equal(result.failure, null);
    assert.equal(result.merge?.kind, 'merged');
    assert.ok(took < 20_000, `the run ended after ${String(took)} ms`);

    // The merge commit is Nova's, not the name the user config would have given it.
    const author = f.git(f.bare(), ['log', '-1', '--format=%an <%ae>', result.merge?.commit ?? 'HEAD']).trim();
    assert.equal(author, 'Nova <nova@localhost>');

    // Nothing the user config names ran: no hook, no gpg, no filter, no fsmonitor.
    assert.equal(existsSync(marker), false, 'no program named by the git config ran');
  } finally {
    f.dispose();
  }
});

test('a checkout of content the user config would filter keeps the bytes that were committed', async () => {
  const f = fixture();
  try {
    const marker = join(f.root, 'hostile-ran');
    hostileConfig(f.root, marker);

    const head = f.commit(
      'feature/x',
      'main',
      { '.gitattributes': '* filter=hostile\n', 'src/feature.txt': 'raw bytes\n' },
      'feature work',
    );
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');

    let checkedOut = '';
    const result = await f.run({
      head,
      targetTip: tip,
      deps: {
        store: (evidence) => {
          const worktree = join(f.layout.runs, evidence.run_id, 'wt');
          checkedOut = readFileSync(join(worktree, 'src', 'feature.txt'), 'utf8');
        },
      },
    });

    assert.equal(result.failure, null);
    assert.equal(checkedOut, 'raw bytes\n');
  } finally {
    f.dispose();
  }
});
