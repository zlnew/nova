/**
 * The owner decisions a task has in this build: approve it, cancel it, and unblock it.
 *
 * Approving is what a task with a maintenance reason waits for; a task that cites approved
 * requirement ids never needs it. What the owner is shown is the task as it stands and the
 * rule its branches match in the repo's approved `nova.yaml`, so the approval is made with the
 * profile and merger that will govern it in view. The effect records the grant and lets the
 * state table decide when the task may start: approval is not a shortcut past a dependency.
 *
 * Cancelling moves the task to CANCELLED from any state but COMPLETED, which the table allows
 * for the owner alone. What the owner is shown is the state, the failures used and the pull
 * request, if one is open.
 *
 * Unblocking is the way back from BLOCKED: the table allows it to READY for the owner, and the
 * failures used are reset to zero, so the task gets its three attempts again (FR-205.2). It does
 * not submit anything, so the next attempt starts when an agent claims it and submits.
 *
 * Reviewing is what a task waits for once every gate passed on a profile that asks the owner to
 * look (FR-410). What the owner is shown is the pull request, the head that was verified, the tree
 * the run judged and the gates it came to, so accepting passes the gate and asking for changes
 * sends the work back with a note the next holder reads.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import { internalError, refusedError, usageError } from '../core/errors.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { addNote } from './leases.ts';
import { TASK_APPROVE_KIND, TASK_CANCEL_KIND, TASK_REVIEW_KIND, TASK_UNBLOCK_KIND } from './names.ts';
import { prUrlOf } from './read.ts';
import { isAllowedTransition, settleReady, transition } from './states.ts';
import { dependencyKeysOf, loadTask, type TaskRow } from './store.ts';

/** The rule a task's branches match, as the owner reads it, or null while nothing is approved. */
function ruleFacts(db: DatabaseSync, env: DecisionEnv, task: TaskRow): DecisionValues | null {
  const approved = approvedConfig(db, env, task.repo_id);
  if (approved === undefined) return null;
  const rule = matchRule(approved.config, task.source, task.target);
  return {
    index: rule.rule_index + 1,
    source: [...rule.source],
    target: [...rule.target],
    merger: rule.merger,
    profile: rule.profile,
    method: rule.method,
  };
}

/** The repo and project a task hangs from, as the owner reads them. */
function ownerOf(db: DatabaseSync, task: TaskRow): { repo: string; project: string } {
  const row = db
    .prepare(
      `SELECT r.gh_owner AS gh_owner, r.gh_name AS gh_name, p.slug AS slug
         FROM repos r JOIN projects p ON p.id = r.project_id
        WHERE r.id = ?`,
    )
    .get(task.repo_id) as Record<string, unknown> | undefined;
  if (row === undefined) throw internalError('a task points at a repo that does not exist');
  return { repo: `${String(row['gh_owner'])}/${String(row['gh_name'])}`, project: String(row['slug']) };
}

/**
 * Everything the owner is shown before approving a task.
 *
 * Every value of the task that has an effect is here, because what is shown is also what the
 * digest covers: a task that moved between the challenge and the commit is refused rather than
 * approved on a fact the owner never saw. The repo, the branches, the requirements, the paths
 * and the dependencies a task carries all change what it may do, so all of them are shown.
 */
export function approvalFacts(db: DatabaseSync, key: string, _input: DecisionValues | undefined, env: DecisionEnv): DecisionValues {
  const task = loadTask(db, key);
  if (task.state !== 'PROPOSED') {
    throw refusedError(
      `Task ${task.key} is ${task.state}, so it is not waiting for approval.`,
      'Only a PROPOSED task waits for the owner: one citing approved requirement ids starts by itself.',
    );
  }
  const owner = ownerOf(db, task);
  return {
    key: task.key,
    state: task.state,
    repo: owner.repo,
    project: owner.project,
    objective: task.objective,
    maintenance_reason: task.maintenance_reason,
    req_ids: [...task.req_ids],
    source: task.source,
    source_base: task.source_base,
    target: task.target,
    allowed_paths: [...task.allowed_paths],
    depends_on: dependencyKeysOf(db, task.id),
    failures: task.failures,
    rule: ruleFacts(db, env, task),
  };
}

/** Records the approval, then lets the state table decide whether the task may start now. */
export function applyTaskApproval(db: DatabaseSync, decision: CommittedDecision, _env: DecisionEnv): void {
  const task = loadTask(db, decision.subject);
  if (task.state !== 'PROPOSED') {
    throw refusedError(
      `Task ${task.key} is ${task.state}, so there is nothing to approve.`,
      'Prepare the decision again from the task as it stands.',
    );
  }

  db.prepare('UPDATE tasks SET approved_decision_id = ? WHERE id = ? AND state = ?').run(decision.id, task.id, 'PROPOSED');
  settleReady(db, task.key, {
    actor: 'owner',
    route: decision.route,
    reason: 'the owner approved it',
    now: decision.at,
  });
}

/** Everything the owner is shown before cancelling a task. */
export function cancelFacts(db: DatabaseSync, key: string, _input: DecisionValues | undefined, _env: DecisionEnv): DecisionValues {
  const task = loadTask(db, key);
  if (!isAllowedTransition(task.state, 'CANCELLED', 'owner')) {
    throw refusedError(
      `Task ${task.key} is ${task.state}, so it cannot be cancelled.`,
      task.state === 'COMPLETED' ? 'A completed task is history; nothing follows it.' : 'A cancelled task stays cancelled.',
    );
  }
  return {
    key: task.key,
    state: task.state,
    failures: task.failures,
    pr: prUrlOf(db, task),
  };
}

/**
 * Moves the task to CANCELLED through the state table, and ends whatever lease it held.
 *
 * A cancel is the owner's, so it is not the holder's to keep: the lease goes with it, and the
 * agent holding it is refused by the usual check the next time it calls about the task. The
 * pull request is closed outside this transaction — a decision may not reach the network — by
 * the step that closes what a cancelled task left open.
 */
export function applyTaskCancel(db: DatabaseSync, decision: CommittedDecision, _env: DecisionEnv): void {
  transition(db, {
    key: decision.subject,
    to: 'CANCELLED',
    by: 'owner',
    actor: 'owner',
    route: decision.route,
    now: decision.at,
  });
  const task = loadTask(db, decision.subject);
  if (task.lease_id === null) return;
  // A lease that a sweep or a release already ended is ended, so this clears what is there and
  // never turns a race into a refused cancel.
  db.prepare(
    `UPDATE tasks SET prior_state = NULL, lease_id = NULL, lease_holder = NULL, lease_expires_at = NULL
      WHERE id = ?`,
  ).run(task.id);
}

/** Everything the owner is shown before unblocking a task. */
export function unblockFacts(db: DatabaseSync, key: string, _input: DecisionValues | undefined, _env: DecisionEnv): DecisionValues {
  const task = loadTask(db, key);
  if (task.state !== 'BLOCKED') {
    throw refusedError(
      `Task ${task.key} is ${task.state}, so it is not blocked.`,
      'Only a BLOCKED task waits for an unblock; a task with retries left goes back to the agent by itself.',
    );
  }
  return {
    key: task.key,
    state: task.state,
    failures: task.failures,
    pr: prUrlOf(db, task),
    effect: 'the task becomes READY with its failures reset to zero, and the next claim starts a fresh attempt, and runs before the unblock no longer count toward the cap on the same head',
  };
}

/** Moves the task to READY, resetting the failures it used on the way. */
export function applyTaskUnblock(db: DatabaseSync, decision: CommittedDecision, _env: DecisionEnv): void {
  transition(db, {
    key: decision.subject,
    to: 'READY',
    by: 'owner',
    actor: 'owner',
    route: decision.route,
    now: decision.at,
    data: { reason: 'the owner unblocked it', failures_before: decision.facts['failures'] ?? null },
    apply: (inner, current) => {
      inner.prepare('UPDATE tasks SET failures = 0 WHERE id = ?').run(current.id);
    },
  });
}

export const taskApproveKind: DecisionKind = {
  name: TASK_APPROVE_KIND,
  facts: (db, subject, input, env) => approvalFacts(db, subject, input, env),
  effect: (db, decision, env) => applyTaskApproval(db, decision, env),
};

export const taskCancelKind: DecisionKind = {
  name: TASK_CANCEL_KIND,
  facts: (db, subject, input, env) => cancelFacts(db, subject, input, env),
  effect: (db, decision, env) => applyTaskCancel(db, decision, env),
};

export const taskUnblockKind: DecisionKind = {
  name: TASK_UNBLOCK_KIND,
  facts: (db, subject, input, env) => unblockFacts(db, subject, input, env),
  effect: (db, decision, env) => applyTaskUnblock(db, decision, env),
};

/** The two ways a review ends: the gates pass, or the change goes back to the agent. */
type ReviewDecision = 'accept' | 'changes';

/** One value of an input, when it is text and not blank. */
function textIn(input: DecisionValues, key: string): string | undefined {
  const value = input[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** The decision a review calls for, as the command that shaped it named it. */
function reviewDecisionOf(input: DecisionValues): ReviewDecision {
  const value = input['decision'];
  if (value === 'accept' || value === 'changes') return value;
  throw usageError(
    'A review decides one thing: accept the change, or ask for another one.',
    'Pass "decision" as "accept" or "changes", as "nova task review" does.',
  );
}

/** What the run that put a task in REVIEW judged: the gates it came to, and the tree it merged. */
interface ReviewedRun {
  readonly run: string | null;
  readonly gates: readonly DecisionValues[];
  readonly tree: string | null;
}

/**
 * The run a review is about, read from the transition that brought the task to REVIEW.
 *
 * The gates are the ones the run settled with — a waived gate reads WAIVED there — so what the
 * owner is shown is the verdict the state was reached on, not a fresh reading that could differ.
 */
function reviewedRunOf(db: DatabaseSync, task: TaskRow): ReviewedRun {
  const row = db
    .prepare(
      `SELECT data_json AS data FROM events
        WHERE type = 'task.transition' AND subject = ? AND json_extract(data_json, '$.to') = 'REVIEW'
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(task.key) as Record<string, unknown> | undefined;
  if (row === undefined) return { run: null, gates: [], tree: null };

  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row['data']));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    data = {};
  }
  const run = typeof data['run'] === 'string' ? data['run'] : null;
  const settled = data['gates'];
  const gates = Array.isArray(settled)
    ? settled.filter((gate): gate is DecisionValues => gate !== null && typeof gate === 'object' && !Array.isArray(gate))
    : [];
  return { run, gates, tree: run === null ? null : mergedTreeOf(db, run) };
}

/** The merge result the tree of one run was taken from, or null when it judged no merge result. */
function mergedTreeOf(db: DatabaseSync, runId: string): string | null {
  const row = db.prepare('SELECT merge_tree FROM runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
  return row === undefined || row['merge_tree'] === null || row['merge_tree'] === undefined ? null : String(row['merge_tree']);
}

/** The pull request a review is about: its row, its URL and the head the owner is shown. */
function pullUnderReview(db: DatabaseSync, task: TaskRow): { readonly id: string | null; readonly url: string | null; readonly head: string | null } {
  const url = prUrlOf(db, task);
  if (task.pr_id === null) return { id: null, url, head: null };
  const row = db.prepare('SELECT head_sha FROM managed_prs WHERE id = ?').get(task.pr_id) as Record<string, unknown> | undefined;
  const head = row === undefined || row['head_sha'] === null || row['head_sha'] === undefined ? null : String(row['head_sha']);
  return { id: task.pr_id, url, head };
}

/**
 * Everything the owner is shown before reviewing a change.
 *
 * The head is the one the review is recorded against: accepting binds the review to it, so a run
 * of anything else is not what the owner passed. Requesting changes needs the note, because the
 * note is the whole of what the next holder is given.
 */
export function reviewFacts(db: DatabaseSync, key: string, input: DecisionValues | undefined, _env: DecisionEnv): DecisionValues {
  const task = loadTask(db, key);
  if (task.state !== 'REVIEW') {
    throw refusedError(
      `Task ${task.key} is ${task.state}, so it is not waiting for your review.`,
      'Only a task whose gates all passed on a profile that asks for review waits for one.',
    );
  }

  const values = input ?? {};
  const decision = reviewDecisionOf(values);
  const note = textIn(values, 'note');
  if (decision === 'changes' && note === undefined) {
    throw usageError(
      `Asking for changes on ${task.key} needs the note the next holder reads.`,
      'Pass the note with the decision: it is what the next context package carries.',
    );
  }

  const pull = pullUnderReview(db, task);
  if (decision === 'accept' && pull.head === null) {
    throw refusedError(
      `Task ${task.key} has no verified head to accept.`,
      'A review accepts a pull request head; submit the work again and let the run verify it.',
    );
  }

  const reviewed = reviewedRunOf(db, task);
  return {
    key: task.key,
    state: task.state,
    repo: ownerOf(db, task).repo,
    pr: pull.url,
    head: pull.head,
    verified_tree: reviewed.tree,
    gates: reviewed.gates.map((gate) => ({ gate: gate['gate'] ?? null, result: gate['result'] ?? null })),
    decision,
    note: note ?? null,
    effect:
      decision === 'accept'
        ? 'every gate passes, the task becomes VERIFIED and the pull request is reported as verified'
        : `the task becomes CHANGES_REQUESTED with this note, and that attempt counts as one of its three`,
  };
}

/**
 * Records the review, and moves the task along the edge the state table holds for it.
 *
 * Accepting passes the gate: the task becomes VERIFIED and the review is bound to the head it
 * was made on, so a later run can tell whether the owner has already passed this content.
 * Requesting changes sends the work back, counts one of the task's three attempts and leaves the
 * note the next holder reads in the task itself, where every later package carries it.
 */
export function applyTaskReview(db: DatabaseSync, decision: CommittedDecision, env: DecisionEnv): void {
  const accepted = decision.facts['decision'] === 'accept';
  const head = decision.facts['head'] === null || decision.facts['head'] === undefined ? null : String(decision.facts['head']);
  const note = decision.facts['note'] === null || decision.facts['note'] === undefined ? null : String(decision.facts['note']);
  const prId = pullUnderReview(db, loadTask(db, decision.subject)).id;

  transition(db, {
    key: decision.subject,
    to: accepted ? 'VERIFIED' : 'CHANGES_REQUESTED',
    by: 'owner',
    actor: 'owner',
    route: decision.route,
    now: decision.at,
    data: { decision: accepted ? 'accept' : 'changes', head, note },
    apply: (inner, current) => {
      if (accepted) {
        if (prId !== null) inner.prepare("UPDATE managed_prs SET state = 'verified', review_head = ? WHERE id = ?").run(head, prId);
        return;
      }
      // The edge the table holds for a request for changes counts as one of the task's three
      // attempts, which is what the next failure is measured against.
      inner.prepare('UPDATE tasks SET failures = ? WHERE id = ?').run(current.failures + 1, current.id);
      if (prId !== null) inner.prepare("UPDATE managed_prs SET state = 'changes_requested' WHERE id = ?").run(prId);
    },
  });

  if (note !== null) addNote(db, { key: decision.subject, text: note, now: decision.at, env });
}

export const taskReviewKind: DecisionKind = {
  name: TASK_REVIEW_KIND,
  facts: (db, subject, input, env) => reviewFacts(db, subject, input, env),
  effect: (db, decision, env) => applyTaskReview(db, decision, env),
};
