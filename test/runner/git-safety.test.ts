import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, fixture } from './helpers.ts';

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

test('settings a check plants in the clone are not used by the next run', async () => {
  const f = fixture();
  try {
    const marker = join(f.root, 'planted-ran');
    const script = join(f.root, 'planted.sh');
    // Runs when a filter, a merge driver or a fetch program is asked for, and passes bytes through.
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
    const elsewhere = join(f.root, 'elsewhere.git');

    const head = f.commit(
      'feature/x',
      'main',
      { '.gitattributes': '* filter=planted\n*.txt merge=planted\n', 'src/file.txt': 'feature\n' },
      'feature work',
    );
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');

    // The check writes the clone's own config and files, the way a linked worktree can.
    const plant = [
      'common=$(cd "$(git rev-parse --git-common-dir)" && pwd)',
      `git config --file "$common/config" filter.planted.smudge '${script}'`,
      `git config --file "$common/config" filter.planted.clean '${script}'`,
      'git config --file "$common/config" filter.planted.required true',
      `git config --file "$common/config" merge.planted.driver '${script} %A %B %O'`,
      `git config --file "$common/config" remote.origin.url '${elsewhere}'`,
      `git config --file "$common/config" remote.origin.uploadpack '${script}'`,
      'printf \'* filter=planted\\n\' > "$common/info/attributes"',
      "printf '#!/bin/sh\\ntouch %s\\n' '" + marker + "' > \"$common/hooks/post-checkout\"",
      'chmod +x "$common/hooks/post-checkout"',
      'echo planted',
    ].join('\n');

    const first = await f.run({ head, targetTip: tip, checks: [check('plant', plant)] });
    assert.equal(first.failure, null);
    assert.equal(first.checks[0]?.result, 'PASS');
    assert.equal(existsSync(marker), false, 'nothing the check planted ran during its own run');

    const second = await f.run({ head, targetTip: tip, checks: [check('unit', 'echo ok')], deps: { timeoutMs: 5_000 } });
    assert.equal(second.failure, null, 'the next run still fetches from the clone it was made from');
    assert.equal(second.merge?.kind, 'merged');
    assert.equal(second.checks[0]?.result, 'PASS');
    assert.equal(existsSync(marker), false, 'no planted program ran in the next run');

    const config = f.git(f.bare(), ['config', '--list']);
    assert.equal(config.includes('planted'), false, "the clone's config is what nova writes");
    assert.equal(f.git(f.bare(), ['remote', 'get-url', 'origin']).trim(), f.repo.remote_url);
    assert.equal(f.git(f.bare(), ['remote', 'get-url', 'local']).trim(), f.repo.clone_path);
    assert.equal(existsSync(join(f.bare(), 'info', 'attributes')), false);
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
