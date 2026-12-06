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
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import { conflictError, internalError, refusedError } from '../core/errors.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { TASK_APPROVE_KIND, TASK_CANCEL_KIND, TASK_UNBLOCK_KIND } from './names.ts';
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
  const ended = db
    .prepare(
      `UPDATE tasks SET prior_state = NULL, lease_id = NULL, lease_holder = NULL, lease_expires_at = NULL
        WHERE id = ? AND lease_id = ?`,
    )
    .run(task.id, task.lease_id);
  if (Number(ended.changes) !== 1) {
    throw conflictError(
      `The lease on ${task.key} changed while the cancel was being recorded.`,
      'Prepare the cancel again from the task as it stands.',
    );
  }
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
