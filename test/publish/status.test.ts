import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendEvent } from '../../src/core/events.ts';
import { withTx } from '../../src/store/db.ts';
import { createGitHubApi } from '../../src/publish/client.ts';
import { DESCRIPTION_LIMIT, anchorOf } from '../../src/publish/description.ts';
import { publishOutcome, publishSubmission, publishVerifying, resumePublishing } from '../../src/publish/publish.ts';
import { postVerifyStatus } from '../../src/publish/status.ts';
import type { GitHubApi, PostStatusInput, StatusPayload } from '../../src/publish/client.ts';
import type { StatusRecord } from '../fake/state.ts';
import { publishBox, type PublishBox } from './helpers.ts';

/** Every status the fake GitHub holds for one commit, oldest first. */
function statusesOf(box: PublishBox, sha: string): StatusRecord[] {
  return box.repo.statuses.get(sha) ?? [];
}

/** The chain hash at one seq, as the store recorded it. */
function hashAt(box: PublishBox, seq: number): string {
  const row = box.db.prepare('SELECT hash FROM events WHERE seq = ?').get(seq) as Record<string, unknown>;
  return String(row['hash']);
}

test('FR-603.1 a managed pull request head carries pending, then pending verifying, then success', async () => {
  const box = await publishBox();
  try {
    box.trust('main', 'L1');
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    assert.equal((await publishVerifying(box.deps(), work.claimed)).kind, 'status');

    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    assert.equal(finished.kind === 'done' ? finished.outcome : '', 'verified');
    assert.equal((await publishOutcome(box.deps(), work.claimed)).kind, 'status');

    const statuses = statusesOf(box, work.commit);
    assert.deepEqual(
      statuses.map((status) => status.state),
      ['pending', 'pending', 'success'],
    );
    assert.ok(statuses.every((status) => status.context === 'nova/verify'));
    assert.match(statuses[0]?.description ?? '', /^L1 queued #\d+:[0-9a-f]{12}$/);
    assert.match(statuses[1]?.description ?? '', /^L1 verifying #\d+:[0-9a-f]{12}$/);
    assert.match(statuses[2]?.description ?? '', /^L1 verified #\d+:[0-9a-f]{12}$/);

    // The anchor names an event the chain really holds, with the first twelve hex of its hash.
    const anchor = anchorOf(statuses[2]?.description ?? '');
    assert.ok(anchor !== null);
    assert.equal(anchor.hash, hashAt(box, anchor.seq).slice(0, 12));
  } finally {
    await box.close();
  }
});

test('FR-603.1 a failed run posts failure with the state, and a waived gate says how many were waived', async () => {
  const box = await publishBox();
  try {
    const work = await box.work({ files: { 'src/elsewhere.txt': 'not the file the check looks for\n' } });
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    assert.equal(finished.kind === 'done' ? finished.outcome : '', 'changes_requested');

    await publishOutcome(box.deps(), work.claimed);
    const last = statusesOf(box, work.commit).at(-1);
    assert.equal(last?.state, 'failure');
    assert.match(last?.description ?? '', /changes_requested #\d+:[0-9a-f]{12}$/);
  } finally {
    await box.close();
  }
});

test('FR-603.1 no status is posted twice for one state, nor for a change of the anchor alone', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    assert.equal((await publishVerifying(box.deps(), work.claimed)).kind, 'status');
    const afterFirst = statusesOf(box, work.commit).length;

    const repeated = await publishVerifying(box.deps(), work.claimed);
    assert.equal(repeated.kind, 'status');
    assert.equal(repeated.kind === 'status' ? repeated.result.kind : '', 'unchanged');
    assert.equal(statusesOf(box, work.commit).length, afterFirst, 'the same state and text is not posted again');

    // A new event moves the anchor and nothing else: the run is where it was.
    withTx(box.db, (tx) => {
      appendEvent(tx, { actor: 'service', route: 'service', type: 'service.note', subject: '', data: { note: 'moved' } });
    });
    const anchored = await publishVerifying(box.deps(), work.claimed);
    assert.equal(anchored.kind === 'status' ? anchored.result.kind : '', 'unchanged');
    assert.equal(statusesOf(box, work.commit).length, afterFirst, 'an anchor-only change is not a new status');

    // The run moved, so the text before the anchor changed and a status is posted.
    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    await publishOutcome(box.deps(), work.claimed);
    const afterVerified = statusesOf(box, work.commit);
    assert.equal(afterVerified.length, afterFirst + 1);
    assert.equal(afterVerified.at(-1)?.state, 'success');

    await publishOutcome(box.deps(), work.claimed);
    assert.equal(statusesOf(box, work.commit).length, afterFirst + 1, 'settling the same run again posts nothing');
  } finally {
    await box.close();
  }
});

test('FR-603.1 a description is cut at 140 characters and the whole anchor survives the cut', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');

    const api = createGitHubApi({ env: box.env, accounts: box.accounts, account: 'octocat', repo: { owner: 'acme', name: 'app' }, limiter: box.limiter, clock: box.clock });
    const posted = await postVerifyStatus({
      db: box.db,
      api,
      repoId: box.box.repoId,
      sha: work.commit,
      state: 'stale',
      trust: 'L1',
      reason: `the target moved: ${'x'.repeat(400)}`,
      now: new Date(box.clock.now()),
    });
    assert.equal(posted.kind, 'posted', JSON.stringify(posted));
    const last = statusesOf(box, work.commit).at(-1);
    assert.equal(last?.description.length, DESCRIPTION_LIMIT, 'the fake accepts exactly 140 characters');
    assert.match(last?.description ?? '', /^L1 re-verifying: the target moved: x+ #[0-9]+:[0-9a-f]{12}$/);
    assert.ok(anchorOf(last?.description ?? '') !== null, 'the anchor is whole');

    // One character more is what GitHub refuses, which is why the cut exists.
    const refused = await api.postStatus(work.commit, {
      state: 'pending',
      context: 'nova/verify',
      description: 'y'.repeat(DESCRIPTION_LIMIT + 1),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.ok === false ? refused.status : 0, 422);
  } finally {
    await box.close();
  }
});

test('FR-409.2 a run that only a waiver let through says how many gates were waived', async () => {
  const box = await publishBox();
  try {
    // A change to the approved config fails the config-change gate, which only the owner can
    // answer: a live waiver is what turns the run into a pass.
    const work = await box.work({
      files: { 'nova.yaml': '# an edit nobody approved\nversion: 1\nspecs: ["docs/specs/*.md"]\n', 'src/ok.txt': 'ok\n' },
    });
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');

    const decision = box.db.prepare('SELECT id FROM decisions LIMIT 1').get() as Record<string, unknown> | undefined;
    assert.ok(decision !== undefined, 'the fixture approved a config, which is a decision');
    box.db
      .prepare(
        `INSERT INTO waivers (id, gate, task_id, pr_id, rationale, risk, expires_at, decision_id, revoked_decision_id, created_at)
         VALUES ('WV1', 'config-change', ?, NULL, 'the owner accepted it', 'an unapproved config lands', ?, ?, NULL, ?)`,
      )
      .run(
        work.task.id,
        new Date(box.clock.now() + 86_400_000).toISOString(),
        String(decision['id']),
        new Date(box.clock.now()).toISOString(),
      );

    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    assert.equal(finished.kind === 'done' ? finished.outcome : '', 'verified');

    await publishOutcome(box.deps(), work.claimed);
    const last = statusesOf(box, work.commit).at(-1);
    assert.equal(last?.state, 'success');
    assert.match(last?.description ?? '', /verified \(1 waived\) #\d+:[0-9a-f]{12}$/);

    // The body says WAIVED for that gate, never PASS.
    const body = box.repo.pulls[0]?.body ?? '';
    assert.match(body, /config-change: WAIVED/);
  } finally {
    await box.close();
  }
});

test('FR-603.1 two publishes of one pull request at once take turns: one pull request, one queued status, and verifying stays last', async () => {
  for (const stagger of [0, 25, 50, 75, 100, 150, 200, 300]) {
    const box = await publishBox();
    try {
      const work = await box.work();
      // The worker and the poll cycle both find the pull request without a number.
      const worker = publishSubmission(box.deps(), work.claimed);
      const cycle = new Promise<Awaited<ReturnType<typeof resumePublishing>>>((resolve) => {
        setTimeout(() => {
          resolve(resumePublishing(box.deps()));
        }, stagger);
      });
      assert.equal((await worker).kind, 'published');
      assert.equal((await publishVerifying(box.deps(), work.claimed)).kind, 'status');
      const cycled = await cycle;
      assert.ok(cycled.length <= 2);

      const pulls = box.repo.pulls.filter((pull) => pull.head_ref === 'feature/one');
      assert.equal(pulls.length, 1, 'one pull request');
      const words = statusesOf(box, work.commit).map((status) => status.description.replace(/ #\d+:[0-9a-f]{12}$/, ''));
      assert.deepEqual(words, ['L0 queued', 'L0 verifying'], 'queued, then verifying, and never queued again after it');
    } finally {
      await box.close();
    }
  }
});

test('FR-603.1 a status whose post failed is posted again once GitHub answers, and the row says so', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const before = statusesOf(box, work.commit).length;

    // Every attempt of one call is refused, so the row records an attempt that never landed.
    box.fake.fail({ match: '/statuses/', status: 503, times: 6 });
    const failed = await publishVerifying(box.deps(), work.claimed);
    assert.equal(failed.kind === 'status' ? failed.result.kind : '', 'failed');
    const rows = box.db.prepare('SELECT outcome FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.at(-1)?.['outcome'], 'failed');
    const refusedCalls = box.fake.requests.filter((request) => request.path.includes('/statuses/')).length;

    // GitHub answers again: the same state must be posted, not remembered as done.
    const again = await publishVerifying(box.deps(), work.claimed);
    assert.equal(again.kind === 'status' ? again.result.kind : '', 'posted', JSON.stringify(again));
    assert.ok(
      box.fake.requests.filter((request) => request.path.includes('/statuses/')).length > refusedCalls,
      'a second POST reached GitHub',
    );
    assert.equal(statusesOf(box, work.commit).length, before + 1, 'the head carries the status once');

    const after = box.db.prepare('SELECT outcome FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(after.at(-1)?.['outcome'], 'posted');
    assert.equal(
      after.filter((row) => row['outcome'] !== 'posted').length,
      0,
      'the row of the failed attempt was taken over rather than left behind',
    );
  } finally {
    await box.close();
  }
});

test('FR-603.1 a row a crash left as an intent is posted again and reused, not duplicated', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const callsBefore = box.fake.requests.filter((request) => request.path.includes('/statuses/')).length;

    // The process died between writing the row and the POST reaching GitHub: the row is an
    // intent and nothing was said there. A stub that dies where the network would is the crash.
    const dying = {
      account: 'octocat',
      listPulls: () => Promise.reject(new Error('the process died')),
      createPull: () => Promise.reject(new Error('the process died')),
      getPull: () => Promise.reject(new Error('the process died')),
      patchPull: () => Promise.reject(new Error('the process died')),
      mergePull: () => Promise.reject(new Error('the process died')),
      listStatuses: () => Promise.reject(new Error('the process died')),
      listAllStatuses: () => Promise.reject(new Error('the process died')),
      postStatus: () => Promise.reject(new Error('the process died')),
    };
    await assert.rejects(
      postVerifyStatus({
        db: box.db,
        api: dying,
        repoId: box.box.repoId,
        sha: work.commit,
        state: 'needs_approval',
        trust: 'L1',
        now: new Date(box.clock.now()),
      }),
    );
    const held = box.db.prepare('SELECT outcome FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(held.at(-1)?.['outcome'], 'intent');

    const posted = await postVerifyStatus({
      db: box.db,
      api: createGitHubApi({ env: box.env, accounts: box.accounts, account: 'octocat', repo: { owner: 'acme', name: 'app' }, limiter: box.limiter, clock: box.clock }),
      repoId: box.box.repoId,
      sha: work.commit,
      state: 'needs_approval',
      trust: 'L1',
      now: new Date(box.clock.now()),
    });
    assert.equal(posted.kind, 'posted', JSON.stringify(posted));
    assert.ok(box.fake.requests.filter((request) => request.path.includes('/statuses/')).length > callsBefore);

    const rows = box.db.prepare('SELECT outcome FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.filter((row) => row['outcome'] === 'intent').length, 0, 'no intent row is left behind');
    assert.equal(rows.at(-1)?.['outcome'], 'posted');
  } finally {
    await box.close();
  }
});

/**
 * An api whose status POST is answered by GitHub and whose answer never comes back, as a dropped
 * connection or a gateway timeout leaves it: what GitHub holds is the only thing that can tell.
 */
function lostAnswer(options: { readonly land: boolean }): {
  readonly api: GitHubApi;
  readonly posts: string[];
  readonly reads: number;
} {
  const held: StatusPayload[] = [];
  const posts: string[] = [];
  const counted = { reads: 0 };
  const die = (): Promise<never> => Promise.reject(new Error('the process died'));
  const api: GitHubApi = {
    account: 'octocat',
    listPulls: die,
    createPull: die,
    getPull: die,
    patchPull: die,
    mergePull: die,
    postStatus: (sha: string, input: PostStatusInput) => {
      posts.push(input.description);
      if (options.land) held.push({ id: 41, state: input.state, context: input.context, description: input.description });
      return Promise.resolve({ ok: false, kind: 'unreachable', status: 0, cause: `nothing answered for the status of ${sha}` });
    },
    listStatuses: () => {
      counted.reads += 1;
      return Promise.resolve({ ok: true, notModified: false, status: 200, body: [...held], etag: null });
    },
    listAllStatuses: () => {
      counted.reads += 1;
      return Promise.resolve({ ok: true, notModified: false, status: 200, body: [...held], etag: null });
    },
  };
  return {
    api,
    posts,
    get reads() {
      return counted.reads;
    },
  };
}

test('FR-603.1 a status GitHub took whose answer was lost is read back, and never posted twice', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const stub = lostAnswer({ land: true });
    const request = {
      db: box.db,
      api: stub.api,
      repoId: box.box.repoId,
      sha: work.commit,
      state: 'queued',
      trust: 'L1' as const,
      now: new Date(box.clock.now()),
    };

    const first = await postVerifyStatus(request);
    assert.equal(first.kind, 'posted', JSON.stringify(first));
    assert.equal(stub.posts.length, 1, 'one POST, not a second copy of the same line');
    assert.equal(stub.reads, 1, 'what GitHub holds decided it');
    const rows = box.db.prepare('SELECT outcome, github_id FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.at(-1)?.['outcome'], 'posted');
    assert.equal(String(rows.at(-1)?.['github_id']), '41');

    // The next step of the same run asks for the same text again: it is already there.
    const second = await postVerifyStatus(request);
    assert.equal(second.kind, 'unchanged', JSON.stringify(second));
    assert.equal(stub.posts.length, 1, 'the same text is posted once');
  } finally {
    await box.close();
  }
});

test('FR-603.1 a status whose answer was lost and which GitHub does not hold is posted again, once', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const stub = lostAnswer({ land: false });
    const request = {
      db: box.db,
      api: stub.api,
      repoId: box.box.repoId,
      sha: work.commit,
      state: 'queued',
      trust: 'L1' as const,
      now: new Date(box.clock.now()),
    };

    const first = await postVerifyStatus(request);
    assert.equal(first.kind, 'failed', JSON.stringify(first));
    const rows = box.db.prepare('SELECT outcome FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.at(-1)?.['outcome'], 'failed', 'nothing landed, so nothing counts as posted');

    // GitHub answers on the next cycle and holds none of the text: it is posted, and the row of
    // the lost attempt is taken over rather than left beside it.
    const landing = lostAnswer({ land: true });
    const again = await postVerifyStatus({ ...request, api: landing.api });
    assert.equal(again.kind, 'posted', JSON.stringify(again));
    assert.equal(landing.posts.length, 1);
    const after = box.db.prepare('SELECT outcome FROM statuses WHERE sha = ? ORDER BY rowid').all(work.commit) as Array<
      Record<string, unknown>
    >;
    assert.equal(after.filter((row) => row['outcome'] === 'failed').length, 0);
    assert.equal(after.at(-1)?.['outcome'], 'posted');
  } finally {
    await box.close();
  }
});

test('FR-603.1 a retry of a status whose answer was lost and whose read-back failed reads back before it posts', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const held: StatusPayload[] = [];
    const posts: string[] = [];
    const die = (): Promise<never> => Promise.reject(new Error('the process died'));
    const flaky = { reads: false };
    const api: GitHubApi = {
      account: 'octocat',
      listPulls: die,
      createPull: die,
      getPull: die,
      patchPull: die,
      mergePull: die,
      postStatus: (_sha: string, input: PostStatusInput) => {
        posts.push(input.description);
        if (posts.length === 1) {
          held.push({ id: 7, state: input.state, context: input.context, description: input.description });
          return Promise.resolve({ ok: false, kind: 'unreachable', status: 0, cause: 'nothing answered' });
        }
        held.push({ id: 8, state: input.state, context: input.context, description: input.description });
        return Promise.resolve({ ok: true, notModified: false, status: 201, body: { id: 8, state: input.state, context: input.context, description: input.description }, etag: null });
      },
      listStatuses: () =>
        flaky.reads
          ? Promise.resolve({ ok: true, notModified: false, status: 200, body: [...held], etag: null })
          : Promise.resolve({ ok: false, kind: 'unreachable', status: 0, cause: 'still flapping' }),
      listAllStatuses: () =>
        flaky.reads
          ? Promise.resolve({ ok: true, notModified: false, status: 200, body: [...held], etag: null })
          : Promise.resolve({ ok: false, kind: 'unreachable', status: 0, cause: 'still flapping' }),
    };
    const request = {
      db: box.db,
      api,
      repoId: box.box.repoId,
      sha: work.commit,
      state: 'queued',
      trust: 'L1' as const,
      now: new Date(box.clock.now()),
    };

    const first = await postVerifyStatus(request);
    assert.equal(first.kind, 'failed', JSON.stringify(first));

    // The network is back: GitHub holds the line the lost attempt put there, so it is not sent again.
    flaky.reads = true;
    const again = await postVerifyStatus(request);
    assert.equal(again.kind, 'posted', JSON.stringify(again));
    assert.equal(posts.length, 1, 'the line GitHub already holds is not posted a second time');
    assert.equal(held.length, 1);
  } finally {
    await box.close();
  }
});

test('NFR-02.1 a refusal whose message echoes the token carries no token into the cause', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const token = [...box.fake.state.accounts.keys()][0] ?? '';
    assert.notEqual(token, '');
    // A gateway in front of GitHub that quotes the credential back in its message.
    box.fake.fail({ match: '/statuses/', status: 422, body: { message: `Validation Failed for ${token}` } });
    const api = createGitHubApi({
      env: box.env,
      accounts: box.accounts,
      account: 'octocat',
      repo: { owner: 'acme', name: 'app' },
      limiter: box.limiter,
      clock: box.clock,
    });

    const answer = await api.postStatus(work.commit, { state: 'pending', context: 'nova/verify', description: 'L1 queued' });
    assert.equal(answer.ok, false);
    const cause = answer.ok ? '' : answer.cause;
    assert.equal(cause.includes(token), false, cause);
    assert.ok(cause.includes('Validation Failed for ***'), cause);
    assert.ok(cause.includes('GitHub answered 422'), cause);
  } finally {
    await box.close();
  }
});
