/**
 * What the real service does with a merge result and with a pass that goes wrong.
 *
 * A run that merged the target into its head publishes that merge result on the task branch
 * (FR-601.2). The step reads the approved config out of the state directory, so the service has
 * to hand the publishing steps the store it owns; a service that does not cannot push a merge
 * result at all, and the pull request stays on the head nobody merged.
 *
 * The retry pass walks every pull request whose GitHub side has not happened. One of them
 * failing is one pull request's problem: the others are still published in the same pass.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { publishSubmission, resumePublishing } from '../../src/publish/publish.ts';
import { VERSION } from '../../src/cli/version.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import { openDatabase } from '../../src/store/db.ts';
import type { BlobStore } from '../../src/store/blobs.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import { waitFor } from '../process/helpers.ts';
import { runRow, targetCommit } from '../stale/helpers.ts';

/** How often the service under test looks at the world. */
const POLL_MS = 300;

/** A long enough wait for the cycles below, on a loaded machine. */
const CYCLE_TIMEOUT_MS = 30_000;

/**
 * A passing change whose target moved before the run, so the run's merge result is a commit of
 * its own that has to be pushed before anything is said about it.
 */
async function workWithMergeResult(box: PublishBox, mark = 'one'): Promise<SubmittedWork> {
  const work = await box.work();
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  targetCommit(box, { [`target-${mark}.txt`]: `work on the target, ${mark}\n` });
  const verified = await box.verify(work.claimed);
  assert.equal(
    verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
    'verified',
    JSON.stringify(verified.finished),
  );
  return work;
}

/**
 * Copies the box's rows and the bytes its config was approved in into the state directory, and
 * runs `work` against the store the service is writing.
 */
async function withServiceOn(box: PublishBox, work: (db: DatabaseSync) => Promise<void>): Promise<void> {
  mkdirSync(box.layout.home, { recursive: true, mode: 0o700 });
  cpSync(box.box.blobsRoot, box.layout.blobs, { recursive: true });
  box.db.exec(`VACUUM INTO '${box.layout.database.replaceAll("'", "''")}'`);
  chmodSync(box.layout.home, 0o700);
  let service: RunningService | undefined;
  let db: DatabaseSync | undefined;
  try {
    service = await startService({ version: VERSION, layout: box.layout, env: box.env, pollIntervalMs: POLL_MS });
    db = openDatabase(box.layout.database);
    await work(db);
  } finally {
    db?.close();
    if (service !== undefined) await service.close();
  }
}

/** One row of the store the service is writing, or undefined. */
function row(db: DatabaseSync, sql: string, ...params: string[]): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
}

/** Whether `commit` is on the branch the bare remote holds. */
function onRemote(box: PublishBox, branch: string, commit: string): boolean {
  try {
    execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'merge-base', '--is-ancestor', commit, `refs/heads/${branch}`], {
      env: box.box.git.env,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/** A store that cannot be read once, then behaves: a state directory a call could not reach. */
function storeFailingOnce(real: BlobStore): BlobStore {
  let reads = 0;
  return {
    root: real.root,
    put: (bytes) => real.put(bytes),
    path: (digest) => real.path(digest),
    get: (digest) => {
      reads += 1;
      if (reads === 1) throw new Error('the state directory could not be read');
      return real.get(digest);
    },
  };
}

test('FR-601.2 the service pushes the merge result of a run whose target moved before it was verified', async () => {
  const box = await publishBox();
  try {
    const work = await workWithMergeResult(box);
    const runId = work.claimed.run.id;
    const merge = String(runRow(box.db, runId).merge_result);
    assert.notEqual(merge, work.commit, 'the run merged the target into the head');
    assert.equal(runRow(box.db, runId).published, null, 'nothing is published until the service does it');
    assert.equal(onRemote(box, work.task.source, merge), false, 'the branch holds the submitted head, not the merge result');

    await withServiceOn(box, async (db) => {
      await waitFor(
        () => row(db, 'SELECT published FROM runs WHERE id = ?', runId)?.['published'] === merge,
        CYCLE_TIMEOUT_MS,
        'the service to push the merge result',
      );
      assert.equal(
        row(db, 'SELECT state FROM pushes WHERE sha = ? ORDER BY rowid DESC LIMIT 1', merge)?.['state'],
        'done',
        JSON.stringify(db.prepare('SELECT branch, state FROM pushes WHERE sha = ?').all(merge)),
      );
    });

    assert.equal(onRemote(box, work.task.source, merge), true, 'the task branch holds the merge result');
  } finally {
    await box.close();
  }
});

test('FR-601.2 a publish that throws for one pull request does not keep the others from being published', async () => {
  const box = await publishBox();
  try {
    const first = await workWithMergeResult(box, 'one');
    const second = await workWithMergeResult(box, 'two');
    const firstMerge = String(runRow(box.db, first.claimed.run.id).merge_result);
    const secondMerge = String(runRow(box.db, second.claimed.run.id).merge_result);
    assert.equal(runRow(box.db, first.claimed.run.id).published, null);
    assert.equal(runRow(box.db, second.claimed.run.id).published, null);

    const outcomes = await resumePublishing({ ...box.deps(), blobs: storeFailingOnce(box.blobs) });

    assert.deepEqual(
      outcomes.map((outcome) => outcome.kind),
      ['failed', 'status'],
      JSON.stringify(outcomes),
    );
    assert.match(outcomes[0]?.kind === 'failed' ? outcomes[0].cause : '', /could not be read/);

    // The pull request that could not be published keeps its place for the next pass, and the
    // one behind it was published in this one.
    assert.equal(runRow(box.db, first.claimed.run.id).published, null);
    assert.equal(runRow(box.db, second.claimed.run.id).published, secondMerge);
    assert.equal(onRemote(box, second.task.source, secondMerge), true);
    assert.equal(onRemote(box, first.task.source, firstMerge), false);

    // And nothing was lost: the next pass publishes the one that failed.
    await resumePublishing(box.deps());
    assert.equal(runRow(box.db, first.claimed.run.id).published, firstMerge);
    assert.equal(onRemote(box, first.task.source, firstMerge), true);
  } finally {
    await box.close();
  }
});
