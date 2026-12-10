import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  STATE_TRANSITIONS,
  TASK_STATES,
  isAllowedTransition,
  transition,
  type TaskState,
  type TransitionBy,
} from '../../src/tasks/states.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { isRefused } from '../specs/helpers.ts';
import { taskRows } from './helpers.ts';

const BY: readonly TransitionBy[] = ['agent', 'owner', 'service'];

/** The edges the contract lists as single rows, written as `from -> to`. */
const LISTED: readonly (readonly [TaskState | null, TaskState, readonly TransitionBy[]])[] = [
  [null, 'PROPOSED', ['agent', 'owner']],
  ['PROPOSED', 'READY', ['service']],
  ['READY', 'IN_PROGRESS', ['agent']],
  ['CHANGES_REQUESTED', 'IN_PROGRESS', ['agent']],
  ['IN_PROGRESS', 'READY', ['agent', 'service']],
  ['IN_PROGRESS', 'CHANGES_REQUESTED', ['agent', 'service']],
  ['IN_PROGRESS', 'SUBMITTED', ['agent']],
  ['SUBMITTED', 'VERIFYING', ['service']],
  ['VERIFYING', 'SUBMITTED', ['service']],
  ['VERIFYING', 'CHANGES_REQUESTED', ['service']],
  ['VERIFYING', 'BLOCKED', ['service']],
  ['VERIFYING', 'NEEDS_APPROVAL', ['service']],
  ['VERIFYING', 'REVIEW', ['service']],
  ['VERIFYING', 'VERIFIED', ['service']],
  ['NEEDS_APPROVAL', 'VERIFYING', ['service']],
  ['NEEDS_APPROVAL', 'CHANGES_REQUESTED', ['owner']],
  ['REVIEW', 'CHANGES_REQUESTED', ['owner']],
  ['REVIEW', 'VERIFIED', ['owner']],
  ['REVIEW', 'VERIFYING', ['service']],
  ['VERIFIED', 'VERIFYING', ['service']],
  ['BLOCKED', 'READY', ['owner']],
];

/** "any but COMPLETED, CANCELLED": every state the owner may cancel from. */
const CANCEL_FROM: readonly TaskState[] = [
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
];

/** "any but PROPOSED, READY, COMPLETED, CANCELLED": every state landing may complete from. */
const COMPLETE_FROM: readonly TaskState[] = [
  'IN_PROGRESS',
  'SUBMITTED',
  'VERIFYING',
  'CHANGES_REQUESTED',
  'BLOCKED',
  'NEEDS_APPROVAL',
  'REVIEW',
  'VERIFIED',
];

function listedBy(from: TaskState | null, to: TaskState): readonly TransitionBy[] {
  const row = LISTED.find((entry) => entry[0] === from && entry[1] === to);
  return row?.[2] ?? [];
}

/** Whether the contract's table allows one edge for one actor. */
function expected(from: TaskState | null, to: TaskState, by: TransitionBy): boolean {
  const direct = listedBy(from, to);
  if (direct.includes(by)) return true;
  if (to === 'CANCELLED' && from !== null && CANCEL_FROM.includes(from)) return by === 'owner';
  if (to === 'COMPLETED' && from !== null && COMPLETE_FROM.includes(from)) return by === 'service';
  return false;
}

const FROM_STATES: readonly (TaskState | null)[] = [null, ...TASK_STATES];

test('FR-202.1 the state table holds exactly the transitions the contract lists, for exactly the actors it names', () => {
  for (const from of FROM_STATES) {
    for (const to of TASK_STATES) {
      for (const by of BY) {
        assert.equal(
          isAllowedTransition(from, to, by),
          expected(from, to, by),
          `${from ?? '(none)'} -> ${to} by ${by}`,
        );
      }
    }
  }

  // Every listed edge is in the data once, and no edge is in the data twice.
  for (const row of STATE_TRANSITIONS) {
    assert.ok(expected(row.from, row.to, row.by[0] as TransitionBy), `unexpected row ${row.from} -> ${row.to}`);
    const actors = STATE_TRANSITIONS.filter((other) => other.from === row.from && other.to === row.to);
    assert.equal(actors.length, 1, `${row.from} -> ${row.to} is listed twice`);
  }
});

test('FR-202.1 every allowed transition is applied and one outside the table is refused, changing nothing', () => {
  for (const from of FROM_STATES) {
    for (const to of TASK_STATES) {
      for (const by of BY) {
        const rows = taskRows();
        try {
          if (from === null) {
            // A task is created in PROPOSED; "(none) -> PROPOSED" is what a create records.
            assert.equal(isAllowedTransition(null, 'PROPOSED', by), expected(null, 'PROPOSED', by));
            continue;
          }
          const key = rows.insert(from);
          const eventsBefore = Number(rows.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0);

          if (expected(from, to, by)) {
            const outcome = transition(rows.db, {
              key,
              to,
              by,
              actor: by === 'service' ? 'service' : by,
              route: by === 'service' ? 'service' : 'terminal',
              now: new Date('2026-12-05T01:00:00.000Z'),
            });
            assert.equal(outcome.from, from);
            assert.equal(outcome.task.state, to);
            assert.equal(loadTask(rows.db, key).state, to);
            assert.equal(Number(rows.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0), eventsBefore + 1);
            continue;
          }

          assert.throws(
            () => transition(rows.db, { key, to, by, actor: 'service', route: 'service' }),
            isRefused,
            `${from} -> ${to} by ${by} must be refused`,
          );
          assert.equal(loadTask(rows.db, key).state, from, `${from} -> ${to} by ${by} must change nothing`);
          assert.equal(Number(rows.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0), eventsBefore);
        } finally {
          rows.close();
        }
      }
    }
  }
});

test('FR-202.1 a transition the table does not list leaves the whole task as it was', () => {
  const rows = taskRows();
  try {
    const key = rows.insert('IN_PROGRESS');
    const before = rows.db.prepare('SELECT * FROM tasks WHERE key = ?').get(key);
    assert.throws(() => transition(rows.db, { key, to: 'PROPOSED', by: 'agent', actor: 'agent:pi', route: 'mcp' }), isRefused);
    assert.deepEqual(rows.db.prepare('SELECT * FROM tasks WHERE key = ?').get(key), before);
    assert.equal(Number(rows.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0), 0);
  } finally {
    rows.close();
  }
});

test('FR-202.1 a task in a final state goes nowhere, and an unknown key is not found', () => {
  const rows = taskRows();
  try {
    const completed = rows.insert('COMPLETED');
    for (const to of TASK_STATES) {
      assert.equal(isAllowedTransition('COMPLETED', to, 'owner'), false, `COMPLETED -> ${to}`);
      assert.throws(() => transition(rows.db, { key: completed, to, by: 'owner', actor: 'owner', route: 'terminal' }), isRefused);
    }
    const cancelled = rows.insert('CANCELLED');
    for (const to of TASK_STATES) {
      assert.throws(() => transition(rows.db, { key: cancelled, to, by: 'owner', actor: 'owner', route: 'terminal' }), isRefused);
    }
    assert.throws(
      () => transition(rows.db, { key: 'APP-404', to: 'READY', by: 'service', actor: 'service', route: 'service' }),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 3,
    );
  } finally {
    rows.close();
  }
});

test('FR-202.2 every transition is one event carrying the actor, the route and the time', () => {
  const rows = taskRows();
  try {
    const key = rows.insert('READY');
    const at = new Date('2026-12-05T02:03:04.005Z');
    transition(rows.db, { key, to: 'IN_PROGRESS', by: 'agent', actor: 'agent:pi', route: 'mcp', now: at });
    transition(rows.db, { key, to: 'SUBMITTED', by: 'agent', actor: 'agent:pi', route: 'mcp', now: at });

    const events = rows.db.prepare('SELECT * FROM events ORDER BY seq ASC').all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      events.map((event) => [
        String(event['type']),
        String(event['subject']),
        String(event['actor']),
        String(event['route']),
        String(event['at']),
        JSON.parse(String(event['data_json'])),
      ]),
      [
        ['task.transition', key, 'agent:pi', 'mcp', at.toISOString(), { by: 'agent', from: 'READY', to: 'IN_PROGRESS' }],
        ['task.transition', key, 'agent:pi', 'mcp', at.toISOString(), { by: 'agent', from: 'IN_PROGRESS', to: 'SUBMITTED' }],
      ],
    );
  } finally {
    rows.close();
  }
});

test('FR-202.2 a refused transition writes no event at all', () => {
  const rows = taskRows();
  try {
    const key = rows.insert('SUBMITTED');
    assert.throws(() => transition(rows.db, { key, to: 'PROPOSED', by: 'owner', actor: 'owner', route: 'terminal' }), isRefused);
    assert.equal(Number(rows.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0), 0);
  } finally {
    rows.close();
  }
});
