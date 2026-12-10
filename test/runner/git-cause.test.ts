/**
 * What git wrote, and which of it is the cause.
 *
 * git's advice lines are not errors: they explain a deprecation, or how to turn themselves off,
 * and the call they come from may still fail afterwards for a reason of its own. Every call nova
 * makes carries the settings that keep that advice quiet, and the first line a failure is
 * reported by is a line that says something about the failure — a `hint:` line would hide it.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitCause, localGitEnv, runGit } from '../../src/runner/git.ts';
import type { CommandResult } from '../../src/process/command.ts';
import { fixture } from './helpers.ts';

test('a git call that reads a graft file answers its own failure, not the deprecation hint', async () => {
  const f = fixture();
  try {
    const head = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const clone = join(f.root, 'grafted.git');
    f.git(f.root, ['clone', '--bare', '--quiet', f.upstream, clone]);

    // A graft that names a commit nobody has: git reads the file, warns that reading it is
    // deprecated, and then fails on the parent it cannot find.
    mkdirSync(join(clone, 'info'), { recursive: true });
    writeFileSync(join(clone, 'info', 'grafts'), `${head} ${'1'.repeat(40)}\n`);

    // A history walk that reads the graft file and then has nothing to walk: one commit is
    // there, the other id names no object at all.
    const result = await runGit(['rev-list', '--parents', head, '1'.repeat(40)], {
      cwd: clone,
      env: localGitEnv(f.env),
      timeoutMs: 30_000,
    });

    assert.notEqual(result.code, 0, 'the call failed');
    assert.equal(result.stderr.includes('hint:'), false, 'no advice line is printed at all');
    const cause = gitCause(result);
    assert.doesNotMatch(cause, /hint:|deprecated/i, 'the cause is not the advice');
    assert.match(cause, /bad object/i, 'the cause is what git said went wrong');
  } finally {
    f.dispose();
  }
});

test('a hint line in the output is never the cause of a failure', () => {
  const result: CommandResult = {
    command: 'git',
    args: ['rev-list'],
    code: 128,
    stdout: '',
    stderr: 'hint: Support for <GIT_DIR>/info/grafts is deprecated\nhint: and will be removed in a future Git version.\nhint:\nfatal: Failed to traverse parents of commit abc\n',
    failure: null,
  };
  assert.equal(gitCause(result), 'fatal: Failed to traverse parents of commit abc');
});
