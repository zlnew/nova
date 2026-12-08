import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { outsiderCommit, pollBox, watchedTip } from './helpers.ts';

/** Every ref one repository holds, so a test can say nothing was written there. */
function refsOf(path: string, env: NodeJS.ProcessEnv): string[] {
  const listed = execFileSync('git', ['-C', path, 'for-each-ref', '--format=%(refname)'], { env, encoding: 'utf8' });
  return listed.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

/**
 * A bare copy of the sandbox's remote, as a stand-in for whatever the owner's copy has configured
 * as its `origin`: a remote that is not the repository's own.
 */
function decoyRemote(box: Awaited<ReturnType<typeof pollBox>>): string {
  const decoy = join(mkdtempSync(join(tmpdir(), `nova-decoy-${String(process.pid)}-`)), 'decoy.git');
  execFileSync('git', ['clone', '--bare', '--quiet', join(box.box.remotes, 'app.git'), decoy], {
    stdio: 'ignore',
    env: box.box.git.env,
  });
  return decoy;
}

test('FR-609.1 the branch watch reads the repository remote and writes nothing into the owner copy', async () => {
  const box = await pollBox();
  try {
    const task = await box.box.create();
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    assert.equal(existsSync(clone), false, 'no run has made the bare clone yet');

    // What the owner's copy has configured as its origin is not the repository's remote, so a
    // watch that read there would compare against a tip the repository does not hold.
    const stale = decoyRemote(box);
    const pushed = outsiderCommit(box, task.source, { 'src/ok.txt': 'somebody else\n' }, 'not Nova');
    execFileSync('git', ['-C', box.box.clone, 'remote', 'set-url', 'origin', stale], { env: box.box.git.env });
    const before = refsOf(box.box.clone, box.box.git.env);

    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.problems, []);

    // The change the repository's remote holds is what the watch judged.
    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.branch, task.source);
    assert.equal(rows[0]?.to_sha, pushed);
    assert.deepEqual(rows[0]?.commits.map((commit) => commit.sha), [pushed]);

    // And the owner's working copy was neither read as the watch's clone nor written into.
    assert.deepEqual(refsOf(box.box.clone, box.box.git.env), before, 'no ref of the owner copy changed');
    assert.equal(existsSync(clone), true, 'the watch made the service clone it reads');
  } finally {
    await box.close();
  }
});

test('FR-609.1 a repository whose clone cannot be made is a problem, not a baseline', async () => {
  const box = await pollBox();
  try {
    const task = await box.box.create();
    const before = refsOf(box.box.clone, box.box.git.env);
    box.db.prepare('UPDATE repos SET remote_url = ? WHERE id = ?').run('git@github.com:acme/missing.git', box.box.repoId);

    const report = await pollWatchedBranches(box.deps());
    assert.equal(report.problems.length, 1, JSON.stringify(report.problems));
    assert.deepEqual(report.outside, []);
    assert.equal(listOutsideWork(box.db).length, 0);
    assert.equal(watchedTip(box, task.source), undefined, 'no tip was written down for a branch nobody read');
    assert.deepEqual(refsOf(box.box.clone, box.box.git.env), before, 'nothing was written into the owner copy');
  } finally {
    await box.close();
  }
});
