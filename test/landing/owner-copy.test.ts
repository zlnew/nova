import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import type { PublishBox } from '../publish/helpers.ts';
import { prRow } from '../stale/helpers.ts';
import { landingRow, landingRows, mergingBox, ownerMerge, pollOf, taskOf, verifiedWork } from './helpers.ts';

/** Every ref one repository holds, so a test can say nothing was written there. */
function refsOf(path: string, env: NodeJS.ProcessEnv): string[] {
  const listed = execFileSync('git', ['-C', path, 'for-each-ref', '--format=%(refname)'], { env, encoding: 'utf8' });
  return listed.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

/** The URL the repo row names as its remote, which is what a clone the service makes holds. */
function remoteUrlOf(box: PublishBox): string {
  const row = box.db.prepare('SELECT remote_url FROM repos WHERE id = ?').get(box.box.repoId) as
    | Record<string, unknown>
    | undefined;
  assert.ok(row !== undefined, 'the repo row is there');
  return String(row['remote_url']);
}

/**
 * A bare copy of the sandbox's remote taken now, as a stand-in for whatever the owner's copy has
 * configured as its `origin`: a repository that is not where the merge landed.
 */
function decoyRemote(box: PublishBox): string {
  const decoy = join(mkdtempSync(join(tmpdir(), `nova-decoy-${String(process.pid)}-`)), 'decoy.git');
  execFileSync('git', ['clone', '--bare', '--quiet', join(box.box.remotes, 'app.git'), decoy], {
    stdio: 'ignore',
    env: box.box.git.env,
  });
  return decoy;
}

test('FR-608.1 a landing is read in the service clone, from the repository remote, and never in the owner copy', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    assert.equal(existsSync(clone), true, 'the service clone is there');
    // No run has made the clone this cycle reads in, so the read has to make it.
    rmSync(clone, { recursive: true, force: true });

    // The owner's copy points its `origin` at a copy of the remote taken before the merge, so a
    // read there would look for the merge commit in a repository that never received it.
    const stale = decoyRemote(box);
    execFileSync('git', ['-C', box.box.clone, 'remote', 'set-url', 'origin', stale], { env: box.box.git.env });
    const before = refsOf(box.box.clone, box.box.git.env);

    const merged = await ownerMerge(box, work);
    const report = await pollOf(box);
    assert.deepEqual(report.problems, []);

    // The landing was recognised, which it can only be from the commit the repository's remote
    // holds: the read went there.
    const row = landingRow(box.db, work);
    assert.equal(row['merge_commit_sha'], merged);
    assert.equal(row['verdict'], 'verified', JSON.stringify(row));
    assert.equal(taskOf(box, work).state, 'COMPLETED');

    // And the owner's working copy was neither read as the landing's clone nor written into.
    assert.deepEqual(refsOf(box.box.clone, box.box.git.env), before, 'no ref of the owner copy changed');
    assert.equal(existsSync(clone), true, 'the landing read made the service clone');
    assert.equal(
      execFileSync('git', ['-C', clone, 'remote', 'get-url', 'origin'], { env: box.box.git.env, encoding: 'utf8' }).trim(),
      remoteUrlOf(box),
      'the clone the read ran in holds the repository remote, not the copy origin',
    );
  } finally {
    await box.close();
  }
});

test('FR-411.1 a landing whose clone cannot be made is not recorded, and the next cycle reads it again', async () => {
  const box = await mergingBox({ merger: 'owner' });
  try {
    const work = await verifiedWork(box);
    await pollOf(box);
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    const remote = remoteUrlOf(box);
    rmSync(clone, { recursive: true, force: true });
    // A remote that holds none of this repository: the clone cannot be made from it.
    box.db.prepare('UPDATE repos SET remote_url = ? WHERE id = ?').run('git@github.com:acme/missing.git', box.box.repoId);
    const before = refsOf(box.box.clone, box.box.git.env);

    const merged = await ownerMerge(box, work);
    const report = await pollOf(box);
    assert.ok(report.problems.length > 0, 'a clone that cannot be made is a problem, not a landing');
    assert.deepEqual(landingRows(box.db), [], 'nothing is recorded about a landing nobody could read');
    assert.notEqual(String(prRow(box.db, work.task.id)['state']), 'merged', 'the read did not consume the merge');
    assert.notEqual(taskOf(box, work).state, 'COMPLETED');
    assert.deepEqual(listOutsideWork(box.db), []);
    assert.deepEqual(refsOf(box.box.clone, box.box.git.env), before, 'nothing was written into the owner copy');
    assert.equal(existsSync(clone), false, 'no clone was left where the service reads one');

    // The remote is reachable again, and what the earlier cycle could not read it reads now.
    box.db.prepare('UPDATE repos SET remote_url = ? WHERE id = ?').run(remote, box.box.repoId);
    const again = await pollOf(box);
    assert.deepEqual(again.problems, []);
    const row = landingRow(box.db, work);
    assert.equal(row['merge_commit_sha'], merged);
    assert.equal(row['verdict'], 'verified', JSON.stringify(row));
    assert.equal(taskOf(box, work).state, 'COMPLETED');
  } finally {
    await box.close();
  }
});
