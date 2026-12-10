import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendEvent } from '../../src/core/events.ts';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { pollCycle } from '../../src/poller/cycle.ts';
import { listOutsideWork, withoutCommits } from '../../src/poller/outside.ts';
import { publishOutcome, publishSubmission, publishVerifying } from '../../src/publish/publish.ts';
import { textBeforeAnchor } from '../../src/publish/description.ts';
import { verdictPostedOn } from '../../src/publish/status.ts';
import { withTx } from '../../src/store/db.ts';
import type { StatusRecord } from '../fake/state.ts';
import { mergeRequests, mergingBox, verifiedWork } from '../merge/helpers.ts';
import type { PublishBox } from '../publish/helpers.ts';
import { prRow, targetCommit } from '../stale/helpers.ts';
import { cleanUpdate, pollBox, publishedWork } from './helpers.ts';

/** A `nova/verify` line somebody posted on a head by hand, as GitHub now holds it. */
function handPosted(
  box: PublishBox,
  sha: string,
  state: 'success' | 'pending' | 'failure',
  description: string,
): StatusRecord {
  return box.repo.status({ sha, state, context: 'nova/verify', description, creator: 'owner' });
}

/** Every status the fake GitHub holds for one head, oldest first. */
function statusesOn(box: PublishBox, sha: string): StatusRecord[] {
  return box.repo.statuses.get(sha) ?? [];
}

/** How many statuses the service posted on one head. */
function statusPosts(box: PublishBox, sha: string): number {
  return box.fake.requests.filter(
    (request) => request.method === 'POST' && request.path === `/repos/acme/app/statuses/${sha}`,
  ).length;
}

/** The outside rows of one kind, oldest first. */
function outsideRows(box: PublishBox, kind: string): Array<Record<string, unknown>> {
  return box.db
    .prepare('SELECT * FROM outside_work WHERE kind = ? ORDER BY created_at, id')
    .all(kind) as Array<Record<string, unknown>>;
}

test('FR-609.3 a nova/verify status this service did not post is recorded, listed, and overwritten with its own', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    // The line the pull request carries is the one its state stands for, so what the cycle posts
    // after the hand-post is the very same text: only posting it again can answer the hand-post.
    assert.equal((await publishVerifying(box.deps(), work.claimed)).kind, 'status');
    // A cycle before the hand-post leaves the etag of the answer Nova's own line was read in.
    await pollCycle(box.deps());
    const own = statusesOn(box, work.commit).at(-1);
    assert.equal(textBeforeAnchor(own?.description ?? ''), 'L1 verifying');
    const before = statusPosts(box, work.commit);

    const foreign = handPosted(box, work.commit, 'success', 'L1 verified #1:0123456789ab');
    const report = await pollCycle(box.deps());

    const rows = outsideRows(box, 'foreign_status');
    assert.equal(rows.length, 1, 'the foreign status is recorded once');
    assert.equal(String(rows[0]?.['branch']), work.task.source);
    assert.equal(String(rows[0]?.['to_sha']), work.commit);
    assert.ok(
      report.outside.some((entry) => entry.kind === 'foreign_status'),
      JSON.stringify(report.outside),
    );

    const newest = statusesOn(box, work.commit).at(-1);
    assert.notEqual(newest?.id, foreign.id, 'the foreign line is no longer the newest one');
    assert.equal(newest?.context, 'nova/verify');
    assert.equal(newest?.state, own?.state, 'the state Nova posts again is the one its record holds');
    assert.equal(
      textBeforeAnchor(newest?.description ?? ''),
      textBeforeAnchor(own?.description ?? ''),
      'and it says what Nova said about the pull request',
    );
    assert.match(newest?.description ?? '', /^L1 (queued|verifying) #\d+:[0-9a-f]{12}$/);
    assert.equal(newest?.creator, 'octocat', 'the line posted again is the service\'s own');
    assert.equal(statusPosts(box, work.commit), before + 1);

    const recorded = box.db.prepare('SELECT outcome, github_id FROM statuses WHERE github_id = ?').get(String(newest?.id));
    assert.equal(recorded?.['outcome'], 'posted', 'the posting is what the store records for the head');
    assert.equal(verdictPostedOn(box.db, box.box.repoId, work.commit), false, 'a pending line is not a verdict');
  } finally {
    await box.close();
  }
});

test('FR-609.3 a foreign success never lets the merge queue merge a head whose own status never landed', async () => {
  const box = await mergingBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const verified = await box.verify(work.claimed);
    assert.equal(
      verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
      'verified',
      JSON.stringify(verified.finished),
    );
    // The line that would say so never reaches the pull request: every posting is refused.
    box.fake.fail({ match: '/app/statuses/', status: 500, times: 6 });
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));

    const pr = prRow(box.db, work.task.id);
    const head = String(pr['head_sha']);
    assert.equal(
      statusesOn(box, head).some((status) => status.state === 'success'),
      false,
      'GitHub holds no success of this service\'s',
    );
    const foreign = handPosted(box, head, 'success', 'L1 verified #1:0123456789ab');
    assert.equal(statusesOn(box, head).at(-1)?.id, foreign.id, 'the newest line on the head is the hand-posted one');
    assert.equal(verdictPostedOn(box.db, box.box.repoId, head), false, 'a line nobody in Nova posted is not its verdict');

    const entries = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'no merge is made on somebody else\'s line');
    assert.ok(
      entries.some((entry) => /not posted yet/.test(entry.cause)),
      JSON.stringify(entries),
    );

    // The same head, with the cycle that reads it in front of the queue: the line the cycle posts
    // is the pull request's own state, and no merge is made on the strength of it either.
    const report = await pollCycle(box.deps());
    assert.equal(report.reads[0]?.statuses, 'read');
    const posted = statusesOn(box, head).at(-1);
    assert.notEqual(posted?.id, foreign.id, 'the hand-posted line is answered');
    assert.notEqual(posted?.state, 'success', 'on a head whose own success never landed, the cycle cannot claim one');
    assert.equal(textBeforeAnchor(posted?.description ?? ''), 'L1 re-verifying');
    assert.equal(outsideRows(box, 'foreign_status').length, 1, 'and what the cycle found is reported');

    const after = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'the queue does not merge after the cycle either');
    assert.ok(
      after.some((entry) => /not posted yet/.test(entry.cause)),
      JSON.stringify(after),
    );
  } finally {
    await box.close();
  }
});

test('FR-609.3 a foreign status is overwritten once, not on every cycle that reads it', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    const before = statusPosts(box, work.commit);
    handPosted(box, work.commit, 'success', 'L1 verified #1:0123456789ab');

    const first = await pollCycle(box.deps());
    const second = await pollCycle(box.deps());
    const third = await pollCycle(box.deps());

    assert.equal(statusPosts(box, work.commit), before + 1, 'the foreign line is answered once, not every cycle');
    assert.equal(outsideRows(box, 'foreign_status').length, 1);
    // The reading cycle costs one request, the cycle after it reads the answer the posting changed,
    // and from then on the head is answered 304: nothing is spent on a line already answered.
    assert.deepEqual(
      [first.reads[0]?.statuses, second.reads[0]?.statuses, third.reads[0]?.statuses],
      ['read', 'read', 'not-modified'],
      JSON.stringify([first.reads, second.reads, third.reads]),
    );
    assert.equal(statusesOn(box, work.commit).at(-1)?.state, 'pending', 'the service\'s own line is still the newest');
  } finally {
    await box.close();
  }
});

test('FR-609.3 a 304, a paused repository and a failed read leave a foreign status as it is', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    const before = statusPosts(box, work.commit);
    handPosted(box, work.commit, 'success', 'L1 verified #1:0123456789ab');

    // An answer GitHub does not send: nothing changed, so nothing is acted on.
    box.fake.fail({ match: '/commits/', status: 304, times: 1 });
    const unchanged = await pollCycle(box.deps());
    assert.deepEqual(
      [unchanged.reads[0]?.statuses, outsideRows(box, 'foreign_status').length, statusPosts(box, work.commit)],
      ['not-modified', 0, before],
      JSON.stringify(unchanged.reads),
    );

    box.db
      .prepare("UPDATE repos SET access = 'api_failed', access_cause = 'GitHub asked for a pause' WHERE id = ?")
      .run(box.box.repoId);
    const paused = await pollCycle(box.deps());
    assert.deepEqual(
      [paused.reads[0]?.statuses, outsideRows(box, 'foreign_status').length, statusPosts(box, work.commit)],
      ['paused', 0, before],
      JSON.stringify(paused.reads),
    );

    box.db.prepare("UPDATE repos SET access = 'ok', access_cause = NULL WHERE id = ?").run(box.box.repoId);
    box.fake.fail({ match: '/commits/', status: 500, times: 6 });
    const failed = await pollCycle(box.deps());
    assert.deepEqual(
      [failed.reads[0]?.statuses, outsideRows(box, 'foreign_status').length, statusPosts(box, work.commit)],
      ['failed', 0, before],
      JSON.stringify(failed.reads),
    );

    // A read that does answer finds it, so the three cycles above changed nothing but themselves.
    const answered = await pollCycle(box.deps());
    assert.equal(answered.reads[0]?.statuses, 'read');
    assert.equal(outsideRows(box, 'foreign_status').length, 1);
    assert.equal(statusPosts(box, work.commit), before + 1);
  } finally {
    await box.close();
  }
});

test('FR-609.3 a head verified on a waiver is posted again with the waiver its line named', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    const verified = await box.verify(work.claimed);
    assert.equal(
      verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
      'verified',
      JSON.stringify(verified.finished),
    );
    // What the service records when a waived gate let a run through: the transition still holds
    // the failure, as WAIVED, which is what the verified line discloses.
    withTx(box.db, (tx) => {
      appendEvent(tx, {
        actor: 'service',
        route: 'service',
        type: 'task.transition',
        subject: work.task.key,
        data: { run: work.claimed.run.id, gates: [{ gate: 'test-integrity', result: 'WAIVED' }] },
        now: new Date(box.clock.now()),
      });
    });
    assert.equal((await publishOutcome(box.deps(), work.claimed)).kind, 'status');

    const head = String(prRow(box.db, work.task.id)['head_sha']);
    const own = statusesOn(box, head).at(-1);
    assert.equal(own?.state, 'success');
    assert.match(own?.description ?? '', /^L1 verified \(1 waived\) #\d+:[0-9a-f]{12}$/);

    handPosted(box, head, 'success', 'L1 verified #904:dddddddddddd');
    await pollCycle(box.deps());

    const newest = statusesOn(box, head).at(-1);
    assert.equal(newest?.state, 'success', 'the verdict the pull request holds is claimed again');
    assert.equal(
      textBeforeAnchor(newest?.description ?? ''),
      'L1 verified (1 waived)',
      'the line it is claimed with is the one Nova posted, waiver included',
    );
    assert.match(newest?.description ?? '', /^L1 verified \(1 waived\) #\d+:[0-9a-f]{12}$/);
  } finally {
    await box.close();
  }
});

test('FR-609.3 a clean update that leaves the row verified is not posted again as a success', async () => {
  const box = await pollBox();
  try {
    const work = await verifiedWork(box);
    const update = cleanUpdate(box, work.task.source);
    await pollCycle(box.deps());
    const row = prRow(box.db, work.task.id);
    assert.equal(String(row['head_sha']), update, 'the pull request holds the head the update made');
    assert.equal(String(row['state']), 'verified', 'and its row still says verified');
    assert.equal(statusesOn(box, update).length, 0, 'no run verified the new head, so nothing says it is verified');

    handPosted(box, update, 'success', 'L1 verified #905:eeeeeeeeeeee');
    await pollCycle(box.deps());

    const posted = statusesOn(box, update).at(-1);
    assert.notEqual(posted?.state, 'success', 'a head no run verified is not posted as a success');
    assert.equal(posted?.state, 'pending');
    assert.equal(textBeforeAnchor(posted?.description ?? ''), 'L1 re-verifying');
    assert.equal(verdictPostedOn(box.db, box.box.repoId, update), false);
  } finally {
    await box.close();
  }
});

test('FR-609.3 a target that moved after the verdict is not posted again as a success', async () => {
  const box = await pollBox();
  try {
    const work = await verifiedWork(box);
    const head = String(prRow(box.db, work.task.id)['head_sha']);
    assert.equal(statusesOn(box, head).at(-1)?.state, 'success');
    targetCommit(box);
    await pollCycle(box.deps());
    assert.equal(String(prRow(box.db, work.task.id)['state']), 'verified', 'the row still says verified');

    handPosted(box, head, 'success', 'L1 verified #906:ffffffffffff');
    await pollCycle(box.deps());

    const posted = statusesOn(box, head).at(-1);
    assert.notEqual(posted?.state, 'success', 'the verdict no longer covers the target it was judged against');
    assert.equal(textBeforeAnchor(posted?.description ?? ''), 'L1 re-verifying');
    assert.equal(verdictPostedOn(box.db, box.box.repoId, head), false);
  } finally {
    await box.close();
  }
});

test('FR-609.3 each foreign status is reported once, on its own GitHub id', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    handPosted(box, work.commit, 'success', 'L1 verified #901:aaaaaaaaaaaa');
    await pollCycle(box.deps());
    assert.equal(outsideRows(box, 'foreign_status').length, 1);

    handPosted(box, work.commit, 'success', 'L1 verified #902:bbbbbbbbbbbb');
    await pollCycle(box.deps());
    const rows = outsideRows(box, 'foreign_status');
    assert.equal(rows.length, 2, 'the second line is a second thing somebody did');
    assert.notEqual(rows[0]?.['id'], rows[1]?.['id']);

    const posted = statusPosts(box, work.commit);
    await pollCycle(box.deps());
    assert.equal(outsideRows(box, 'foreign_status').length, 2, 'and neither line is reported twice');
    assert.equal(statusPosts(box, work.commit), posted, 'nor answered twice');
  } finally {
    await box.close();
  }
});

test('FR-609.3 an answer lost on the overwrite never makes the foreign line Nova\'s own', async () => {
  const box = await pollBox();
  try {
    const work = await verifiedWork(box);
    const head = String(prRow(box.db, work.task.id)['head_sha']);
    const before = statusPosts(box, head);
    const foreign = handPosted(box, head, 'success', 'L1 verified #999:abcdefabcdef');
    const held = statusesOn(box, head).length;

    // The line Nova sends to answer it says the same thing, and its answer never comes back.
    box.fake.fail({ match: '/app/statuses/', status: 0, times: 1 });
    await pollCycle(box.deps());
    const claimed = box.db.prepare('SELECT id FROM statuses WHERE github_id = ?').get(String(foreign.id));
    assert.equal(claimed, undefined, 'nothing may record the hand-posted id as a posting of Nova\'s');

    // The line is still the newest on the head, so the next cycle answers it, and this time lands.
    await pollCycle(box.deps());
    assert.equal(statusPosts(box, head), before + 2, 'the answer was sent twice: once lost, once landed');
    assert.equal(statusesOn(box, head).length, held + 1, 'and only the second one is on the head');
    const newest = statusesOn(box, head).at(-1);
    assert.notEqual(newest?.id, foreign.id);
    assert.equal(newest?.state, 'success');
    assert.match(newest?.description ?? '', /^L1 verified #\d+:[0-9a-f]{12}$/);
    const recorded = box.db.prepare('SELECT outcome FROM statuses WHERE github_id = ?').get(String(newest?.id));
    assert.equal(recorded?.['outcome'], 'posted');
  } finally {
    await box.close();
  }
});

test('FR-609.3 an attempt an earlier cycle retook, with a new anchor, is still Nova\'s own line', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    const before = statusPosts(box, work.commit);
    const newest = statusesOn(box, work.commit).at(-1);
    assert.ok(newest !== undefined);
    const held = box.db.prepare('SELECT id, description FROM statuses WHERE github_id = ?').get(String(newest.id)) as
      | Record<string, unknown>
      | undefined;
    assert.ok(held !== undefined);

    // A retry took the attempt over while the statuses were being read, so the row it now holds
    // names an older point of the chain than the line GitHub carries.
    const older = String(held['description']).replace(/#\d+:[0-9a-f]{12}$/, '#1:000000000000');
    box.db
      .prepare("UPDATE statuses SET outcome = 'failed', github_id = NULL, description = ? WHERE id = ?")
      .run(older, String(held['id']));

    await pollCycle(box.deps());

    assert.equal(
      outsideRows(box, 'foreign_status').length,
      0,
      'the line is Nova\'s, whatever anchor the attempt carries now',
    );
    assert.equal(statusPosts(box, work.commit), before, 'and it is not posted a second time');
    const adopted = box.db.prepare('SELECT outcome, github_id FROM statuses WHERE id = ?').get(String(held['id']));
    assert.deepEqual(
      [String(adopted?.['outcome']), String(adopted?.['github_id'])],
      ['posted', String(newest.id)],
      'the line GitHub holds is recorded on the attempt it belongs to',
    );
  } finally {
    await box.close();
  }
});

test('FR-609.3 a foreign status is reported with who posted it, and a landing does not retire it', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    handPosted(box, work.commit, 'success', 'L1 verified #903:cccccccccccc');
    await pollCycle(box.deps());

    const entries = listOutsideWork(box.db);
    assert.equal(entries.length, 1);
    const entry = entries[0] as NonNullable<(typeof entries)[number]>;
    assert.equal(entry.kind, 'foreign_status');
    assert.equal(entry.commits.length, 1, 'the line itself is what the row carries');
    assert.equal(entry.commits[0]?.author, 'owner');
    assert.equal(entry.commits[0]?.subject, 'success L1 verified');

    const item = needsDecisions(box.db, { blobs: box.blobs }).find((needed) => needed.kind === 'outside.foreign_status');
    assert.ok(item !== undefined, 'the line is listed for the owner to decide about');
    assert.match(item.cause, /nova\/verify status Nova did not post/);
    assert.match(item.cause, /by owner/);

    // A landing retires the commits it accounts for; a line somebody posted is not one of them.
    const plan = withoutCommits(entry, new Set([work.commit]));
    assert.equal(plan.remove, false, 'acknowledging it is the owner\'s to do');
    assert.equal(plan.commits.length, 1);
  } finally {
    await box.close();
  }
});

test('FR-609.3 a status whose answer was lost is never judged foreign, and a restart records it as posted', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    const before = statusPosts(box, work.commit);
    const newest = statusesOn(box, work.commit).at(-1);
    assert.ok(newest !== undefined);
    const held = box.db.prepare('SELECT id FROM statuses WHERE github_id = ?').get(String(newest.id));
    assert.ok(held !== undefined, 'the store recorded the id GitHub answered with');

    // A service that stopped between the posting and its row: GitHub holds the line, the store
    // never learned which id it holds it under.
    box.db.prepare("UPDATE statuses SET outcome = 'intent', github_id = NULL WHERE id = ?").run(String(held['id']));

    const report = await pollCycle(box.deps());

    assert.equal(report.reads[0]?.statuses, 'read');
    assert.equal(outsideRows(box, 'foreign_status').length, 0, 'Nova\'s own line is never judged foreign');
    assert.equal(statusPosts(box, work.commit), before, 'and it is not posted a second time');
    const adopted = box.db.prepare('SELECT outcome, github_id FROM statuses WHERE id = ?').get(String(held['id']));
    assert.deepEqual(
      [String(adopted?.['outcome']), String(adopted?.['github_id'])],
      ['posted', String(newest.id)],
      'the line GitHub holds is what the attempt is recorded as',
    );
  } finally {
    await box.close();
  }
});
