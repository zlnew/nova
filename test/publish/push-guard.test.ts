import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { bareClonePath } from '../../src/runner/paths.ts';
import { pushCommit } from '../../src/publish/push.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import type { ServiceLogEntry } from '../../src/service/log.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { publishBox, type PublishBox, type SubmittedWork } from './helpers.ts';

/**
 * A push goes to a branch that is the task's own and nowhere else: not the branch the remote reads
 * from, not a branch a live task or a rule merges into, and not a branch another live task's open
 * pull request is on. A refusal is decided before git is asked to move a ref, so it leaves the
 * remote as it was and records no attempt of its own.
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
    taskId: work.task.id,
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

test('a commit is never pushed to the branch of another live task\'s open pull request', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/shared', objective: 'task A' });
    // A second live task on that branch is refused at create, so it is written into the store.
    const made = await box.box.create({ source: 'feature/other', objective: 'task B' });
    box.db.prepare('UPDATE tasks SET source = ? WHERE id = ?').run('feature/shared', made.id);
    const second = loadTask(box.db, made.key);
    const one = await box.work({ task: first });
    assert.equal((await publishSubmission(box.deps(), one.claimed)).kind, 'published');

    // A second task whose commit does not descend from what the branch holds would rewrite the
    // head the first task's verification is about, and take over its pull request.
    const two = await box.work({ task: second, from: 'target' });
    const outcome = await publishSubmission(box.deps(), two.claimed);
    assert.equal(outcome.kind, 'push-failed', JSON.stringify(outcome));
    assert.match(outcome.cause, /feature\/shared is the source branch of the live task APP-1, which has its pull request 1/);
    assert.equal(remoteTip(box, 'feature/shared'), one.commit, 'the live task keeps the branch');
    const numbers = (box.db.prepare('SELECT number FROM managed_prs WHERE number IS NOT NULL').all() as Array<Record<string, unknown>>).map((row) => Number(row['number']));
    assert.deepEqual(numbers, [1], 'the second task took no pull request of its own');
  } finally {
    await box.close();
  }
});

test('a second attempt on the branch of a finished task is pushed, as it was before', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/retry' });
    const one = await box.work({ task: first });
    assert.equal((await publishSubmission(box.deps(), one.claimed)).kind, 'published');

    // The owner gave up on the first task: the branch is free again, and a second attempt on it
    // may rewrite the head nova pushed there, with a lease.
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(one.task.id);
    const second = await box.box.create({ source: 'feature/retry' });
    const two = await box.work({ task: second, from: 'target' });
    const outcome = await publishSubmission(box.deps(), two.claimed);
    assert.equal(outcome.kind, 'published', JSON.stringify(outcome));
    assert.equal(remoteTip(box, 'feature/retry'), two.commit);
  } finally {
    await box.close();
  }
});

test('a branch a live task pushed to stays whole when its pull request never got a number', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/shared', objective: 'task A' });
    // A second live task on that branch is refused at create, so it is written into the store.
    const made = await box.box.create({ source: 'feature/other', objective: 'task B' });
    box.db.prepare('UPDATE tasks SET source = ? WHERE id = ?').run('feature/shared', made.id);
    const second = loadTask(box.db, made.key);

    const one = await box.work({ task: first });
    assert.equal((await publishSubmission(box.deps(), one.claimed)).kind, 'published');
    // GitHub refused to open the pull request after the push landed: the row keeps no number,
    // and the push row is still the whole story of what the branch holds.
    box.db.prepare('UPDATE managed_prs SET number = NULL WHERE task_id = ?').run(one.task.id);

    const two = await box.work({ task: second, from: 'target' });
    const outcome = await publishSubmission(box.deps(), two.claimed);
    assert.equal(outcome.kind, 'push-failed', JSON.stringify(outcome));
    assert.match(outcome.cause, /feature\/shared is the source branch of the live task/);
    assert.equal(remoteTip(box, 'feature/shared'), one.commit, 'the live task keeps what it pushed');
    assert.equal(
      (box.db.prepare('SELECT COUNT(*) AS n FROM pushes WHERE branch = ?').get('feature/shared') as Record<string, unknown>)['n'],
      1,
      'the second task recorded no attempt at the branch',
    );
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
