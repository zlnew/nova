import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bareClonePath } from '../../src/runner/paths.ts';
import { pushCommit, remoteBranchTip } from '../../src/publish/push.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { publishBox, type PublishBox, type SubmittedWork } from './helpers.ts';

/** The tip one branch holds on the bare remote, as git sees it. */
function remoteTip(box: PublishBox, branch: string): string {
  const out = execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-parse', `refs/heads/${branch}`], {
    encoding: 'utf8',
    env: box.box.git.env,
  }).trim();
  return out;
}

function remoteHas(box: PublishBox, branch: string): boolean {
  try {
    return remoteTip(box, branch) !== '';
  } catch {
    return false;
  }
}

function pushOf(box: PublishBox, work: SubmittedWork) {
  return pushCommit({
    db: box.db,
    clone: bareClonePath(box.layout.clones, box.box.repoId),
    localPath: box.box.clone,
    repoId: box.box.repoId,
    branch: work.task.source,
    commit: work.commit,
    now: new Date(box.clock.now()),
    taskId: work.task.id,
    env: box.env,
  });
}

test('FR-601.1 a queued run pushes the submitted commit to the task source branch', async () => {
  const box = await publishBox();
  try {
    const task = await box.box.create({ source: 'feature/new' });
    const work = await box.work({ task });
    assert.equal(remoteHas(box, 'feature/new'), false, 'the branch does not exist before the push');

    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));
    assert.equal(remoteTip(box, 'feature/new'), work.commit);

    const rows = box.db.prepare('SELECT * FROM pushes ORDER BY rowid').all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.['state'], 'done');
    assert.equal(rows[0]?.['branch'], 'feature/new');
    assert.equal(rows[0]?.['sha'], work.commit);
    assert.equal(Number(rows[0]?.['created_branch']), 1, 'nova made this branch, and the row says so');
  } finally {
    await box.close();
  }
});

test('FR-601.1 a resubmitted head that moves the branch forward is a plain push', async () => {
  const box = await publishBox();
  try {
    const first = await box.work();
    assert.equal((await pushOf(box, first)).kind, 'pushed');
    const firstTip = remoteTip(box, 'feature/one');

    // The task that took the branch first is done, so a second attempt may have it.
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(first.task.id);
    const second = await box.work({ task: await box.box.create({ source: 'feature/one' }) });
    const outcome = await pushOf(box, second);
    assert.deepEqual(outcome, { kind: 'pushed', created: false, forced: false });
    assert.equal(remoteTip(box, 'feature/one'), second.commit);
    assert.notEqual(remoteTip(box, 'feature/one'), firstTip);
  } finally {
    await box.close();
  }
});

test('FR-601.1 a rewritten head is force-pushed, with a lease, only on a branch nova created', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/owned' });
    const one = await box.work({ task: first });
    const created = await pushOf(box, one);
    assert.deepEqual(created, { kind: 'pushed', created: true, forced: false });
    const tipAfterFirst = remoteTip(box, 'feature/owned');
    assert.equal(tipAfterFirst, one.commit);

    // The first task is done, so the branch is free for a second attempt on it.
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(one.task.id);
    // A second attempt on the same task branches from the target again, so its commit is not a
    // descendant of what is on the branch: a plain push cannot land it.
    const second = await box.box.create({ source: 'feature/owned' });
    const two = await box.work({ task: second, from: 'target' });
    const forced = await pushOf(box, two);
    assert.deepEqual(forced, { kind: 'pushed', created: true, forced: true }, 'a branch nova made may be rewritten');
    assert.equal(remoteTip(box, 'feature/owned'), two.commit);

    const rows = box.db.prepare('SELECT state, created_branch FROM pushes ORDER BY rowid').all() as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      rows.map((row) => [row['state'], Number(row['created_branch'])]),
      [
        ['done', 1],
        ['done', 1],
      ],
    );
  } finally {
    await box.close();
  }
});

test('FR-601.1 a branch nova did not create is never force-pushed: the push fails and is listed', async () => {
  const box = await publishBox();
  try {
    // Somebody else put this branch on the remote, with work that is not nova's.
    box.git(['checkout', '--quiet', '-B', 'feature/theirs', 'main']);
    box.box.write('theirs.txt', 'their work\n');
    box.git(['add', '-A']);
    box.git(['-c', 'user.name=Them', '-c', 'user.email=them@example.test', 'commit', '--quiet', '--message', 'theirs']);
    const theirs = box.git(['rev-parse', 'HEAD']);
    box.git(['push', '--quiet', 'origin', 'feature/theirs']);
    box.git(['checkout', '--quiet', 'main']);

    const task = await box.box.create({ source: 'feature/theirs' });
    const work = await box.work({ task, from: 'target' });
    assert.notEqual(work.commit, theirs);

    const outcome = await pushOf(box, work);
    assert.equal(outcome.kind, 'failed');
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', /not created by nova/);
    assert.equal(remoteTip(box, 'feature/theirs'), theirs, 'the branch still holds what its owner put there');

    const rows = box.db.prepare('SELECT state, created_branch FROM pushes ORDER BY rowid').all() as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.at(-1)?.['state'], 'failed');
    assert.equal(Number(rows.at(-1)?.['created_branch']), 0);
  } finally {
    await box.close();
  }
});

test('FR-601.1 a branch nova made once, deleted and made again by somebody else, is never force-pushed', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/recreated' });
    const one = await box.work({ task: first });
    assert.deepEqual(await pushOf(box, one), { kind: 'pushed', created: true, forced: false });

    // The branch goes away, and a person makes it again with work that is not nova's: the row
    // that says nova created it is still there, and it is no longer the whole truth.
    box.git(['push', '--quiet', 'origin', '--delete', 'feature/recreated']);
    box.git(['checkout', '--quiet', '-B', 'feature/recreated', 'main']);
    box.box.write('theirs.txt', 'their work\n');
    box.git(['add', '-A']);
    box.git(['-c', 'user.name=Them', '-c', 'user.email=them@example.test', 'commit', '--quiet', '--message', 'theirs']);
    const theirs = box.git(['rev-parse', 'HEAD']);
    box.git(['push', '--quiet', 'origin', 'feature/recreated']);
    box.git(['checkout', '--quiet', 'main']);

    // The task that made the branch is done, so a second attempt may take it.
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(one.task.id);
    const second = await box.box.create({ source: 'feature/recreated' });
    const two = await box.work({ task: second, from: 'target' });
    const outcome = await pushOf(box, two);
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', /a commit nova did not push/);
    assert.equal(remoteTip(box, 'feature/recreated'), theirs, 'their commit is still what the branch holds');

    const rows = box.db.prepare('SELECT state FROM pushes ORDER BY rowid').all() as Array<Record<string, unknown>>;
    assert.equal(rows.at(-1)?.['state'], 'failed');
  } finally {
    await box.close();
  }
});

test('FR-601.1 a clone whose origin names another repo is not pushed to', async () => {
  const box = await publishBox();
  try {
    const task = await box.box.create({ source: 'feature/fresh' });
    const work = await box.work({ task });
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    // The clone reaches a different repository than the one registered for this task: a push
    // through it would put the work somewhere nobody approved.
    box.git(['config', '--file', join(clone, 'config'), 'remote.origin.url', 'git@github.com:acme/other.git']);

    const outcome = await pushOf(box, work);
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', /acme\/other/);
    assert.equal(remoteHas(box, 'feature/fresh'), false, 'nothing reached the remote');
    const rows = box.db.prepare('SELECT state FROM pushes ORDER BY rowid').all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows, [], 'a refused push is not recorded as one nova made');
  } finally {
    await box.close();
  }
});

test('FR-601.1 the remote tip is read before a push, so a lease knows what it is protecting', async () => {
  const box = await publishBox();
  try {
    const before = await remoteBranchTip({
      clone: bareClonePath(box.layout.clones, box.box.repoId),
      localPath: box.box.clone,
      branch: 'feature/one',
      env: box.env,
    });
    assert.equal(before.ok, false, 'nothing has fetched the bare clone for this repo yet, or it has no branch');

    const work = await box.work();
    assert.equal((await pushOf(box, work)).kind, 'pushed');
    const after = await remoteBranchTip({
      clone: bareClonePath(box.layout.clones, box.box.repoId),
      localPath: box.box.clone,
      branch: 'feature/one',
      env: box.env,
    });
    assert.deepEqual(after, { ok: true, tip: work.commit });
  } finally {
    await box.close();
  }
});

test('FR-601.1 a repo registered through an ssh alias is pushed to: the clone names the remote that was registered', async () => {
  const box = await publishBox();
  try {
    const task = await box.box.create({ source: 'feature/alias' });
    const work = await box.work({ task });
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    // `ssh -G` resolved this alias to github.com when the repo was registered, so the owner's own
    // remote is what the clone holds, and the check compares it with that, not with a host name.
    const alias = 'git@github-work:acme/app.git';
    box.db.prepare('UPDATE repos SET remote_url = ? WHERE id = ?').run(alias, box.box.repoId);
    box.git(['config', '--file', join(clone, 'config'), 'remote.origin.url', alias]);

    const outcome = await pushOf(box, work);
    assert.doesNotMatch(outcome.kind === 'failed' ? outcome.cause : '', /not that repo|reaches/, JSON.stringify(outcome));
  } finally {
    await box.close();
  }
});

test('FR-601.1 a refused origin never puts the credential its url carried into the cause', async () => {
  const box = await publishBox();
  try {
    const task = await box.box.create({ source: 'feature/secret' });
    const work = await box.work({ task });
    const clone = bareClonePath(box.layout.clones, box.box.repoId);
    box.git(['config', '--file', join(clone, 'config'), 'remote.origin.url', 'https://x-access-token:ghp_PLANTEDsecret1@github.com/acme/other.git']);

    const outcome = await pushOf(box, work);
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.doesNotMatch(outcome.kind === 'failed' ? outcome.cause : '', /ghp_PLANTEDsecret1|x-access-token/);
    assert.match(outcome.kind === 'failed' ? outcome.cause : '', /acme\/other/);
  } finally {
    await box.close();
  }
});

test('FR-609.1 a first push cut off after the branch moved is still counted as nova own', async () => {
  const box = await publishBox();
  try {
    const task = await box.box.create({ source: 'feature/cut' });
    const work = await box.work({ task });
    // The remote has already moved the branch when its answer is cut off: the hook that runs
    // after the update says so and then keeps the connection open.
    const marker = join(box.box.remotes, 'moved');
    const hook = join(box.box.remotes, 'app.git', 'hooks', 'post-receive');
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nsleep 2\n`, { mode: 0o755 });

    const stopping = new AbortController();
    const attempt = pushCommit({
      db: box.db,
      clone: bareClonePath(box.layout.clones, box.box.repoId),
      localPath: box.box.clone,
      repoId: box.box.repoId,
      branch: task.source,
      commit: work.commit,
      now: new Date(box.clock.now()),
      taskId: task.id,
      env: box.env,
      signal: stopping.signal,
    });
    for (let waited = 0; waited < 200 && !existsSync(marker); waited += 1) await new Promise((done) => setTimeout(done, 50));
    assert.ok(existsSync(marker), 'the push reached the remote');
    stopping.abort();
    const outcome = await attempt;
    assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
    assert.equal(remoteTip(box, task.source), work.commit, 'the branch holds the commit all the same');

    const rows = box.db.prepare('SELECT state FROM pushes').all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((row) => row['state']), ['intent'], 'a push nobody answered is not a refusal');
    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside, [], 'what the branch holds is nova own push');
  } finally {
    await box.close();
  }
});
