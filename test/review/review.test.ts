import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { commitDecision, prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { needsDecisions, type NeededDecision } from '../../src/decisions/needs.ts';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import { publishOutcome, publishReviewOutcomes, publishSubmission } from '../../src/publish/publish.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { openDatabase } from '../../src/store/db.ts';
import { taskReviewKind } from '../../src/tasks/kind.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { TASK_REVIEW_KIND } from '../../src/tasks/names.ts';
import { loadTask } from '../../src/tasks/store.ts';
import type { StatusRecord } from '../fake/state.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';

const VERIFY_CONTEXT = 'nova/verify';

/**
 * A repo whose profile asks the owner to look at a passing change.
 *
 * The one thing the box does not bring is the review gate: its approved profile passes straight
 * to verified, so the profile is approved again with `owner_review: true` before any work.
 */
async function reviewBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.box.approveConfig({
    checks: { unit: { run: 'test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: true, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
  box.trust('main', 'L1');
  return box;
}

/** One submitted change with its pull request opened and its run settled: what waits for review. */
async function waitingForReview(box: PublishBox): Promise<SubmittedWork> {
  const work = await box.work();
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  const verified = await box.verify(work.claimed);
  assert.equal(verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind, 'review');
  const settled = await publishOutcome(box.deps(), work.claimed);
  assert.equal(settled.kind, 'status', JSON.stringify(settled));
  return work;
}

/** The `nova/verify` statuses the fake GitHub holds for one commit, oldest first. */
function verifyStatuses(box: PublishBox, sha: string): StatusRecord[] {
  return (box.repo.statuses.get(sha) ?? []).filter((status) => status.context === VERIFY_CONTEXT);
}

/** The stored pull request row of one task. */
function prRow(db: DatabaseSync, taskId: string): Record<string, unknown> {
  const row = db.prepare('SELECT * FROM managed_prs WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
  assert.ok(row !== undefined, `no pull request row for task ${taskId}`);
  return row;
}

/** The decision kinds a review goes through, as a start that serves the owner's terminal does. */
function reviewKinds(): DecisionKinds {
  return createDecisionKinds([taskReviewKind]);
}

/** Prepares a review, as `nova task review` does before the owner is asked. */
function prepareReview(box: PublishBox, key: string, input: Record<string, unknown>): PreparedChallenge {
  return prepareDecision(
    reviewKinds(),
    box.db,
    { kind: TASK_REVIEW_KIND, subject: key, input, now: new Date(box.clock.now()) },
    box.box.env,
  );
}

/** Commits a prepared review in the terminal route, as the owner's terminal does. */
function commitReview(box: PublishBox, prepared: PreparedChallenge, note?: string) {
  return commitDecision(
    reviewKinds(),
    box.db,
    {
      challenge_id: prepared.challenge_id,
      route: 'terminal',
      typed: prepared.digest,
      ...(note === undefined ? {} : { note }),
      now: new Date(box.clock.now()),
    },
    box.box.env,
  );
}

test('FR-410.1 a passing change on a profile that asks for review waits in REVIEW, with its pull request listed for the owner', async () => {
  const box = await reviewBox();
  try {
    const work = await waitingForReview(box);

    // The gates passed, so the state is the owner's to move, not the agent's.
    assert.equal(loadTask(box.db, work.task.key).state, 'REVIEW');
    assert.equal(prRow(box.db, work.task.id)['state'], 'review');

    // The pull request says pending while the owner is looking, and says why.
    const ours = verifyStatuses(box, work.commit);
    const newest = ours[ours.length - 1];
    assert.ok(newest !== undefined, 'the head carries a status');
    assert.equal(newest.state, 'pending');
    assert.match(newest.description, /awaiting owner review/);

    // And it is what `nova decisions` lists, with the pull request the owner reads.
    const needed = needsDecisions(box.db).filter((item: NeededDecision) => item.subject === work.task.key);
    assert.equal(needed.length, 1);
    const item = needed[0];
    assert.ok(item !== undefined);
    assert.equal(item.kind, 'task.review');
    assert.equal(item.state, 'REVIEW');
    assert.equal(item.repo, 'acme/app');
    assert.match(item.pr ?? '', /^https:\/\/github\.com\/acme\/app\/pull\/\d+$/);
    assert.match(item.pr ?? '', new RegExp(`/pull/${String(prRow(box.db, work.task.id)['number'])}$`));
    assert.match(item.cause, /nova task review \S+ --accept/);
    assert.match(item.cause, /--request-changes --note/);
  } finally {
    await box.close();
  }
});

test('FR-410.2 accepting the review passes the gate, verifies the task and turns the pull request status green', async () => {
  const box = await reviewBox();
  try {
    const work = await waitingForReview(box);
    const prepared = prepareReview(box, work.task.key, { decision: 'accept' });

    // What the owner is shown is the change in front of them: the head, the tree it was merged
    // into and the gates that came to a pass.
    const facts = prepared.shown.facts;
    assert.equal(facts['key'], work.task.key);
    assert.equal(facts['head'], work.commit);
    assert.equal(facts['decision'], 'accept');
    assert.equal(facts['note'], null);
    assert.match(String(facts['pr']), /^https:\/\/github\.com\/acme\/app\/pull\/\d+$/);
    const verifiedTree = facts['verified_tree'];
    assert.match(String(verifiedTree), /^[0-9a-f]{40}$/, 'the tree the run merged is shown');
    const gates = facts['gates'] as Array<Record<string, unknown>>;
    assert.ok(gates.some((gate) => gate['gate'] === 'checks' && gate['result'] === 'PASS'), JSON.stringify(gates));
    assert.ok(
      gates.every((gate) => gate['result'] === 'PASS'),
      JSON.stringify(gates),
    );

    const committed = commitReview(box, prepared);
    assert.equal(committed.kind, TASK_REVIEW_KIND);
    assert.equal(committed.subject, work.task.key);
    assert.equal(committed.route, 'terminal');

    // The gate passes: the task is verified, and the review is bound to the head it was made on.
    assert.equal(loadTask(box.db, work.task.key).state, 'VERIFIED');
    const row = prRow(box.db, work.task.id);
    assert.equal(row['state'], 'verified');
    assert.equal(row['review_head'], work.commit);

    // The status follows the decision, on the head the owner reviewed.
    const outcomes = await publishReviewOutcomes(box.deps());
    assert.ok(outcomes.length >= 1, JSON.stringify(outcomes));
    const ours = verifyStatuses(box, work.commit);
    const newest = ours[ours.length - 1];
    assert.ok(newest !== undefined);
    assert.equal(newest.state, 'success');
    assert.match(newest.description, /verified/);

    // Nothing waits for the owner any more.
    assert.deepEqual(
      needsDecisions(box.db).filter((item) => item.subject === work.task.key),
      [],
    );
  } finally {
    await box.close();
  }
});

test('FR-410.2 asking for changes sets CHANGES_REQUESTED with the note the next context package carries', async () => {
  const box = await reviewBox();
  try {
    const work = await waitingForReview(box);
    const note = 'the parser drops the last line of the file';
    const prepared = prepareReview(box, work.task.key, { decision: 'changes', note });
    assert.equal(prepared.shown.facts['decision'], 'changes');
    assert.equal(prepared.shown.facts['note'], note);

    commitReview(box, prepared, note);

    const task = loadTask(box.db, work.task.key);
    assert.equal(task.state, 'CHANGES_REQUESTED');
    assert.equal(task.failures, 1, 'a request for changes counts as one of its three attempts');
    assert.equal(prRow(box.db, work.task.id)['state'], 'changes_requested');

    // The status says the change went back, not that it is still waiting.
    await publishReviewOutcomes(box.deps());
    const ours = verifyStatuses(box, work.commit);
    const newest = ours[ours.length - 1];
    assert.ok(newest !== undefined);
    assert.equal(newest.state, 'failure');
    assert.match(newest.description, /changes_requested/);

    // The next holder is given the owner's note in the package, which is how the agent learns
    // what has to change.
    const claimed = claimTask(box.db, {
      key: work.task.key,
      agent: 'claude',
      fallback_agent: 'nova',
      route: 'mcp',
      now: new Date(box.clock.now()),
      env: box.box.env,
    });
    assert.deepEqual(
      claimed.package.notes.map((entry) => [entry.author, entry.text]),
      [['owner', note]],
    );
  } finally {
    await box.close();
  }
});

test('a review is refused for a task that is not waiting for one, and needs the note when it asks for changes', async () => {
  const box = await reviewBox();
  try {
    const ready = box.box.insertTask('READY');
    const kinds = reviewKinds();
    const at = new Date(box.clock.now());

    assert.throws(
      () => prepareDecision(kinds, box.db, { kind: TASK_REVIEW_KIND, subject: ready, now: at }, box.box.env),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 4,
    );

    const work = await waitingForReview(box);
    assert.throws(
      () => prepareDecision(kinds, box.db, { kind: TASK_REVIEW_KIND, subject: work.task.key, input: { decision: 'changes' }, now: at }, box.box.env),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 2,
    );
  } finally {
    await box.close();
  }
});

test('FR-104.1 an owner review cannot be prepared or committed through MCP, and the attempt is recorded', () => {
  const db = openDatabase(':memory:');
  try {
    const kinds = reviewKinds();
    const handlers = decisionHandlers(kinds);
    const context: ServiceContext = { db, log: memoryLogger(), info: serviceInfo() };

    const request = (op: string, body: unknown): ServiceRequest => ({ op, client: 'mcp', version: '9.9.9', body });
    const refused = (error: unknown): boolean => {
      const failure = error as { exitCode?: number; message?: string };
      assert.equal(failure.exitCode, 6, `expected exit 6, got ${failure.exitCode}: ${failure.message}`);
      return true;
    };
    const handlerFor = (op: string): ServiceHandler => {
      const handler = handlers[op];
      assert.ok(handler !== undefined, `no handler for ${op}`);
      return handler;
    };

    assert.throws(
      () => handlerFor('decision.prepare')(request('decision.prepare', { kind: TASK_REVIEW_KIND, subject: 'APP-1' }), context),
      refused,
    );
    assert.throws(
      () => handlerFor('decision.commit')(request('decision.commit', { challenge_id: 'x', route: 'terminal', typed: 'y' }), context),
      refused,
    );

    // Both attempts are on the chain, so a decision asked for by an agent is visible afterwards.
    const rows = db.prepare("SELECT data_json FROM events WHERE type = 'decision.refused' ORDER BY seq").all() as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.length, 2);
    // The prepare names the kind it asked for; a commit that names no challenge has none to record.
    assert.match(String(rows[0]?.['data_json']), /"kind":"task\.review"/);
    assert.match(String(rows[1]?.['data_json']), /"op":"decision\.commit"/);
  } finally {
    db.close();
  }
});
