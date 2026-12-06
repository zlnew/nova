import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendEvent } from '../../src/core/events.ts';
import { withTx } from '../../src/store/db.ts';
import { createGitHubApi } from '../../src/publish/client.ts';
import { DESCRIPTION_LIMIT, descriptionOf, statusOf, textBeforeAnchor } from '../../src/publish/description.ts';
import { CONTENT_INTERVAL_MS, MAX_PAUSE_MS, MIN_PAUSE_MS, createLimiter } from '../../src/publish/limiter.ts';
import { publishOutcome, publishSubmission } from '../../src/publish/publish.ts';
import { pushCommit } from '../../src/publish/push.ts';
import { postVerifyStatus } from '../../src/publish/status.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
import { publishBox, publishClock, type PublishBox } from '../publish/helpers.ts';

const ANCHOR = /#\d+:[0-9a-f]{12}$/;

function api(box: PublishBox) {
  return createGitHubApi({ env: box.env, accounts: box.accounts, account: 'octocat', repo: { owner: 'acme', name: 'app' }, limiter: box.limiter, clock: box.clock });
}

/** Appends one event to the chain, so the anchor of the next status differs. */
function moveChain(box: PublishBox): void {
  withTx(box.box.db, (tx) => {
    appendEvent(tx, { actor: 'service', route: 'service', type: 'qa.tick', subject: '', data: {} });
  });
}

/** The branch tip on the bare remote, or null. */
function tip(box: PublishBox, branch: string): string | null {
  try {
    return execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8', env: box.box.git.env }).trim();
  } catch {
    return null;
  }
}

/** Somebody else's push, from a clone of their own. */
function foreignPush(box: PublishBox, branch: string, file: string, from: string | null): string {
  const folder = mkdtempSync(join(tmpdir(), 'nova-m2-foreign-'));
  try {
    const env = box.box.git.env;
    const run = (...args: string[]): string => execFileSync('git', ['-C', folder, '-c', 'user.name=Other', '-c', 'user.email=other@example.test', ...args], { encoding: 'utf8', env }).trim();
    execFileSync('git', ['clone', '--quiet', `${box.box.remotes}/app.git`, folder], { env });
    run('checkout', '--quiet', '-B', branch, from ?? 'origin/main');
    writeFileSync(join(folder, file), `theirs ${file}\n`);
    run('add', '-A');
    run('commit', '--quiet', '--message', `their ${file}`);
    run('push', '--quiet', '--force', 'origin', `${branch}:refs/heads/${branch}`);
    return run('rev-parse', 'HEAD');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function deleteRemote(box: PublishBox, branch: string): void {
  execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'update-ref', '-d', `refs/heads/${branch}`], { env: box.box.git.env });
}

test('M2 the description never passes 140 characters and always ends with its own anchor, whatever the start text', () => {
  for (const trust of ['L0', 'L1'] as const) {
    for (let length = 0; length <= 400; length += 7) {
      for (const filler of ['x', 'é', '日', ' ', '#1:abcdef012345 ']) {
        const reason = filler.repeat(length).slice(0, length);
        const word = statusOf('stale', { reason: `r${reason}` });
        assert.ok(word !== null);
        const description = descriptionOf({ trust, start: word.start, seq: 1_234_567_890, hash: 'f'.repeat(64) });
        assert.ok(description.length <= DESCRIPTION_LIMIT, `${String(description.length)} chars for ${String(length)}`);
        assert.ok(description.endsWith('#1234567890:ffffffffffff'), description);
        assert.ok(description.startsWith(`${trust} `));
        assert.equal(textBeforeAnchor(description).endsWith(' '), false);
      }
    }
  }
  // Exactly at the edge: the longest start that still fits keeps its whole text.
  const anchor = '#9:aaaaaaaaaaaa';
  const room = DESCRIPTION_LIMIT - anchor.length - 1 - 'L1 '.length;
  const fits = descriptionOf({ trust: 'L1', start: 'y'.repeat(room), seq: 9, hash: 'a'.repeat(12) });
  assert.equal(fits.length, DESCRIPTION_LIMIT);
  assert.ok(fits.includes('y'.repeat(room)));
  const over = descriptionOf({ trust: 'L1', start: 'y'.repeat(room + 1), seq: 9, hash: 'a'.repeat(12) });
  assert.ok(over.length <= DESCRIPTION_LIMIT && over.endsWith(anchor));
});

test('M2 contract §8: every Nova state maps to its GitHub state and start, and closed states post nothing', () => {
  const table: Array<[string, string, string]> = [
    ['queued', 'pending', 'queued'],
    ['verifying', 'pending', 'verifying'],
    ['stale', 'pending', 're-verifying'],
    ['needs_approval', 'pending', 'needs approval'],
    ['review', 'pending', 'awaiting owner review'],
    ['verified', 'success', 'verified'],
    ['changes_requested', 'failure', 'changes_requested'],
    ['blocked', 'failure', 'blocked'],
    ['inconclusive', 'failure', 'inconclusive'],
    ['failed', 'failure', 'failed'],
  ];
  for (const [state, github, start] of table) {
    const word = statusOf(state);
    assert.ok(word !== null, state);
    assert.equal(word.state, github, state);
    assert.equal(word.start, start, state);
  }
  assert.equal(statusOf('verified', { waived: 2 })?.start, 'verified (2 waived)');
  assert.equal(statusOf('stale', { reason: 'the target moved' })?.start, 're-verifying: the target moved');
  for (const state of ['closed', 'merged', 'cancelled', 'nonsense', '']) assert.equal(statusOf(state), null, state);
});

test('M2 posting: unchanged state and text are not posted again, any change of state or text is, the anchor alone is not', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const sha = work.commit;
    const client = api(box);
    const post = (state: string, waived?: number) =>
      postVerifyStatus({ db: box.db, api: client, repoId: box.box.repoId, sha, state, trust: 'L0', now: new Date(box.clock.now()), ...(waived === undefined ? {} : { waived }) });
    const ours = () => (box.repo.statuses.get(sha) ?? []).filter((s) => s.context === 'nova/verify');
    const posts = () => box.fake.requests.filter((request) => request.method === 'POST' && request.path.includes('/statuses/')).length;

    // The submission pushes the commit, opens the pull request and posts `queued` once.
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    assert.equal(posts(), 1);
    assert.equal((await post('queued')).kind, 'unchanged');
    // The chain moves, the state does not: no new request.
    moveChain(box);
    assert.equal((await post('queued')).kind, 'unchanged');
    moveChain(box);
    assert.equal((await post('queued')).kind, 'unchanged');
    assert.equal(posts(), 1);

    assert.equal((await post('verifying')).kind, 'posted');
    assert.equal((await post('queued')).kind, 'posted', 'going back to an earlier state is a change');
    assert.equal((await post('verified')).kind, 'posted');
    assert.equal((await post('verified')).kind, 'unchanged');
    // Same GitHub state, other text: a change.
    assert.equal((await post('verified', 1)).kind, 'posted');
    assert.equal((await post('verified', 1)).kind, 'unchanged');
    assert.equal((await post('closed')).kind, 'skipped');
    assert.equal(posts(), 5);
    assert.deepEqual(ours().map((s) => s.state), ['pending', 'pending', 'pending', 'success', 'success']);
    for (const status of ours()) {
      assert.ok(status.description.length <= 140);
      assert.match(status.description, ANCHOR);
    }
    // The latest description carries the newest anchor seen at the time it was posted.
    const rows = box.db.prepare("SELECT outcome FROM statuses WHERE sha = ?").all(sha) as Array<Record<string, unknown>>;
    assert.ok(rows.every((row) => row['outcome'] === 'posted'));
  } finally {
    await box.close();
  }
});

test('M2 NFR-09.2 the limiter spaces content-creating requests by a second, honours retry-after to the second, and backs off from a minute', async () => {
  const clock = publishClock(1_000_000);
  const limiter = createLimiter(clock);
  for (let index = 0; index < 5; index += 1) assert.equal(await limiter.beforeCreate(), true);
  // The first goes at once, each of the other four waits one second for its slot.
  assert.deepEqual(clock.sleeps, [CONTENT_INTERVAL_MS, CONTENT_INTERVAL_MS, CONTENT_INTERVAL_MS, CONTENT_INTERVAL_MS]);

  // retry-after wins exactly, and does not start the ladder.
  assert.equal(limiter.noteResponse(403, '7'), 7_000);
  assert.equal(limiter.noteResponse(429, '7'), 7_000);
  // Without it: at least a minute, doubling, capped.
  const waits = [403, 403, 429, 403, 403].map((status) => limiter.noteResponse(status, null));
  assert.deepEqual(waits, [MIN_PAUSE_MS, MIN_PAUSE_MS * 2, MIN_PAUSE_MS * 4, MAX_PAUSE_MS, MAX_PAUSE_MS]);
  assert.ok(waits.every((wait) => wait >= 60_000));
  // A request that landed puts the ladder back at its first rung.
  assert.equal(limiter.noteResponse(201, null), 0);
  assert.equal(limiter.noteResponse(403, null), MIN_PAUSE_MS);
  // Other statuses do not pause anything.
  for (const status of [200, 404, 422, 500, 502]) assert.equal(limiter.noteResponse(status, null), 0, String(status));
  // A pause is spent before the next write goes, and a deadline that it would outlast refuses it.
  const before = clock.now();
  assert.equal(await limiter.beforeCreate(undefined, before + 1_000), false, 'a minute does not fit in a second');
  assert.equal(await limiter.beforeCreate(), true);
  assert.ok(clock.now() - before >= MIN_PAUSE_MS, `slept ${String(clock.now() - before)} ms`);
  // Junk retry-after values are not honoured as numbers: they take the ladder, never zero.
  for (const junk of ['', '  ', 'soon', '1.5', '-3', '0x10']) {
    const fresh = createLimiter(publishClock());
    assert.ok(fresh.noteResponse(403, junk) >= MIN_PAUSE_MS, JSON.stringify(junk));
  }
});

test('M2 push safety: a branch somebody else made is never forced, in any of its shapes', async () => {
  const box = await publishBox();
  try {
    // 1. A branch nova never touched, with a commit of its own on it.
    const theirs = foreignPush(box, 'feature/theirs', 'theirs.txt', null);
    const one = await box.work({ task: await box.box.create({ source: 'feature/theirs' }), from: 'target' });
    const refused = await publishSubmission(box.deps(), one.claimed);
    assert.equal(refused.kind, 'push-failed', JSON.stringify(refused));
    assert.equal(tip(box, 'feature/theirs'), theirs, 'their commit is still the tip');
    assert.equal(box.repo.pulls.length, 0);
    assert.equal(box.db.prepare("SELECT COUNT(*) AS n FROM pushes WHERE state = 'done'").get()?.['n'], 0);

    // 2. A branch nova made, with somebody's commit on top of nova's.
    const mine = await box.work({ task: await box.box.create({ source: 'feature/mine' }) });
    assert.equal((await publishSubmission(box.deps(), mine.claimed)).kind, 'published');
    assert.equal(tip(box, 'feature/mine'), mine.commit);
    const ontop = foreignPush(box, 'feature/mine', 'ontop.txt', mine.commit);
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(mine.task.id);
    const rewrite = await box.work({ task: await box.box.create({ source: 'feature/mine' }), from: 'target' });
    const refused2 = await publishSubmission(box.deps(), rewrite.claimed);
    assert.equal(refused2.kind, 'push-failed', JSON.stringify(refused2));
    assert.equal(tip(box, 'feature/mine'), ontop, 'what somebody added on top of nova is kept');

    // 3. A branch nova made, deleted and made again by somebody else.
    const again = await box.work({ task: await box.box.create({ source: 'feature/again' }) });
    assert.equal((await publishSubmission(box.deps(), again.claimed)).kind, 'published');
    deleteRemote(box, 'feature/again');
    const recreated = foreignPush(box, 'feature/again', 'again.txt', null);
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(again.task.id);
    const third = await box.work({ task: await box.box.create({ source: 'feature/again' }), from: 'target' });
    const refused3 = await publishSubmission(box.deps(), third.claimed);
    assert.equal(refused3.kind, 'push-failed', JSON.stringify(refused3));
    assert.equal(tip(box, 'feature/again'), recreated);

    // The target is never moved by any of this.
    assert.equal(tip(box, 'main'), box.box.main);
  } finally {
    await box.close();
  }
});

test('M2 push safety: a rewrite of nova\'s own head is forced only against the head nova left there', async () => {
  const box = await publishBox();
  try {
    const first = await box.work({ task: await box.box.create({ source: 'feature/own' }) });
    assert.equal((await publishSubmission(box.deps(), first.claimed)).kind, 'published');
    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(first.task.id);
    const second = await box.work({ task: await box.box.create({ source: 'feature/own' }), from: 'target' });
    const outcome = await publishSubmission(box.deps(), second.claimed);
    assert.equal(outcome.kind, 'published', JSON.stringify(outcome));
    assert.equal(tip(box, 'feature/own'), second.commit);
    // The force was a lease on the old head: a log of the git calls is not kept, but the rows are.
    const rows = box.db.prepare("SELECT sha, state FROM pushes WHERE branch = 'feature/own' ORDER BY rowid").all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((row) => [row['sha'], row['state']]), [[first.commit, 'done'], [second.commit, 'done']]);
  } finally {
    await box.close();
  }
});

test('M2 push safety: option-like and malformed branch names reach git as nothing, and run nothing', async () => {
  const box = await publishBox();
  const marker = join(tmpdir(), `nova-m2-pwn-${String(process.pid)}-${String(Date.now())}`);
  try {
    const work = await box.work();
    const heads = (): string =>
      execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8', env: box.box.git.env });
    const before = heads();
    const names = [
      '-x',
      '--upload-pack=touch ' + marker,
      '--receive-pack=touch ' + marker,
      '--exec=touch ' + marker,
      '-f',
      '--force',
      'feature/ok --force',
      'feature/a\nb',
      'a..b',
      'a b',
      'x.lock',
      'feature/',
      '/feature',
      '',
      'a~1',
      'a^',
      'a:b',
      'a?b',
      'a*b',
      'a[0]',
      'a\\b',
      'x'.repeat(5_000) + '..',
    ];
    for (const branch of names) {
      let result: string;
      try {
        const outcome = await pushCommit({
          db: box.db,
          clone: bareClonePath(box.layout.clones, box.box.repoId),
          localPath: box.box.clone,
          repoId: box.box.repoId,
          branch,
          commit: work.commit,
          now: new Date(box.clock.now()),
          env: box.env,
        });
        result = outcome.kind;
      } catch {
        result = 'threw';
      }
      assert.notEqual(result, 'pushed', JSON.stringify(branch));
    }
    assert.equal(existsSync(marker), false, 'no option reached git');
    assert.equal(heads(), before, 'the remote did not move');
    assert.equal(box.db.prepare("SELECT COUNT(*) AS n FROM pushes").get()?.['n'], 0, 'no attempt row for a name that was refused');
  } finally {
    rmSync(marker, { force: true });
    await box.close();
  }
});

test('M2 push safety: a commit that is not a full object id never reaches git as an argument', async () => {
  const box = await publishBox();
  const marker = join(tmpdir(), `nova-m2-pwn2-${String(process.pid)}-${String(Date.now())}`);
  try {
    for (const commit of ['--upload-pack=touch ' + marker, '-x', 'HEAD', 'main', 'abc', '', 'g'.repeat(40), 'a'.repeat(39) + '\n']) {
      let result = 'threw';
      try {
        result = (
          await pushCommit({
            db: box.db,
            clone: bareClonePath(box.layout.clones, box.box.repoId),
            localPath: box.box.clone,
            repoId: box.box.repoId,
            branch: 'feature/one',
            commit,
            now: new Date(box.clock.now()),
            env: box.env,
          })
        ).kind;
      } catch {
        // Refused by throwing.
      }
      assert.notEqual(result, 'pushed', JSON.stringify(commit));
    }
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(marker, { force: true });
    await box.close();
  }
});

test('M2 a unicode, multi-byte or 2000-character objective keeps one marked section and a bounded body', async () => {
  const box = await publishBox();
  try {
    const objectives = [
      'rtl \u202e evil \u200b zero ✓ 日本語 😀 \u0000',
      '日本語'.repeat(660),
      'é'.repeat(2000),
      '😀'.repeat(1000),
    ];
    for (const [index, objective] of objectives.entries()) {
      const task = await box.box.create({ objective: objective.replace('\u0000', ''), source: `feature/u${String(index)}` });
      const work = await box.work({ task });
      assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
      await box.verify(work.claimed);
      await publishOutcome(box.deps(), work.claimed);
      const pull = box.repo.pulls.find((entry) => entry.head_ref === `feature/u${String(index)}`);
      assert.ok(pull !== undefined);
      assert.equal(pull.body.split('<!-- nova -->').length, 2);
      assert.equal(pull.body.split('<!-- /nova -->').length, 2);
      assert.ok(pull.body.length <= 65_536, `body of ${String(pull.body.length)}`);
      assert.match(pull.body, /run \S+: verified/);
      assert.ok(pull.body.includes(task.key));
    }
  } finally {
    await box.close();
  }
});
