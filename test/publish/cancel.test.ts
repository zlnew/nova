import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { GitHubApi, PullPayload } from '../../src/publish/client.ts';
import { ensurePull } from '../../src/publish/pr.ts';
import { closeCancelledPullRequests, publishOutcome, publishSubmission, publishVerifying } from '../../src/publish/publish.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { TASK_CANCEL_KIND } from '../../src/tasks/names.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { publishBox } from './helpers.ts';

/**
 * A connection that runs `onStatement` after one kind of statement has run, as an owner answering
 * a request that arrived while a step was in flight.
 */
function onStatement(db: DatabaseSync, matches: (sql: string) => boolean, onStatement: () => void): DatabaseSync {
  type Callable = (...args: unknown[]) => unknown;
  type Statement = Record<string | symbol, unknown>;
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      if (property === 'prepare') {
        return (sql: string): unknown => {
          const statement = target.prepare(sql) as unknown as Statement;
          if (!matches(sql)) return statement;
          return new Proxy(statement, {
            get(inner, key: string | symbol) {
              const member = Reflect.get(inner, key) as unknown;
              if (typeof member !== 'function') return member;
              if (key !== 'run' && key !== 'get' && key !== 'all') return (member as Callable).bind(inner);
              return (...args: unknown[]): unknown => {
                const result = (member as Callable).apply(inner, args);
                onStatement();
                return result;
              };
            },
          });
        };
      }
      return (value as Callable).bind(target);
    },
  }) as DatabaseSync;
}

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

test('FR-202.3 a cancel that lands before the push leaves the branch where it was', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const before = box.box.feature;
    // The owner cancels right after the submission was read as live, which is a moment before the
    // push reaches the remote: the branch the push would move is not moved, and nothing is opened
    // or said about the task.
    let cancelled = false;
    const cancel = (): void => {
      if (cancelled) return;
      cancelled = true;
      box.box.decide(TASK_CANCEL_KIND, work.task.key);
    };
    const db = onStatement(box.db, (sql) => sql.includes('FROM tasks WHERE id ='), cancel);

    const published = await publishSubmission(box.deps({ db }), work.claimed);
    assert.equal(published.kind, 'skipped', JSON.stringify(published));
    assert.equal(
      box.git(['--git-dir', `${box.box.remotes}/app.git`, 'rev-parse', `refs/heads/${work.task.source}`]),
      before,
      'a branch was pushed for a cancelled task',
    );
    assert.equal(
      box.fake.requests.filter((request) => request.method === 'POST' && request.path.includes('/pulls')).length,
      0,
      'a pull request was opened for a cancelled task',
    );
    assert.equal(
      box.fake.requests.filter((request) => request.method === 'POST' && request.path.includes('/statuses/')).length,
      0,
      'a status was posted for a cancelled task',
    );
    const row = box.db.prepare('SELECT number, state FROM managed_prs WHERE id = ?').get(work.claimed.pr.id) as Record<string, unknown>;
    assert.equal(row['number'], null);
  } finally {
    await box.close();
  }
});

test('FR-202.3 a cancel that lands while the submission is being disclosed closes the pull request it opened', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    // The owner cancels while the queued status is on its way to GitHub: the pull request it
    // belongs to is closed here, and no further status is posted for the task.
    const db = onStatement(box.db, (sql) => sql.includes('INSERT INTO statuses'), () => box.box.decide(TASK_CANCEL_KIND, work.task.key));

    const published = await publishSubmission(box.deps({ db }), work.claimed);
    assert.equal(published.kind, 'skipped', JSON.stringify(published));
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined, 'the pull request was opened before the cancel landed');
    assert.equal(pull.state, 'closed');
    assert.equal(pull.merged, false);
    assert.equal(pull.merge_commit_sha, null);
    const row = box.db.prepare('SELECT number, state FROM managed_prs WHERE id = ?').get(work.claimed.pr.id) as Record<string, unknown>;
    assert.equal(row['state'], 'closed');
    assert.equal(
      box.fake.requests.filter((request) => request.method === 'POST' && request.path.includes('/statuses/')).length,
      1,
      'the status that was already on its way is the only one',
    );
  } finally {
    await box.close();
  }
});

test('FR-202.3 a pull request found while the task is cancelled is still named by its row, so the cancel cycle closes it', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const existing: PullPayload = {
      number: 9,
      state: 'open',
      title: 'found',
      body: 'found',
      merged: false,
      merge_commit_sha: null,
      head: { ref: work.task.source, sha: work.commit },
      base: { ref: 'main', sha: box.box.main },
    };
    const die = (): Promise<never> => Promise.reject(new Error('not asked'));
    const api: GitHubApi = {
      account: 'octocat',
      listPulls: () => Promise.resolve({ ok: true, notModified: false, status: 200, body: [existing], etag: null }),
      createPull: die,
      getPull: die,
      patchPull: die,
      mergePull: die,
      postStatus: die,
      listStatuses: die,
      listAllStatuses: die,
    };
    const result = await ensurePull({
      db: box.db,
      api,
      pr: work.claimed.pr,
      body: 'b',
      section: 's',
      title: 't',
      stillLive: () => 'the task was cancelled',
    });
    assert.equal(result.ok, false);
    const row = box.db.prepare('SELECT number FROM managed_prs WHERE id = ?').get(work.claimed.pr.id) as Record<string, unknown>;
    assert.equal(row['number'], 9, 'the pull request that was found is the one the cancel cycle closes');
  } finally {
    await box.close();
  }
});

test('FR-202.3 a cancel that lands while the pull request is being recorded closes it before any status is posted', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const db = onStatement(box.db, (sql) => sql.includes('UPDATE managed_prs SET number'), () => box.box.decide(TASK_CANCEL_KIND, work.task.key));

    const published = await publishSubmission(box.deps({ db }), work.claimed);
    assert.equal(published.kind, 'skipped', JSON.stringify(published));
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined, 'the pull request was opened before the cancel landed');
    assert.equal(pull.state, 'closed');
    assert.equal(pull.merged, false);
    assert.equal(
      box.fake.requests.filter((request) => request.method === 'POST' && request.path.includes('/statuses/')).length,
      0,
      'no status was posted for the cancelled task',
    );
  } finally {
    await box.close();
  }
});

test('FR-202.3 cancelling one task leaves open the pull request another live task shares with it', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/shared', objective: 'task A' });
    const second = await box.box.create({ source: 'feature/shared', objective: 'task B' });
    const one = await box.work({ task: first });
    assert.equal((await publishSubmission(box.deps(), one.claimed)).kind, 'published');
    const two = await box.work({ task: second });
    assert.equal((await publishSubmission(box.deps(), two.claimed)).kind, 'published');
    const pull = box.repo.pulls[0];
    assert.ok(pull !== undefined);
    assert.equal(box.repo.pulls.length, 1, 'both tasks share one pull request');

    // The owner cancels the first task: the second still needs the pull request.
    box.box.decide(TASK_CANCEL_KIND, one.task.key);
    await closeCancelledPullRequests(box.deps());
    assert.equal(pull.state, 'open', 'the pull request another live task uses was closed');

    // Once the second is cancelled too, nothing needs it and it is closed.
    box.box.decide(TASK_CANCEL_KIND, two.task.key);
    await closeCancelledPullRequests(box.deps());
    assert.equal(pull.state, 'closed');
    assert.equal(pull.merged, false);
  } finally {
    await box.close();
  }
});
