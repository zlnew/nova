/**
 * Holding a task: the claim, the lease that comes with it, giving it back, and sweeping the
 * ones nobody gave back.
 *
 * A claim is one transition of the state table and one write of the lease beside it, inside one
 * transaction, and the write is conditional on the state it read. Two claims of the same task
 * therefore cannot both land: the first moves the task to IN_PROGRESS and the second finds it
 * there and is refused, so exactly one lease exists. The state the claim came from is kept as
 * `prior_state`: releasing or expiry return the task to that state and no other, so a task
 * claimed from READY never comes back as CHANGES_REQUESTED.
 *
 * A lease is a random 128-bit id and an expiry time. The id is the whole of the holder's proof:
 * a call that names a different id — one from another task, one from a lease already released,
 * one from a lease that ran out — is refused and changes nothing. Every call the holder makes
 * renews it, so a long run does not fall out from under an agent that is working. Because it is
 * proof, it travels only in the replies to its holder — the claim and the context — and is in
 * no view, event, log or error message.
 *
 * A note carries what the next holder needs, and every package carries all of them, so a holder
 * may add only a fixed number to one task; the owner, who reads the packages, is not counted.
 *
 * The sweep runs where the service's own cycle runs, so it needs no timer of its own and cannot
 * outlive the process that runs it. It reads the tasks whose lease has run out and returns each
 * to its prior state through the same transition, reading the lease again before it acts, and
 * it leaves a task it cannot put back with its row as it was while the rest still come back.
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { conflictError, internalError, refusedError } from '../core/errors.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { faultPoint } from '../core/fault.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import { contextPackage, storePackage, type ContextPackage } from './package.ts';
import { STARTABLE_STATES } from './read.ts';
import { transition, type TaskState, type TransitionOutcome } from './states.ts';
import { loadTask, type TaskRow } from './store.ts';

const HOUR_MS = 3_600_000;

/** The longest agent label a claim records. */
export const MAX_AGENT_LABEL = 64;

/** The longest note one call may add. */
export const MAX_NOTE_CHARS = 4000;

/** How many notes the holder of a task may add. */
export const MAX_NOTES_PER_TASK = 100;

/** A label an agent may hold a lease under: one word, so an event stays one field. */
const AGENT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Control characters a note may not hold; a newline and a tab are text, the rest is not. */
const NOTE_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** One claim as its holder reads it. */
export interface Claimed {
  readonly lease_id: string;
  readonly expires_at: string;
  readonly package: ContextPackage;
}

export interface ClaimInput {
  readonly key: string;
  /** The label to hold the lease under; defaults to the calling client's. */
  readonly agent?: string | undefined;
  /** What a claim that names no label is recorded as. */
  readonly fallback_agent: string;
  /** `terminal` or `mcp`, as the transition records it. */
  readonly route: string;
  readonly now?: Date | undefined;
  readonly env: DecisionEnv;
}

export interface LeaseInput {
  readonly key: string;
  readonly lease_id: string;
  readonly now?: Date | undefined;
  readonly env: DecisionEnv;
}

/** A release records a transition, so it also says how the call arrived. */
export interface ReleaseInput extends LeaseInput {
  /** `terminal` or `mcp`, as the transition records it. */
  readonly route: string;
}

export interface NoteInput {
  readonly key: string;
  readonly text: string;
  /** Absent when the owner writes the note: no lease is checked and none is renewed. */
  readonly lease_id?: string | undefined;
  readonly now?: Date | undefined;
  readonly env: DecisionEnv;
}

/** A new lease id: 128 random bits, as hex. */
function newLeaseId(): string {
  return randomBytes(16).toString('hex');
}

/** The agent label a claim records, or a refusal naming the limit it broke. */
function agentLabelOf(value: string | undefined, fallback: string): string {
  const label = (value ?? fallback).trim();
  if (label === '') {
    throw refusedError('An agent label needs text.', 'Pass --agent <label>, such as "claude".');
  }
  if (label.length > MAX_AGENT_LABEL || !AGENT_LABEL.test(label)) {
    const shown = label.length > MAX_AGENT_LABEL ? `${label.slice(0, MAX_AGENT_LABEL)}...` : label;
    throw refusedError(
      `"${shown}" is not an agent label: at most ${MAX_AGENT_LABEL} characters, letters, digits, dot, dash or underscore.`,
      'Pass --agent <label>, such as "claude" or "pi".',
    );
  }
  return label;
}

/** The note text a call adds, or a refusal naming the limit it broke. */
function noteTextOf(value: string): string {
  const text = value.trim();
  if (text === '') {
    throw refusedError('A note needs text.', 'Write what the next holder of the task should know.');
  }
  if (text.length > MAX_NOTE_CHARS) {
    throw refusedError(
      `A note is at most ${MAX_NOTE_CHARS} characters; that one is ${text.length}.`,
      'Write what fits, or add a second note.',
    );
  }
  if (NOTE_CONTROL.test(text)) {
    throw refusedError('A note may not hold control characters.', 'Write plain text, with newlines between paragraphs.');
  }
  return text;
}

/** How many notes holders have added to one task. */
function holderNotesOfTask(db: DatabaseSync, taskId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS total FROM notes WHERE task_id = ? AND author <> 'owner'").get(taskId);
  return Number(row?.['total'] ?? 0);
}

/** A task already claimed has to say so, rather than offering an edge the table refuses for it. */
function assertClaimable(task: TaskRow): void {
  if (STARTABLE_STATES.includes(task.state)) return;
  throw refusedError(
    `Task ${task.key} is ${task.state}, so it cannot be claimed.`,
    task.state === 'IN_PROGRESS' && task.lease_expires_at !== null
      ? `An agent holds the lease until ${task.lease_expires_at}; it releases the task or the lease runs out.`
      : `Only a task in ${STARTABLE_STATES.join(' or ')} can be claimed.`,
  );
}

/** How long a lease lasts in this repo, from the `nova.yaml` version that binds. */
function leaseHours(db: DatabaseSync, env: DecisionEnv, repoId: string): number {
  const approved = approvedConfig(db, env, repoId);
  if (approved === undefined) {
    throw refusedError(
      'No nova.yaml version is approved for this task\'s repo, so no lease length is set.',
      'Approve one in your terminal with "nova config approve".',
    );
  }
  return approved.config.lease_hours;
}

/** When a lease taken at `now` runs out. */
function expiresAt(now: Date, hours: number): string {
  return new Date(now.getTime() + hours * HOUR_MS).toISOString();
}

/**
 * The task one lease id holds, or a refusal saying why the call cannot go on.
 *
 * The id must be the one on the task, the task must still be claimed, and the lease must still
 * be running: a lease that has run out is not a lease, whether or not the sweep has caught up.
 */
export function requireHeldLease(db: DatabaseSync, key: string, leaseId: string, now: Date): TaskRow {
  const task = loadTask(db, key);
  if (task.state !== 'IN_PROGRESS' || task.lease_id === null || task.lease_expires_at === null) {
    throw refusedError(
      `Task ${task.key} is ${task.state}, and no agent holds a lease on it.`,
      'Claim it with "nova task claim".',
    );
  }
  if (task.lease_id !== leaseId) {
    throw refusedError(
      `That is not the lease held on ${task.key}.`,
      `The lease on it is held by ${task.lease_holder ?? 'another agent'} until ${task.lease_expires_at}.`,
    );
  }
  if (task.lease_expires_at <= now.toISOString()) {
    throw refusedError(
      `The lease on ${task.key} ran out at ${task.lease_expires_at}.`,
      'Claim the task again: it returns to the state the claim took it from, with its notes.',
    );
  }
  return task;
}

/** Pushes the expiry out from a call the holder just made. */
function renew(db: DatabaseSync, env: DecisionEnv, task: TaskRow, leaseId: string, now: Date): string {
  const expires = expiresAt(now, leaseHours(db, env, task.repo_id));
  const written = db
    .prepare("UPDATE tasks SET lease_expires_at = ? WHERE id = ? AND lease_id = ? AND state = 'IN_PROGRESS'")
    .run(expires, task.id, leaseId);
  if (Number(written.changes) !== 1) {
    throw conflictError(
      `The lease on ${task.key} ended while it was being renewed.`,
      'Read the task again with "nova task show", then claim it if it is free.',
    );
  }
  return expires;
}

/**
 * Claims one task: one lease, one IN_PROGRESS, one package.
 *
 * Everything happens in one transaction: the state, the lease beside it and the package row are
 * written together, so a claim that is refused leaves no lease and no package behind. The lease
 * write is conditional on the state the claim read, which is what makes two racing claims give
 * exactly one lease.
 */
export function claimTask(db: DatabaseSync, input: ClaimInput): Claimed {
  const now = input.now ?? new Date();
  const label = agentLabelOf(input.agent, input.fallback_agent);
  const actor = `agent:${label}`;

  const claimed = withTx(db, (tx) => {
    const task = loadTask(tx, input.key);
    assertClaimable(task);
    const leaseId = newLeaseId();
    const expires = expiresAt(now, leaseHours(tx, input.env, task.repo_id));

    const outcome = transition(tx, {
      key: task.key,
      to: 'IN_PROGRESS',
      by: 'agent',
      actor,
      route: input.route,
      now,
      // The lease id is answered to the holder and recorded nowhere: the event says who took
      // the task, from where and until when.
      data: { agent: label, expires_at: expires, prior_state: task.state },
      apply: (inner, current) => {
        const written = inner
          .prepare(
            'UPDATE tasks SET prior_state = ?, lease_id = ?, lease_holder = ?, lease_expires_at = ? WHERE id = ? AND state = ?',
          )
          .run(current.state, leaseId, label, expires, current.id, current.state);
        if (Number(written.changes) !== 1) {
          throw conflictError(
            `Task ${task.key} moved while it was being claimed.`,
            'Read it again with "nova task show" and claim it if it is free.',
          );
        }
      },
    });

    storePackage(tx, input.env, outcome.task, now);
    return {
      lease_id: leaseId,
      expires_at: expires,
      package: contextPackage(tx, input.env, outcome.task, { lease_id: leaseId, expires_at: expires }, now),
    };
  });

  // The lease is live and holds the task, and nothing has used it yet: a stop here is row 7 of
  // the recovery table, which returns the task to where the claim took it from once the lease
  // has run out.
  faultPoint('K07');
  return claimed;
}

/** The package of a task the caller holds, renewed by the call. */
export function taskContext(db: DatabaseSync, input: LeaseInput): ContextPackage {
  const now = input.now ?? new Date();
  return withTx(db, (tx) => {
    const task = requireHeldLease(tx, input.key, input.lease_id, now);
    const expires = renew(tx, input.env, task, input.lease_id, now);
    const lease = { lease_id: input.lease_id, expires_at: expires };
    return contextPackage(tx, input.env, task, lease, now);
  });
}

/**
 * Adds one note to a task. With a lease the note is the holder's and the lease renews; without
 * one it is the owner's, which needs no lease and renews nothing.
 */
export function addNote(db: DatabaseSync, input: NoteInput): { note_id: string } {
  const now = input.now ?? new Date();
  const text = noteTextOf(input.text);
  return withTx(db, (tx) => {
    let task: TaskRow;
    let author: string;
    if (input.lease_id === undefined) {
      task = loadTask(tx, input.key);
      author = 'owner';
    } else {
      task = requireHeldLease(tx, input.key, input.lease_id, now);
      // The package carries every note of the task, so a holder may add only so many.
      const held = holderNotesOfTask(tx, task.id);
      if (held >= MAX_NOTES_PER_TASK) {
        throw refusedError(
          `Task ${task.key} already holds ${held} notes from its holders, and takes at most ${MAX_NOTES_PER_TASK} of them.`,
          'Put what is left in the submission summary or the report; only the owner may add more notes.',
        );
      }
      renew(tx, input.env, task, input.lease_id, now);
      author = `agent:${task.lease_holder ?? 'agent'}`;
    }
    const id = ulid(now.getTime());
    tx.prepare('INSERT INTO notes (id, task_id, author, text, created_at) VALUES (?, ?, ?, ?, ?)').run(
      id,
      task.id,
      author,
      text,
      now.toISOString(),
    );
    return { note_id: id };
  });
}

const CLEAR_LEASE = `UPDATE tasks SET prior_state = NULL, lease_id = NULL, lease_holder = NULL, lease_expires_at = NULL
                       WHERE id = ? AND state = ? AND lease_id IS ?`;

/** The same clear, but only while the lease it read is still the one that has run out. */
const CLEAR_LEASE_IF_DUE = `${CLEAR_LEASE} AND lease_expires_at <= ?`;

/**
 * Ends one lease on the task it was read from, inside the caller's transaction.
 *
 * A write that meets another lease is a refusal rather than a silent change: the caller read a
 * lease that is no longer the one on the task, so whatever it was about to record is about a
 * holder that is not there any more.
 */
export function clearLease(db: DatabaseSync, task: TaskRow, leaseId: string): void {
  const written = db.prepare(CLEAR_LEASE).run(task.id, task.state, leaseId);
  if (Number(written.changes) !== 1) {
    throw conflictError(
      `The lease on ${task.key} ended while it was being used.`,
      'Read the task again with "nova task show", then claim it if it is free.',
    );
  }
}

/**
 * The state a release or an expiry returns the task to, and the transition that takes it.
 *
 * The table allows IN_PROGRESS to reach both startable states, so the edge is chosen from the
 * record of where the claim came from and from nothing else. The lease is cleared in the same
 * transaction as the state, so no reader sees a task that is back in READY and still claimed.
 */
function restore(
  db: DatabaseSync,
  task: TaskRow,
  options: {
    by: 'agent' | 'service';
    actor: string;
    route: string;
    reason: string;
    /** Set for an expiry: the write lands only while the lease it read is still past due. */
    notAfter?: string | undefined;
    now: Date;
  },
): TransitionOutcome {
  const back: TaskState | null = task.prior_state;
  if (back === null || !STARTABLE_STATES.includes(back)) {
    throw internalError(
      `task ${task.key} was claimed without recording the state to return it to`,
      'The task row is damaged; restore the state directory from a backup.',
    );
  }
  const leaseId = task.lease_id;
  return transition(db, {
    key: task.key,
    to: back,
    by: options.by,
    actor: options.actor,
    route: options.route,
    now: options.now,
    // The lease id is the holder's proof, so it is in the holder's own replies and nowhere
    // else: the event says when and why the lease ended, not which id it was.
    data: { reason: options.reason, back_to: back },
    apply: (inner, current) => {
      const written =
        options.notAfter === undefined
          ? inner.prepare(CLEAR_LEASE).run(current.id, current.state, leaseId)
          : inner.prepare(CLEAR_LEASE_IF_DUE).run(current.id, current.state, leaseId, options.notAfter);
      if (Number(written.changes) !== 1) {
        throw conflictError(
          `The lease on ${task.key} ended while it was being returned.`,
          'Read the task again with "nova task show".',
        );
      }
    },
  });
}

/** Gives a held task back: the holder's own call, back to the state the claim came from. */
export function releaseTask(db: DatabaseSync, input: ReleaseInput): { state: TaskState } {
  const now = input.now ?? new Date();
  return withTx(db, (tx) => {
    const task = requireHeldLease(tx, input.key, input.lease_id, now);
    const outcome = restore(tx, task, {
      by: 'agent',
      actor: `agent:${task.lease_holder ?? 'agent'}`,
      route: input.route,
      reason: 'the holder released it',
      now,
    });
    return { state: outcome.to };
  });
}

export interface SweepOptions {
  readonly now?: Date | undefined;
  /** Called for a task the sweep could not put back, with why; the sweep goes on with the rest. */
  readonly onProblem?: ((key: string, cause: Error) => void) | undefined;
}

/**
 * Returns one task to its prior state once its lease has run out, and says whether it moved.
 *
 * The lease is read again here, inside the transaction, and the write is conditional on the
 * expiry the read saw. The list a sweep walks can be older than a renewal, or than a release
 * and a fresh claim, and a lease that still runs is nobody's to revoke.
 */
export function expireLease(db: DatabaseSync, key: string, now: Date): boolean {
  return withTx(db, (tx) => {
    const task = loadTask(tx, key);
    if (task.state !== 'IN_PROGRESS') return false;
    if (task.lease_expires_at === null) return false;
    if (task.lease_expires_at > now.toISOString()) return false;
    restore(tx, task, {
      by: 'service',
      actor: 'service',
      route: 'service',
      reason: 'the lease expired',
      notAfter: now.toISOString(),
      now,
    });
    return true;
  });
}

/**
 * Returns every task whose lease has run out to the state its claim came from, and answers the
 * keys it moved.
 *
 * A task that moved on — one submitted, cancelled or otherwise no longer claimed — is left as it
 * is: the sweep only touches a task that still stands IN_PROGRESS with a lease past its expiry,
 * and a task that changed underneath it is skipped rather than forced.
 *
 * One task that cannot be put back — a row with no state recorded to return it to, a store that
 * disagrees with itself — is reported through `onProblem` and left as it is. Stopping there
 * would leave every expired lease after it claimed for good.
 */
export function sweepExpiredLeases(db: DatabaseSync, options: SweepOptions = {}): string[] {
  const now = options.now ?? new Date();
  const rows = db
    .prepare(
      "SELECT key FROM tasks WHERE state = 'IN_PROGRESS' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ORDER BY key",
    )
    .all(now.toISOString()) as Array<Record<string, unknown>>;

  const swept: string[] = [];
  for (const row of rows) {
    const key = String(row['key']);
    try {
      if (expireLease(db, key, now)) swept.push(key);
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      options.onProblem?.(key, cause);
    }
  }
  return swept;
}
