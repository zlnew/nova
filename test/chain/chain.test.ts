import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it, test } from 'node:test';
import { GENESIS_PREV_HASH, eventHash } from '../../src/core/canonical.ts';
import type { ChainHead, ChainStatus, EventRow } from '../../src/core/events.ts';
import { appendEvent, readChainHead, verifyChain } from '../../src/core/events.ts';
import { openDatabase, withTx } from '../../src/store/db.ts';

const AT = Date.parse('2026-12-05T00:00:00.000Z');
const CHAIN_LENGTH = 12;

function emptyDatabase(): DatabaseSync {
  return openDatabase(':memory:');
}

/** A valid chain of `count` events, appended in one transaction. */
function seedChain(db: DatabaseSync, count = CHAIN_LENGTH): EventRow[] {
  return withTx(db, (tx) => {
    const rows: EventRow[] = [];
    for (let index = 0; index < count; index += 1) {
      const at = new Date(AT + index * 60_000);
      rows.push(
        appendEvent(tx, {
          actor: index % 2 === 0 ? 'owner' : 'agent:test',
          route: index % 3 === 0 ? 'service' : 'terminal',
          type: index === 0 ? 'service.started' : 'task.updated',
          subject: `NV-${index + 1}`,
          data: { index, note: `event ${index}`, tags: ['a', null, index] },
          at: at.toISOString(),
          now: at,
        }),
      );
    }
    return rows;
  });
}

/** Deterministic PRNG (mulberry32): a failing mutation reproduces from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Values a tampered row can be given without touching the schema. */
function randomHex(random: () => number): string {
  let text = '';
  while (text.length < 64) text += Math.floor(random() * 16).toString(16);
  return text.slice(0, 64);
}

interface Mutation {
  readonly name: string;
  /** Applies one edit to the events table. */
  apply(tx: DatabaseSync, next: (max: number) => number, count: number, random: () => number): void;
}

const UPDATE = 'UPDATE events SET';

const MUTATIONS: readonly Mutation[] = [
  {
    name: 'changed subject',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} subject = ? WHERE seq = ?`).run('tampered', next(count));
    },
  },
  {
    name: 'changed data',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} data_json = ? WHERE seq = ?`).run('{"tampered":true}', next(count));
    },
  },
  {
    name: 'changed time',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} at = ? WHERE seq = ?`).run('2030-01-01T00:00:00.000Z', next(count));
    },
  },
  {
    name: 'changed actor',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} actor = ? WHERE seq = ?`).run('agent:forged', next(count));
    },
  },
  {
    name: 'changed type',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} type = ? WHERE seq = ?`).run('task.completed', next(count));
    },
  },
  {
    name: 'changed route',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} route = ? WHERE seq = ?`).run('ui', next(count));
    },
  },
  {
    name: 'changed hash',
    apply: (tx, next, count, random) => {
      tx.prepare(`${UPDATE} hash = ? WHERE seq = ?`).run(randomHex(random), next(count));
    },
  },
  {
    name: 'changed prev_hash',
    apply: (tx, next, count, random) => {
      tx.prepare(`${UPDATE} prev_hash = ? WHERE seq = ?`).run(randomHex(random), next(count));
    },
  },
  {
    name: 'deleted an event',
    apply: (tx, next, count) => {
      tx.prepare('DELETE FROM events WHERE seq = ?').run(next(count));
    },
  },
  {
    name: 'deleted the newest event',
    apply: (tx, _next, count) => {
      tx.prepare('DELETE FROM events WHERE seq = ?').run(count);
    },
  },
  {
    name: 'deleted the oldest event',
    apply: (tx, _next, _count) => {
      tx.prepare('DELETE FROM events WHERE seq = ?').run(1);
    },
  },
  {
    name: 'inserted a copy of an event at the end',
    apply: (tx, next, count) => {
      tx.prepare(
        `INSERT INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
         SELECT ?, at, actor, route, type, subject, data_json, prev_hash, hash, created_at
           FROM events WHERE seq = ?`,
      ).run(count + 1, next(count));
    },
  },
  {
    name: 'inserted an event with a foreign hash at the end',
    apply: (tx, _next, count, random) => {
      tx.prepare(
        `INSERT INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        count + 1,
        '2026-12-05T01:00:00.000Z',
        'agent:forged',
        'mcp',
        'task.created',
        'NV-99',
        '{}',
        randomHex(random),
        randomHex(random),
        '2026-12-05T01:00:00.000Z',
      );
    },
  },
  {
    name: 'inserted an event carrying the head hash',
    apply: (tx, _next, count) => {
      const head = tx.prepare('SELECT hash FROM events WHERE seq = ?').get(count) as Record<string, unknown>;
      tx.prepare(
        `INSERT INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        count + 1,
        '2026-12-05T01:00:00.000Z',
        'agent:test',
        'mcp',
        'task.created',
        'NV-99',
        '{}',
        String(head['hash']),
        String(head['hash']),
        '2026-12-05T01:00:00.000Z',
      );
    },
  },
  {
    name: 'swapped two events',
    apply: (tx, next, count) => {
      const first = next(count);
      // An offset of 1..count-1, so the pair is always two distinct events.
      const second = 1 + ((first - 1 + next(count - 1)) % count);
      assert.notEqual(second, first);
      tx.prepare(`${UPDATE} seq = ? WHERE seq = ?`).run(-1, first);
      tx.prepare(`${UPDATE} seq = ? WHERE seq = ?`).run(first, second);
      tx.prepare(`${UPDATE} seq = ? WHERE seq = ?`).run(second, -1);
    },
  },
  {
    name: 'wrote data that is not JSON',
    apply: (tx, next, count) => {
      tx.prepare(`${UPDATE} data_json = ? WHERE seq = ?`).run('not json', next(count));
    },
  },
];

class Rollback {
  readonly value: unknown;

  constructor(value: unknown) {
    this.value = value;
  }
}

/**
 * Drops the append-only triggers so a mutation can simulate someone editing the
 * database file directly, and returns the DDL needed to put them back.
 */
function openForTampering(tx: DatabaseSync): string[] {
  const rows = tx
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events'")
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) tx.exec(`DROP TRIGGER ${String(row['name'])}`);
  return rows.map((row) => String(row['sql']));
}

/**
 * Applies `mutate` inside a transaction, recomputes the chain there, and rolls the
 * mutation back, so one database serves every case.
 */
function verdictAfterTampering(db: DatabaseSync, heads: readonly ChainHead[], mutate: (tx: DatabaseSync) => void): ChainStatus {
  try {
    withTx(db, (tx) => {
      const triggers = openForTampering(tx);
      mutate(tx);
      for (const sql of triggers) tx.exec(sql);
      throw new Rollback(verifyChain(tx, { heads }));
    });
  } catch (error) {
    if (error instanceof Rollback) return error.value as ChainStatus;
    throw error;
  }
  throw new Error('the tampering transaction did not roll back');
}

test('NFR-04.1 a recorded head detects events deleted from the end of the chain', () => {
  const db = emptyDatabase();
  try {
    seedChain(db);
    const head = readChainHead(db);
    assert.ok(head !== null);
    assert.deepEqual(verifyChain(db, { heads: [head] }), {
      ok: true,
      checked: CHAIN_LENGTH,
      head,
      problems: [],
    });

    // The tail is invisible to the hashes themselves: what remains still links up.
    const truncated = verdictAfterTampering(db, [], (tx) => {
      tx.prepare('DELETE FROM events WHERE seq > ?').run(CHAIN_LENGTH - 3);
    });
    assert.equal(truncated.ok, true);
    assert.equal(truncated.head?.seq, CHAIN_LENGTH - 3);

    // Recorded outside the database, the head shows the three are gone.
    const checked = verdictAfterTampering(db, [head], (tx) => {
      tx.prepare('DELETE FROM events WHERE seq > ?').run(CHAIN_LENGTH - 3);
    });
    assert.equal(checked.ok, false);
    assert.deepEqual(
      checked.problems.map((problem) => problem.kind),
      ['truncated'],
    );
    assert.equal(checked.problems[0]?.expected, `${head.seq}:${head.hash}`);
  } finally {
    db.close();
  }
});

test('NFR-04.1 the chain check detects each of 1,000 random single-event mutations', () => {
  const seed = 0x5eed_4a11;
  const rounds = 1_000;
  const random = seeded(seed);
  const db = emptyDatabase();

  try {
    seedChain(db);
    const head = readChainHead(db);
    assert.ok(head !== null);

    const detected = new Map<string, number>();

    for (let round = 0; round < rounds; round += 1) {
      const mutation = MUTATIONS[Math.floor(random() * MUTATIONS.length)];
      assert.ok(mutation !== undefined);

      const status = verdictAfterTampering(db, [head], (tx) => {
        mutation.apply(tx, (max) => 1 + Math.floor(random() * max), CHAIN_LENGTH, random);
      });

      const where = `mutation ${round} of ${rounds} "${mutation.name}" (seed ${seed})`;
      assert.equal(status.ok, false, `${where} went undetected`);
      assert.ok(status.problems.length >= 1, `${where} reported no problem`);
      detected.set(mutation.name, (detected.get(mutation.name) ?? 0) + 1);
    }

    // Every mutation kind is exercised, so no kind is passed by luck.
    assert.deepEqual([...detected.keys()].sort(), MUTATIONS.map((mutation) => mutation.name).sort());
    assert.equal(
      [...detected.values()].reduce((total, count) => total + count, 0),
      rounds,
    );
  } finally {
    db.close();
  }
});

test('NFR-04.2 the database refuses UPDATE and DELETE on events and evidence through triggers', () => {
  const db = emptyDatabase();

  try {
    const [first] = seedChain(db, 1);
    assert.ok(first !== undefined);

    const triggerNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all()
      .map((row) => String((row as Record<string, unknown>).name));
    assert.deepEqual(triggerNames, [
      'events_no_delete',
      'events_no_update',
      'evidence_no_delete',
      'evidence_no_update',
      'runs_judged_frozen',
      'runs_no_delete_after_evidence',
    ]);

    withTx(db, (tx) => {
      tx.prepare(`INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)`).run('ws-1', 'ws', '/srv/ws', first.at);
      tx.prepare(
        `INSERT INTO projects (id, workspace_id, slug, prefix, created_at) VALUES (?, ?, ?, ?, ?)`,
      ).run('prj-1', 'ws-1', 'project', 'P1', first.at);
      tx.prepare(
        `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity, access, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('repo-1', 'prj-1', '/srv/repo', 'owner', 'name', 'git@github.com:owner/name.git', 'owner', 'Owner <owner@example.com>', 'ok', first.at);
      tx.prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, rule_index, merger, profile, method, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('pr-1', 'repo-1', 1, 'feature/x', 'develop', 0, 'nova', 'standard', 'squash', 'queued', first.at);
      tx.prepare(
        `INSERT INTO runs (id, pr_id, head, target_tip, config_digest, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('run-1', 'pr-1', 'head-sha', 'target-sha', 'config-sha', 'queued', first.at);
      tx.prepare(
        `INSERT INTO evidence (id, run_id, gate, result, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('evidence-1', 'run-1', 'checks', 'PASS', first.at, first.at);
    });

    assert.throws(() => db.prepare(`${UPDATE} subject = ? WHERE seq = ?`).run('tampered', first.seq), /append-only/i);
    assert.throws(() => db.prepare('DELETE FROM events WHERE seq = ?').run(first.seq), /append-only/i);
    assert.throws(
      () => db.prepare('UPDATE evidence SET result = ? WHERE id = ?').run('FAIL', 'evidence-1'),
      /append-only/i,
    );
    assert.throws(() => db.prepare('DELETE FROM evidence WHERE id = ?').run('evidence-1'), /append-only/i);

    const events = db.prepare('SELECT COUNT(*) AS count FROM events').get() as Record<string, unknown>;
    const evidence = db.prepare('SELECT COUNT(*) AS count FROM evidence').get() as Record<string, unknown>;
    assert.equal(Number(events['count']), 1);
    assert.equal(Number(evidence['count']), 1);
    assert.equal(verifyChain(db).ok, true);
  } finally {
    db.close();
  }
});

describe('core/events', () => {
  it('chains the first event from the genesis hash and matches the pinned vector', () => {
    const db = emptyDatabase();
    try {
      assert.equal(readChainHead(db), null);

      const first = withTx(db, (tx) =>
        appendEvent(tx, {
          actor: 'service',
          route: 'service',
          type: 'service.started',
          subject: '',
          at: '2026-12-05T00:00:00.000Z',
          now: new Date('2026-12-05T00:00:00.000Z'),
        }),
      );
      assert.equal(first.seq, 1);
      assert.equal(first.prev_hash, GENESIS_PREV_HASH);
      assert.equal(first.prev_hash, '0'.repeat(64));
      assert.equal(first.at, '2026-12-05T00:00:00.000Z');
      assert.equal(first.created_at, '2026-12-05T00:00:00.000Z');
      assert.equal(first.hash, '70cf00f4f3dc8cd5e3f373892ddee479d717c0734015037fef454b891c61b5e6');
      assert.deepEqual(readChainHead(db), { seq: 1, hash: first.hash });
    } finally {
      db.close();
    }
  });

  it('links every event to its predecessor and counts one seq each', () => {
    const db = emptyDatabase();
    try {
      const rows = seedChain(db, 5);
      assert.deepEqual(
        rows.map((row) => row.seq),
        [1, 2, 3, 4, 5],
      );
      for (let index = 1; index < rows.length; index += 1) {
        assert.equal(rows[index]?.prev_hash, rows[index - 1]?.hash, `event ${index + 1} links to its predecessor`);
      }
      assert.deepEqual(readChainHead(db), { seq: 5, hash: rows[4]?.hash });

      const status = verifyChain(db);
      assert.equal(status.ok, true);
      assert.equal(status.checked, 5);
      assert.deepEqual(status.problems, []);
    } finally {
      db.close();
    }
  });

  it('keeps events appended in one transaction on one chain', () => {
    const db = emptyDatabase();
    try {
      const rows = withTx(db, (tx) => [
        appendEvent(tx, { actor: 'owner', route: 'ui', type: 'project.created', subject: 'P1' }),
        appendEvent(tx, { actor: 'owner', route: 'ui', type: 'task.created', subject: 'P1-1' }),
      ]);
      assert.deepEqual(
        rows.map((row) => row.seq),
        [1, 2],
      );
      assert.equal(rows[1]?.prev_hash, rows[0]?.hash);
      assert.equal(verifyChain(db).ok, true);
    } finally {
      db.close();
    }
  });

  it('refuses to append outside a transaction', () => {
    const db = emptyDatabase();
    try {
      assert.throws(
        () => appendEvent(db, { actor: 'owner', route: 'ui', type: 'task.created', subject: 'P1-1' }),
        /transaction/i,
      );
      assert.equal(readChainHead(db), null);
    } finally {
      db.close();
    }
  });

  it('writes nothing when the data cannot be canonicalized', () => {
    const db = emptyDatabase();
    try {
      assert.throws(
        () =>
          withTx(db, (tx) =>
            appendEvent(tx, { actor: 'owner', route: 'ui', type: 'task.created', subject: 'P1-1', data: { ratio: 1.5 } }),
          ),
        /integer/i,
      );
      assert.equal(readChainHead(db), null);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get()?.['count'], 0);
    } finally {
      db.close();
    }
  });

  it('reports the first position that disagrees and keeps walking', () => {
    const db = emptyDatabase();
    try {
      seedChain(db, 4);
      const status = verdictAfterTampering(db, [], (tx) => {
        tx.prepare(`${UPDATE} subject = ? WHERE seq = ?`).run('tampered', 2);
        tx.prepare(`${UPDATE} subject = ? WHERE seq = ?`).run('tampered', 3);
      });
      assert.equal(status.ok, false);
      assert.deepEqual(
        status.problems.map((problem) => [problem.kind, problem.seq]),
        [
          ['hash', 2],
          ['hash', 3],
        ],
      );
      assert.equal(status.checked, 4);
    } finally {
      db.close();
    }
  });

  it('reports a chain that starts after the first event', () => {
    const db = emptyDatabase();
    try {
      seedChain(db, 3);
      const status = verdictAfterTampering(db, [], (tx) => {
        tx.prepare('DELETE FROM events WHERE seq = ?').run(1);
      });
      assert.equal(status.ok, false);
      assert.deepEqual(
        status.problems.map((problem) => problem.kind),
        ['gap', 'prev_hash'],
      );
      assert.equal(status.problems[0]?.expected, '1');
      assert.equal(status.problems[0]?.actual, '2');
    } finally {
      db.close();
    }
  });

  it('reports a recorded head the chain reaches but does not carry', () => {
    const db = emptyDatabase();
    try {
      const rows = seedChain(db, 3);
      const recorded: ChainHead = { seq: 3, hash: 'b'.repeat(64) };
      const status = verifyChain(db, { heads: [recorded, { seq: 9, hash: 'c'.repeat(64) }] });
      assert.equal(status.ok, false);
      assert.deepEqual(
        status.problems.map((problem) => [problem.kind, problem.seq]),
        [
          ['anchor', 3],
          ['truncated', null],
        ],
      );
      assert.equal(status.problems[0]?.actual, rows[2]?.hash);
    } finally {
      db.close();
    }
  });

  it('reports a row whose hash matches a forged prev_hash but not its predecessor', () => {
    const db = emptyDatabase();
    try {
      const rows = seedChain(db, 3);
      const forged = 'd'.repeat(64);
      const row = rows[1];
      assert.ok(row !== undefined);
      const hash = eventHash(forged, {
        seq: row.seq,
        at: row.at,
        actor: row.actor,
        route: row.route,
        type: row.type,
        subject: row.subject,
        data: row.data,
      });

      // Only the link checks catch this: no recomputed hash disagrees.
      const status = verdictAfterTampering(db, [], (tx) => {
        tx.prepare(`${UPDATE} prev_hash = ?, hash = ? WHERE seq = ?`).run(forged, hash, row.seq);
      });
      assert.deepEqual(
        status.problems.map((problem) => [problem.kind, problem.seq]),
        [
          ['prev_hash', 2],
          ['prev_hash', 3],
        ],
      );
      assert.equal(status.problems[0]?.expected, rows[0]?.hash);
      assert.equal(status.problems[1]?.expected, hash);
    } finally {
      db.close();
    }
  });

  it('reports a rewritten tail through the recorded head', () => {
    const db = emptyDatabase();
    try {
      const rows = seedChain(db, 4);
      const last = rows[3];
      const previous = rows[2];
      assert.ok(last !== undefined && previous !== undefined);
      const head = readChainHead(db);
      assert.ok(head !== null);

      const rewrite = (tx: DatabaseSync) => {
        const hash = eventHash(previous.hash, {
          seq: last.seq,
          at: last.at,
          actor: last.actor,
          route: last.route,
          type: last.type,
          subject: 'forged',
          data: last.data,
        });
        tx.prepare(`${UPDATE} subject = ?, hash = ? WHERE seq = ?`).run('forged', hash, last.seq);
      };

      // A tail rewritten with a recomputed hash still links up on its own.
      assert.equal(verdictAfterTampering(db, [], rewrite).ok, true);

      const status = verdictAfterTampering(db, [head], rewrite);
      assert.deepEqual(
        status.problems.map((problem) => [problem.kind, problem.seq]),
        [['anchor', 4]],
      );
      assert.equal(status.problems[0]?.expected, head.hash);
    } finally {
      db.close();
    }
  });

  it('reports a recorded head against an empty chain', () => {
    const db = emptyDatabase();
    try {
      const status = verifyChain(db, { heads: [{ seq: 1, hash: 'a'.repeat(64) }] });
      assert.deepEqual(status, {
        ok: false,
        checked: 0,
        head: null,
        problems: [{ kind: 'truncated', seq: null, expected: `1:${'a'.repeat(64)}`, actual: null }],
      });
    } finally {
      db.close();
    }
  });
});

/** Drops the append-only triggers, as someone with the database file could. */
function dropTriggers(db: DatabaseSync): void {
  for (const name of ['events_no_update', 'events_no_delete']) db.exec(`DROP TRIGGER ${name}`);
}

describe('tampering the check must report rather than fail on', () => {
  const rewrite = (db: DatabaseSync, seq: number, json: string) =>
    db.prepare('UPDATE events SET data_json = ? WHERE seq = ?').run(json, seq);

  for (const [label, json] of [
    ['a fraction', '{"n":1.5}'],
    ['an inexact integer', '{"n":1e300}'],
    ['very deep nesting', `{"n":${'['.repeat(100_000)}${']'.repeat(100_000)}}`],
  ] as const) {
    it(`NFR-04.1 reports ${label} in the data and keeps checking`, () => {
      const db = emptyDatabase();
      try {
        seedChain(db, 4);
        dropTriggers(db);
        rewrite(db, 2, json);
        db.prepare('UPDATE events SET subject = ? WHERE seq = ?').run('tampered', 4);

        const status = verifyChain(db);
        assert.equal(status.ok, false);
        assert.equal(status.checked, 4);
        assert.deepEqual(
          status.problems.map((problem) => [problem.kind, problem.seq]),
          [
            ['data', 2],
            ['hash', 4],
          ],
        );
      } finally {
        db.close();
      }
    });
  }

  it('NFR-04.1 reports data rewritten into a different spelling of the same value', () => {
    const db = emptyDatabase();
    try {
      withTx(db, (tx) => appendEvent(tx, { actor: 'owner', route: 'ui', type: 't.a', subject: '', data: { n: 1 } }));
      dropTriggers(db);
      for (const json of ['{"n":1.0}', '{"n":2,"n":1}', '{ "n": 1 }']) {
        rewrite(db, 1, json);
        assert.deepEqual(
          verifyChain(db).problems.map((problem) => problem.kind),
          ['data'],
          json,
        );
      }
    } finally {
      db.close();
    }
  });

  it('NFR-04.1 detects a correctly hashed event inserted anywhere before the end', () => {
    for (let after = 0; after < 5; after += 1) {
      const db = emptyDatabase();
      try {
        const rows = seedChain(db, 5);
        dropTriggers(db);
        for (let seq = 5; seq > after; seq -= 1) db.prepare('UPDATE events SET seq = ? WHERE seq = ?').run(seq + 1, seq);
        const prevHash = after === 0 ? GENESIS_PREV_HASH : (rows[after - 1]?.hash ?? '');
        const forged = {
          seq: after + 1,
          at: '2026-12-05T00:00:00.000Z',
          actor: 'owner',
          route: 'ui',
          type: 'task.completed',
          subject: 'NV-1',
          data: {},
        };
        db.prepare(
          `INSERT INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
        ).run(forged.seq, forged.at, forged.actor, forged.route, forged.type, forged.subject, prevHash, eventHash(prevHash, forged), forged.at);

        assert.equal(verifyChain(db).ok, false, `inserted after event ${after}`);
      } finally {
        db.close();
      }
    }
  });

  it('checks every recorded head, including two that disagree about one event', () => {
    const db = emptyDatabase();
    try {
      const rows = seedChain(db, 3);
      const real = { seq: 2, hash: rows[1]?.hash ?? '' };
      const other = { seq: 2, hash: 'f'.repeat(64) };
      for (const heads of [
        [other, real],
        [real, other],
      ]) {
        assert.deepEqual(
          verifyChain(db, { heads }).problems.map((problem) => [problem.kind, problem.expected]),
          [['anchor', other.hash]],
        );
      }
    } finally {
      db.close();
    }
  });
});
