import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeCancelledPullRequests, publishOutcome, publishSubmission, publishVerifying } from '../../src/publish/publish.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { TASK_CANCEL_KIND } from '../../src/tasks/names.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { publishBox } from './helpers.ts';

test('FR-202.3 the owner cancel sets CANCELLED and ends the lease the task held', async () => {
  const box = await publishBox();
  try {
    const task = await box.box.create();
    const lease = claimTask(box.db, { key: task.key, agent: 'claude', fallback_agent: 'nova', route: 'mcp', env: box.box.env });
    assert.equal(loadTask(box.db, task.key).state, 'IN_PROGRESS');
    assert.equal(loadTask(box.db, task.key).lease_id, lease.lease_id);

    box.box.decide(TASK_CANCEL_KIND, task.key);

    const after = loadTask(box.db, task.key);
    assert.equal(after.state, 'CANCELLED');
    assert.equal(after.lease_id, null, 'the lease ended with the cancel');
    assert.equal(after.lease_holder, null);
    assert.equal(after.lease_expires_at, null);

    const event = box.db
      .prepare("SELECT data_json, actor FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq DESC LIMIT 1")
      .get(task.key) as Record<string, unknown>;
    assert.equal(event['actor'], 'owner');
    assert.match(String(event['data_json']), /"to":"CANCELLED"/);
  } finally {
    await box.close();
  }
});

test('FR-202.3 the cancelled task pull request is closed, and nothing is merged', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined);
    assert.equal(pull.state, 'open');

    box.box.decide(TASK_CANCEL_KIND, work.task.key);
    assert.equal(loadTask(box.db, work.task.key).state, 'CANCELLED');

    const closed = await closeCancelledPullRequests(box.deps());
    assert.deepEqual(
      closed.map((entry) => entry.kind),
      ['closed'],
    );
    assert.equal(pull.state, 'closed');
    assert.equal(pull.merged, false, 'a cancelled pull request is never merged');
    assert.equal(pull.merge_commit_sha, null);
    assert.equal(
      box.fake.requests.filter((request) => request.path.includes('/merge')).length,
      0,
      'no merge call was made',
    );

    const row = box.db.prepare('SELECT state FROM managed_prs WHERE id = ?').get(work.claimed.pr.id) as Record<string, unknown>;
    assert.equal(row['state'], 'closed');

    // Idempotent: the next cycle finds it closed and writes nothing.
    const patches = box.fake.requests.filter((request) => request.method === 'PATCH').length;
    const again = await closeCancelledPullRequests(box.deps());
    assert.deepEqual(
      again.map((entry) => entry.kind),
      [],
      'a pull request already closed is not looked at again',
    );
    assert.equal(box.fake.requests.filter((request) => request.method === 'PATCH').length, patches);
  } finally {
    await box.close();
  }
});

test('FR-202.3 a cancel that lands after the run settles leaves no open pull request', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    await box.verify(work.claimed);
    assert.equal(box.repo.pulls.length, 1);

    // The owner cancels between the run settling and its outcome being disclosed, and the cycle
    // closes what the submission opened.
    box.box.decide(TASK_CANCEL_KIND, work.task.key);
    assert.deepEqual(
      (await closeCancelledPullRequests(box.deps())).map((entry) => entry.kind),
      ['closed'],
    );
    assert.equal(box.repo.pulls[0]?.state, 'closed');

    // Disclosing the run that had just settled opens nothing: the task is cancelled, and its
    // pull request is the closed one the cycle already settled.
    const after = await publishOutcome(box.deps(), work.claimed);
    assert.equal(after.kind, 'skipped', JSON.stringify(after));
    assert.equal(box.repo.pulls.length, 1, 'no second pull request was opened for a cancelled task');
    assert.equal(box.repo.pulls[0]?.state, 'closed');
  } finally {
    await box.close();
  }
});

test('FR-202.3 the close and the outcome of one pull request never run at the same time', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    await box.verify(work.claimed);
    box.box.decide(TASK_CANCEL_KIND, work.task.key);

    // Every answer is late enough that a step without the pull request's turn would see the row
    // as it was before the other one wrote it.
    box.fake.slow(60);
    const [closed, settled] = await Promise.all([
      closeCancelledPullRequests(box.deps()),
      publishOutcome(box.deps(), work.claimed),
    ]);
    assert.deepEqual(
      closed.map((entry) => entry.kind),
      ['closed'],
    );
    assert.equal(settled.kind, 'skipped', JSON.stringify(settled));
    assert.equal(box.repo.pulls.length, 1, 'the step behind the close saw what it wrote');
    assert.equal(box.repo.pulls[0]?.state, 'closed');
  } finally {
    await box.close();
  }
});

test('FR-202.3 a cancelled task whose pull request GitHub no longer has is settled all the same', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    box.box.decide(TASK_CANCEL_KIND, work.task.key);

    // Somebody deleted the pull request, or the branch was merged away: a 404 is not a reason to
    // leave the row open for ever.
    box.repo.pulls.length = 0;
    const closed = await closeCancelledPullRequests(box.deps());
    assert.deepEqual(
      closed.map((entry) => entry.kind),
      ['already-closed'],
    );
    const row = box.db.prepare('SELECT state FROM managed_prs WHERE id = ?').get(work.claimed.pr.id) as Record<string, unknown>;
    assert.equal(row['state'], 'closed');
  } finally {
    await box.close();
  }
});

test('FR-202.3 a run that starts after the cancel closed its pull request posts no verifying status', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const posted = (): number => (box.repo.statuses.get(work.commit) ?? []).length;
    assert.equal(posted(), 1, 'queued is the only status so far');

    box.box.decide(TASK_CANCEL_KIND, work.task.key);
    assert.deepEqual(
      (await closeCancelledPullRequests(box.deps())).map((entry) => entry.kind),
      ['closed'],
    );

    const after = await publishVerifying(box.deps(), work.claimed);
    assert.equal(after.kind, 'skipped', JSON.stringify(after));
    assert.equal(posted(), 1, 'nothing was said about a cancelled task');
  } finally {
    await box.close();
  }
});
