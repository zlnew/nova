import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { outsideAckKind } from '../../src/poller/kind.ts';
import { OUTSIDE_ACK_KIND } from '../../src/poller/names.ts';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork, notReverifiedRequirements } from '../../src/poller/outside.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { landedTask, outsiderCommit, pollBox, publishedWork } from './helpers.ts';

/** What a state change would move, as one comparable snapshot. */
interface Snapshot {
  readonly requests: number;
  readonly runs: number;
  readonly evidence: number;
  readonly landings: number;
  readonly statuses: readonly string[];
  readonly tasks: readonly string[];
  readonly notReverified: readonly string[];
}

function snapshot(box: Awaited<ReturnType<typeof pollBox>>): Snapshot {
  const count = (sql: string): number =>
    Number((box.db.prepare(sql).get() as Record<string, unknown> | undefined)?.['n'] ?? 0);
  const tasks = box.db
    .prepare('SELECT key, state, failures, pr_id, landing FROM tasks ORDER BY key')
    .all() as Array<Record<string, unknown>>;
  const statusRows = box.fake.requests.filter((request) => request.path.includes('/statuses'));
  return {
    requests: box.fake.requests.length,
    runs: count('SELECT COUNT(*) AS n FROM runs'),
    evidence: count('SELECT COUNT(*) AS n FROM evidence'),
    landings: count('SELECT COUNT(*) AS n FROM landings'),
    statuses: statusRows.map((request) => `${request.method} ${request.path}`),
    tasks: tasks.map((row) => `${String(row['key'])} ${String(row['state'])} ${String(row['failures'])} ${String(row['pr_id'])} ${String(row['landing'])}`),
    notReverified: notReverifiedRequirements(box.db, box.box.repoId),
  };
}

test('FR-802.2 acknowledging outside work marks nothing as verified', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    landedTask(box, ['FR-101'], work.commit);
    outsiderCommit(box, work.task.source, { 'src/ok.txt': 'somebody else\n' }, 'work by somebody else');
    await pollWatchedBranches(box.deps());

    const rows = listOutsideWork(box.db, { open: true });
    assert.equal(rows.length, 1);
    const entry = rows[0];
    assert.ok(entry !== undefined);
    const before = snapshot(box);
    const stateBefore = loadTask(box.db, work.task.key).state;
    assert.deepEqual(before.notReverified, ['FR-101']);

    const kinds = createDecisionKinds([outsideAckKind]);
    const prepared = prepareDecision(
      kinds,
      box.db,
      { kind: OUTSIDE_ACK_KIND, subject: entry.id, now: new Date(box.clock.now()) },
      {},
    );
    // The owner is shown the change itself, and what it does not verify.
    assert.equal(prepared.shown.facts['branch'], work.task.source);
    assert.deepEqual(prepared.shown.facts['requirements_touched'], ['FR-101']);
    assert.deepEqual(prepared.shown.facts['not_reverified'], ['FR-101']);
    assert.match(String(prepared.shown.facts['effect']), /nothing becomes verified/);

    const committed = commitDecision(
      kinds,
      box.db,
      {
        challenge_id: prepared.challenge_id,
        route: 'terminal',
        typed: prepared.digest,
        now: new Date(box.clock.now()),
      },
      {},
    );
    assert.equal(committed.kind, OUTSIDE_ACK_KIND);

    const after = snapshot(box);
    assert.equal(after.requests, before.requests, 'nothing reached GitHub');
    assert.equal(after.runs, before.runs, 'no run was made or moved');
    assert.equal(after.evidence, before.evidence, 'no evidence was written');
    assert.equal(after.landings, before.landings, 'nothing landed');
    assert.deepEqual(after.statuses, before.statuses, 'no status was posted');
    assert.deepEqual(after.tasks, before.tasks, 'no task moved');
    assert.deepEqual(after.notReverified, before.notReverified, 'the requirement stays not re-verified');
    assert.equal(loadTask(box.db, work.task.key).state, stateBefore);

    const acknowledged = listOutsideWork(box.db).find((item) => item.id === entry.id);
    assert.equal(acknowledged?.ack_decision_id, committed.decision_id);
    assert.equal(
      needsDecisions(box.db).filter((item) => item.subject === entry.id).length,
      0,
      'the acknowledged change leaves the list',
    );
    assert.equal(listOutsideWork(box.db, { open: true }).length, 0);
  } finally {
    await box.close();
  }
});
