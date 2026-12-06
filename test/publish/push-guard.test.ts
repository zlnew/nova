import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { bareClonePath } from '../../src/runner/paths.ts';
import { pushCommit } from '../../src/publish/push.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import type { ServiceLogEntry } from '../../src/service/log.ts';
import { publishBox, type PublishBox, type SubmittedWork } from './helpers.ts';

/**
 * A push goes to a branch that is the task's own and nowhere else: not the branch the remote reads
 * from, and not a branch a live task or a rule merges into. A refusal is decided before git is
 * asked to move a ref, so it leaves the remote as it was and records no attempt of its own.
 */

/** The tip one branch holds on the bare remote, as git sees it. */
function remoteTip(box: PublishBox, branch: string): string {
  return execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-parse', `refs/heads/${branch}`], {
    encoding: 'utf8',
    env: box.box.git.env,
  }).trim();
}

function pushOf(box: PublishBox, work: SubmittedWork, branch: string, config = false) {
  return pushCommit({
    db: box.db,
    clone: bareClonePath(box.layout.clones, box.box.repoId),
    localPath: box.box.clone,
    repoId: box.box.repoId,
    branch,
    commit: work.commit,
    now: new Date(box.clock.now()),
    // The approved rules are read only where the caller has the store they live in.
    ...(config ? { decisions: { blobs: box.blobs } } : {}),
    env: box.env,
  });
}

/** The task and pull request rows as a row written another way would leave them. */
function branchOf(box: PublishBox, work: SubmittedWork, branch: string): void {
  box.db.prepare('UPDATE tasks SET source = ? WHERE id = ?').run(branch, work.task.id);
  box.db.prepare('UPDATE managed_prs SET source = ? WHERE task_id = ?').run(branch, work.task.id);
}

function pushRows(box: PublishBox): Array<Record<string, unknown>> {
  return box.db.prepare('SELECT branch, sha, state FROM pushes ORDER BY rowid').all() as Array<Record<string, unknown>>;
}

test('a commit is never pushed to the branch the remote reads from', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    // A task whose source is the default branch, as a row written without the create check would
    // leave it: the push step asks again, from the remote's own answer for its HEAD.
    branchOf(box, work, 'main');

    const outcome = await pushOf(box, work, 'main');
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', /main is the default branch of acme\/app, so nothing was pushed/);
    assert.equal(remoteTip(box, 'main'), box.box.main, 'the default branch still holds what it held');
    assert.deepEqual(pushRows(box), [], 'a refused push is not recorded as an attempt');
  } finally {
    await box.close();
  }
});

test('a commit is never pushed to a branch a rule merges into', async () => {
  const box = await publishBox();
  try {
    box.box.approveConfig({ rules: [{ source: ['feature/*'], target: ['develop'], merger: 'owner', profile: 'standard' }] });
    const work = await box.work();
    branchOf(box, work, 'develop');

    const outcome = await pushOf(box, work, 'develop', true);
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', /develop matches the target of rule 1 of the approved nova\.yaml/);
    assert.deepEqual(pushRows(box), [], 'a refused push is not recorded as an attempt');
  } finally {
    await box.close();
  }
});

test('a commit is never pushed to a branch a live task merges into', async () => {
  const box = await publishBox();
  try {
    const live = await box.box.create({ source: 'feature/two', target: 'feature/one' });
    const work = await box.work({ task: await box.box.create({ source: 'feature/other' }) });

    // `main` is also the default branch, so this names a branch the store is the only witness of:
    // the target of a live task that is neither the default branch nor a rule's target.
    branchOf(box, work, 'feature/one');
    const outcome = await pushOf(box, work, 'feature/one');
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', new RegExp(`feature/one is the target of the live task ${live.key}`));
    assert.equal(remoteTip(box, 'feature/one'), box.box.feature, 'the target of that task still holds what it held');
    assert.deepEqual(pushRows(box), [], 'a refused push is not recorded as an attempt');
  } finally {
    await box.close();
  }
});

test('a publish step that would push to a shared branch is skipped, and its cause is logged', async () => {
  const box = await publishBox();
  try {
    const logged: ServiceLogEntry[] = [];
    const work = await box.work();
    branchOf(box, work, 'main');

    const outcome = await publishSubmission(
      box.deps({ log: { path: '', write: (entry) => logged.push(entry), close: () => undefined } }),
      work.claimed,
    );
    assert.equal(outcome.kind, 'push-failed', JSON.stringify(outcome));
    const note = logged.find((entry) => entry['event'] === 'pr.push_failed');
    assert.ok(note !== undefined, `no pr.push_failed line: ${JSON.stringify(logged.map((entry) => entry['event']))}`);
    assert.match(String(note['cause']), /main is the default branch of acme\/app/);
    assert.equal(remoteTip(box, 'main'), box.box.main, 'the default branch still holds what it held');
    assert.deepEqual(pushRows(box), [], 'a refused push is not recorded as an attempt');
  } finally {
    await box.close();
  }
});
