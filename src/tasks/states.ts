/**
 * The task state table, and the one place a task changes state.
 *
 * The allowed transitions are data: one row per edge, in the order the contract lists them,
 * each naming who may take it and what starts it. Nothing else in Nova writes `tasks.state`;
 * a later feature adds a row here rather than a transition of its own, so asking for an edge
 * the table does not hold is refused wherever it comes from and leaves the task as it was.
 *
 * A transition and its event commit together. The event is what a report shows as "transitions
 * with actor, route and time", so it records who caused the move and how it arrived; the row
 * says where the task stands. A PROPOSED task also becomes READY without anyone asking, when
 * the table's condition holds: that is a transition by the service, and it is recorded as one.
 *
 * Bringing a task into being is the one edge a caller writes without `transition` — there is no
 * row to move yet — so it writes its event through `appendTransitionEvent`, which checks the
 * same table row and appends the same kind of event. Every later change goes through
 * `transition`, whatever triggers it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { conflictError, refusedError } from '../core/errors.ts';
import { appendEvent, type EventRow } from '../core/events.ts';
import { withTx } from '../store/db.ts';
import { approvedRequirementIds } from '../specs/approved.ts';
import { dependenciesCompleted, dependentsOf, loadTask, type TaskRow } from './store.ts';

/** Every state a task can stand in, the eight the contract names and the four it excepts. */
export const TASK_STATES = [
  'PROPOSED',
  'READY',
  'IN_PROGRESS',
  'SUBMITTED',
  'VERIFYING',
  'CHANGES_REQUESTED',
  'BLOCKED',
  'NEEDS_APPROVAL',
  'REVIEW',
  'VERIFIED',
  'COMPLETED',
  'CANCELLED',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/** The state nothing follows from. */
export const COMPLETED: TaskState = 'COMPLETED';

/** The state an owner's cancel puts a task in. */
export const CANCELLED: TaskState = 'CANCELLED';

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value);
}

/** Who is entitled to take an edge: the lease holder or claiming agent, the owner, the service. */
export type TransitionBy = 'agent' | 'owner' | 'service';

/** One edge of the table. `from` is null for the create that brings a task into being. */
export interface StateTransition {
  /** The state the task is in, or null when it does not exist yet. */
  readonly from: TaskState | null;
  readonly to: TaskState;
  /** Everyone allowed to take this edge. */
  readonly by: readonly TransitionBy[];
  /** What starts it, so a reader knows why the edge exists. */
  readonly when: string;
}

export const STATES_WITHOUT_CANCEL: readonly TaskState[] = TASK_STATES.filter((state) => state !== COMPLETED && state !== CANCELLED);

const STATES_WITHOUT_COMPLETION: readonly TaskState[] = TASK_STATES.filter(
  (state) => state !== 'PROPOSED' && state !== 'READY' && state !== COMPLETED && state !== CANCELLED,
);

function cancels(): StateTransition[] {
  return STATES_WITHOUT_CANCEL.map((from) => ({
    from,
    to: CANCELLED,
    by: ['owner'] as const,
    when: 'the owner cancels it',
  }));
}

function completions(): StateTransition[] {
  return STATES_WITHOUT_COMPLETION.map((from) => ({
    from,
    to: COMPLETED,
    by: ['service'] as const,
    when: 'a landing was recognised',
  }));
}

/** Every edge, in the order the contract lists them. */
export const STATE_TRANSITIONS: readonly StateTransition[] = [
  { from: null, to: 'PROPOSED', by: ['agent', 'owner'], when: 'create' },
  {
    from: 'PROPOSED',
    to: 'READY',
    by: ['service'],
    when: 'it cites only approved requirement ids or the owner approved it, and every dependency completed',
  },
  { from: 'READY', to: 'IN_PROGRESS', by: ['agent'], when: 'claim; a lease is granted' },
  { from: 'CHANGES_REQUESTED', to: 'IN_PROGRESS', by: ['agent'], when: 'claim; a lease is granted' },
  { from: 'IN_PROGRESS', to: 'READY', by: ['agent', 'service'], when: 'release or lease expiry, back to the state before the claim' },
  {
    from: 'IN_PROGRESS',
    to: 'CHANGES_REQUESTED',
    by: ['agent', 'service'],
    when: 'release or lease expiry, back to the state before the claim',
  },
  { from: 'IN_PROGRESS', to: 'SUBMITTED', by: ['agent'], when: 'submit with a valid lease' },
  { from: 'SUBMITTED', to: 'VERIFYING', by: ['service'], when: 'a run starts' },
  { from: 'VERIFYING', to: 'SUBMITTED', by: ['service'], when: 'the run was interrupted' },
  { from: 'VERIFYING', to: 'CHANGES_REQUESTED', by: ['service'], when: 'a check, an allowed path or a conflict failed' },
  { from: 'VERIFYING', to: 'BLOCKED', by: ['service'], when: 'the third failure' },
  { from: 'VERIFYING', to: 'NEEDS_APPROVAL', by: ['service'], when: 'only the config-change or test-integrity gate failed' },
  { from: 'VERIFYING', to: 'REVIEW', by: ['service'], when: 'everything else passed or was waived, and the profile asks for review' },
  { from: 'VERIFYING', to: 'VERIFIED', by: ['service'], when: 'every gate passed or was waived' },
  { from: 'NEEDS_APPROVAL', to: 'VERIFYING', by: ['service'], when: 'a waiver or a config approval; the run starts again' },
  { from: 'NEEDS_APPROVAL', to: 'CHANGES_REQUESTED', by: ['owner'], when: 'the owner asks for changes' },
  { from: 'REVIEW', to: 'CHANGES_REQUESTED', by: ['owner'], when: 'the owner asks for changes' },
  { from: 'REVIEW', to: 'VERIFIED', by: ['owner'], when: 'the owner accepts' },
  { from: 'REVIEW', to: 'VERIFYING', by: ['service'], when: 'the run went stale' },
  { from: 'VERIFIED', to: 'VERIFYING', by: ['service'], when: 'the run went stale' },
  { from: 'BLOCKED', to: 'READY', by: ['owner'], when: 'the owner unblocks it' },
  ...cancels(),
  ...completions(),
];

function label(from: TaskState | null): string {
  return from === null ? 'a new task' : from;
}

function actorLabel(by: TransitionBy): string {
  return by === 'agent' ? 'an agent' : `the ${by}`;
}

/** The edges out of one state. */
export function transitionsFrom(from: TaskState | null): StateTransition[] {
  return STATE_TRANSITIONS.filter((row) => row.from === from);
}

/** The edge for one move by one actor, or undefined when the table does not hold it. */
export function transitionFor(from: TaskState | null, to: TaskState, by: TransitionBy): StateTransition | undefined {
  return STATE_TRANSITIONS.find((row) => row.from === from && row.to === to && row.by.includes(by));
}

export function isAllowedTransition(from: TaskState | null, to: TaskState, by: TransitionBy): boolean {
  return transitionFor(from, to, by) !== undefined;
}

/** The edge, or a refusal that lists what the current state allows instead. */
export function assertTransitionAllowed(from: TaskState | null, to: TaskState, by: TransitionBy): StateTransition {
  const found = transitionFor(from, to, by);
  if (found !== undefined) return found;

  const out = transitionsFrom(from);
  const targets = out.map((row) => `${row.to} (${row.by.join(', ')})`);
  throw refusedError(
    from === null
      ? `A task starts in PROPOSED; it cannot move to ${to} for ${actorLabel(by)}.`
      : `A task in ${from} cannot move to ${to} for ${actorLabel(by)}.`,
    out.length === 0
      ? `${label(from)} is final: no transition follows it.`
      : `From ${label(from)} a task becomes ${targets.join(', ')}.`,
  );
}

export interface TransitionEventInput {
  readonly task: TaskRow;
  readonly from: TaskState | null;
  readonly to: TaskState;
  readonly by: TransitionBy;
  /** `owner`, `service`, or `agent:<label>`. */
  readonly actor: string;
  /** `terminal`, `ui`, `mcp` or `service`. */
  readonly route: string;
  /** Anything else this edge records, as event data. */
  readonly data?: Record<string, unknown> | undefined;
  readonly now?: Date | undefined;
}

/**
 * Appends the event of one transition. Every state change writes exactly one, and the edge it
 * describes is checked against the table here too, so a caller cannot record a move the table
 * does not hold.
 */
export function appendTransitionEvent(db: DatabaseSync, input: TransitionEventInput): EventRow {
  assertTransitionAllowed(input.from, input.to, input.by);
  return appendEvent(db, {
    actor: input.actor,
    route: input.route,
    type: 'task.transition',
    subject: input.task.key,
    data: { ...input.data, from: input.from, to: input.to, by: input.by },
    ...(input.now === undefined ? {} : { at: input.now.toISOString(), now: input.now }),
  });
}

export interface TransitionRequest {
  readonly key: string;
  readonly to: TaskState;
  readonly by: TransitionBy;
  readonly actor: string;
  readonly route: string;
  readonly data?: Record<string, unknown> | undefined;
  readonly now?: Date | undefined;
  /**
   * Runs in the same transaction, before the state changes, for whatever else the edge
   * changes: a lease on a claim, a failure count, a landing.
   */
  readonly apply?: ((db: DatabaseSync, task: TaskRow) => void) | undefined;
}

export interface TransitionOutcome {
  readonly from: TaskState | null;
  readonly to: TaskState;
  /** The task as it stands after the transition. */
  readonly task: TaskRow;
  readonly event: EventRow;
}

/**
 * Moves one task along one edge of the table, and records it.
 *
 * The task is read inside the transaction, the edge is checked against the table before
 * anything is written, and the state is written with its old value in the condition, so two
 * racing transitions cannot both apply. An edge the table does not hold refuses with nothing
 * written: no state, no event, no `apply` side effects. The state, whatever else the edge
 * changes, and the event commit together or not at all.
 */
export function transition(db: DatabaseSync, request: TransitionRequest): TransitionOutcome {
  return withTx(db, (tx) => applyTransition(tx, request));
}

function applyTransition(db: DatabaseSync, request: TransitionRequest): TransitionOutcome {
  const task = loadTask(db, request.key);
  const rule = assertTransitionAllowed(task.state, request.to, request.by);

  request.apply?.(db, task);

  const written = db
    .prepare('UPDATE tasks SET state = ? WHERE id = ? AND state = ?')
    .run(rule.to, task.id, task.state);
  if (Number(written.changes) !== 1) {
    throw conflictError(
      `Task ${task.key} moved while it was being changed.`,
      'Read it again with "nova task show" and ask for the transition once more.',
    );
  }

  const next = loadTask(db, request.key);
  const event = appendTransitionEvent(db, {
    task: next,
    from: task.state,
    to: rule.to,
    by: request.by,
    actor: request.actor,
    route: request.route,
    data: request.data,
    now: request.now,
  });

  if (rule.to === COMPLETED) settleDependents(db, next, request.now);

  return { from: task.state, to: rule.to, task: next, event };
}

/**
 * Whether a PROPOSED task now meets everything the table asks before READY: every dependency
 * completed, and either the owner approved it or it cites only approved requirement ids.
 */
export function readyToStart(db: DatabaseSync, task: TaskRow): boolean {
  if (task.state !== 'PROPOSED') return false;
  if (!dependenciesCompleted(db, task.id)) return false;
  if (task.approved_decision_id !== null) return true;
  if (task.req_ids.length === 0) return false;
  const approved = new Set(approvedRequirementIds(db, task.project_id));
  return task.req_ids.every((id) => approved.has(id));
}

export interface SettlementOptions {
  readonly actor: string;
  readonly route: string;
  readonly reason: string;
  readonly now?: Date | undefined;
}

/**
 * Moves a PROPOSED task to READY when it now qualifies, and leaves it PROPOSED when it does
 * not. Returns the transition, or null when there was nothing to do.
 */
export function settleReady(db: DatabaseSync, key: string, options: SettlementOptions): TransitionOutcome | null {
  if (!readyToStart(db, loadTask(db, key))) return null;
  return transition(db, {
    key,
    to: 'READY',
    by: 'service',
    actor: options.actor,
    route: options.route,
    now: options.now,
    data: { reason: options.reason },
  });
}

/** Every task waiting on a completed one is asked again whether it may start. */
function settleDependents(db: DatabaseSync, completed: TaskRow, now: Date | undefined): void {
  for (const dependent of dependentsOf(db, completed.id)) {
    settleReady(db, dependent.key, {
      actor: 'service',
      route: 'service',
      reason: `dependency ${completed.key} completed`,
      now,
    });
  }
}
