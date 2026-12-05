/**
 * The two owner decisions a task has in this build: approve it, and cancel it.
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
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import { refusedError } from '../core/errors.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { TASK_CANCEL_KIND, TASK_APPROVE_KIND } from './names.ts';
import { prUrlOf } from './read.ts';
import { isAllowedTransition, settleReady, transition } from './states.ts';
import { loadTask, type TaskRow } from './store.ts';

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

/** Everything the owner is shown before approving a task. */
export function approvalFacts(db: DatabaseSync, key: string, _input: DecisionValues | undefined, env: DecisionEnv): DecisionValues {
  const task = loadTask(db, key);
  if (task.state !== 'PROPOSED') {
    throw refusedError(
      `Task ${task.key} is ${task.state}, so it is not waiting for approval.`,
      'Only a PROPOSED task waits for the owner: one citing approved requirement ids starts by itself.',
    );
  }
  return {
    key: task.key,
    objective: task.objective,
    maintenance_reason: task.maintenance_reason,
    source: task.source,
    target: task.target,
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

/** Moves the task to CANCELLED through the state table, which records the transition. */
export function applyTaskCancel(db: DatabaseSync, decision: CommittedDecision, _env: DecisionEnv): void {
  transition(db, {
    key: decision.subject,
    to: 'CANCELLED',
    by: 'owner',
    actor: 'owner',
    route: decision.route,
    now: decision.at,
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
