import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { prepareDecision } from '../../src/decisions/challenge.ts';
import { restoreRecordKind } from '../../src/audit/restore.ts';
import { RESTORE_RECORD_KIND } from '../../src/audit/names.ts';
import { assertInteractiveTerminal } from '../../src/cli/terminal-decision.ts';
import { readChainHead } from '../../src/core/events.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { AT, auditBox, forgedLine, subjects } from './helpers.ts';

const SHA = 'a'.repeat(40);

/** A request as one client sends it. */
function request(op: string, client: 'cli' | 'mcp', body: unknown): ServiceRequest {
  return { op, client, version: '9.9.9', body };
}

/** A refusal as the decision operations raise it: exit 6, with the reason in the message. */
function refused(error: unknown, pattern: RegExp): void {
  const failure = error as { exitCode?: number; message?: string };
  assert.equal(failure.exitCode, 6, `expected exit 6, got ${failure.exitCode}: ${failure.message}`);
  assert.match(String(failure.message), pattern);
}

test('FR-411.3 an anchor beyond the restore point that GitHub dated before the decision is lost in restore', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    assert.equal(head.seq, 6);

    // The status was posted after the backup: GitHub holds it, and the restored copy does not.
    box.managedPull(SHA);
    box.post({ sha: SHA, at: head, record: false });
    box.restoreCopy(4);
    box.restore({ seq: 4, at: new Date(AT + 10 * 60_000) });

    const report = await box.audit();
    assert.equal(report.restore?.seq, 4);
    assert.equal(report.findings.length, 1, JSON.stringify(report.findings));
    assert.equal(report.findings[0]?.kind, 'lost-in-restore');
    assert.equal(report.findings[0]?.subject, `#6:${head.hash.slice(0, 12)}`);
    // Explained, not a failure: the owner recorded the point and the audit says where it is.
    assert.equal(report.ok, true);
  } finally {
    await box.close();
  }
});

test('FR-411.3 the same anchor dated after the decision is a mismatch, not a restore', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);

    box.managedPull(SHA);
    box.restoreCopy(4);
    box.restore({ seq: 4, at: new Date(AT + 10 * 60_000) });
    // Posted after the decision that recorded the restore: nothing explains it.
    box.advance(60 * 60_000);
    box.post({ sha: SHA, at: head, record: false });

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.deepEqual(subjects(report, 'mismatch'), [`#6:${head.hash.slice(0, 12)}`]);
    assert.deepEqual(subjects(report, 'lost-in-restore'), []);
  } finally {
    await box.close();
  }
});

test('FR-411.3 an anchor at or before the restore point stays a mismatch, however old it is', async () => {
  const box = await auditBox();
  try {
    box.managedPull(SHA);
    // Names event 2, which the restored copy holds, with a hash it does not have.
    box.post({ sha: SHA, description: forgedLine(2, 'c'.repeat(12)), record: false });
    box.restore({ seq: 4, at: new Date(AT + 10 * 60_000) });

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.deepEqual(subjects(report, 'lost-in-restore'), []);
    assert.deepEqual(subjects(report, 'mismatch'), [`#2:${'c'.repeat(12)}`]);
  } finally {
    await box.close();
  }
});

test('FR-411.3 without a recorded restore the same anchor is a mismatch', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    box.managedPull(SHA);
    box.post({ sha: SHA, at: head, record: false });
    // The copy an older backup holds: the events the anchor names are not in it, and no restore
    // record explains that.
    box.restoreCopy(4);

    const report = await box.audit();
    assert.equal(report.restore, null);
    assert.equal(report.ok, false);
    assert.deepEqual(subjects(report, 'lost-in-restore'), []);
    assert.equal(subjects(report, 'mismatch').length, 1);
  } finally {
    await box.close();
  }
});

test('FR-411.3 the restore record stores the last event of the restored chain, and defaults to the last event before the service started', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    // The service started after the fifth event, so the copy the backup holds ends there.
    const before = new Date(AT + 4 * 60_000 + 30_000).toISOString();
    const recorded = box.restore({ before });
    const expected = box.db.prepare('SELECT hash FROM events WHERE seq = 5').get() as Record<string, unknown>;
    assert.deepEqual(recorded, { seq: 5, hash: String(expected['hash']) });

    const row = box.db.prepare('SELECT last_seq, last_hash, decision_id FROM restores').get() as Record<string, unknown>;
    assert.equal(Number(row['last_seq']), 5);
    // The decision is in the chain like every other one, naming the point it recorded.
    const recordedEvent = box.db
      .prepare("SELECT subject, data_json FROM events WHERE type = 'restore.recorded' ORDER BY seq DESC LIMIT 1")
      .get() as Record<string, unknown>;
    assert.equal(String(recordedEvent['subject']), 'state directory');
    assert.match(String(recordedEvent['data_json']), /"seq":5/);
    assert.equal(String(row['last_hash']), String(expected['hash']));
    assert.ok(String(row['decision_id']) !== '');

    // An explicit position is what the flag names, and a position the chain does not hold is refused.
    const explicit = box.restore({ seq: 2, at: new Date(AT + 30 * 60_000) });
    assert.equal(explicit.seq, 2);
    assert.throws(
      () => box.restore({ seq: 99, at: new Date(AT + 40 * 60_000) }),
      (error: { exitCode?: number }) => error.exitCode === 4,
    );
  } finally {
    await box.close();
  }
});

test('FR-411.3 an agent cannot record a restore', async () => {
  const box = await auditBox();
  try {
    const kinds = createDecisionKinds([restoreRecordKind]);
    const context = { db: box.db, log: memoryLogger(), info: serviceInfo() };
    const handlers: Record<string, ServiceHandler> = decisionHandlers(kinds);

    assert.throws(
      () =>
        (handlers['decision.prepare'] as ServiceHandler)(
          request('decision.prepare', 'mcp', { kind: RESTORE_RECORD_KIND, subject: 'state directory', input: { seq: 2 } }),
          context,
        ),
      (error: unknown) => {
        refused(error, /cannot be prepared/);
        return true;
      },
    );

    // The attempt is in the chain, so a restore nobody should have made is visible afterwards.
    const attempted = box.db.prepare("SELECT type, actor FROM events WHERE type = 'decision.refused'").all() as Array<
      Record<string, unknown>
    >;
    assert.equal(attempted.length, 1);
    assert.equal(String(attempted[0]?.['actor']), 'agent:mcp');
    assert.equal(box.db.prepare('SELECT COUNT(*) AS total FROM restores').get()?.['total'], 0);
  } finally {
    await box.close();
  }
});

test('FR-411.3 a script cannot record a restore: the commit needs a terminal, and the web route is refused', async () => {
  const box = await auditBox();
  try {
    // A script's stdin is a pipe, not a terminal.
    assert.throws(
      () => assertInteractiveTerminal(false, true),
      (error: unknown) => {
        refused(error, /interactive terminal/);
        return true;
      },
    );

    const kinds = createDecisionKinds([restoreRecordKind]);
    const context = { db: box.db, log: memoryLogger(), info: serviceInfo() };
    const handlers: Record<string, ServiceHandler> = decisionHandlers(kinds);

    const prepared = prepareDecision(kinds, box.db, {
      kind: RESTORE_RECORD_KIND,
      subject: 'state directory',
      input: { seq: 2 },
    });
    assert.throws(
      () =>
        (handlers['decision.commit'] as ServiceHandler)(
          request('decision.commit', 'cli', { challenge_id: prepared.challenge_id, route: 'ui', typed: prepared.digest }),
          context,
        ),
      (error: unknown) => {
        refused(error, /not committed through the API/);
        return true;
      },
    );
    assert.equal(box.db.prepare('SELECT COUNT(*) AS total FROM restores').get()?.['total'], 0);

    // The owner's own route, with the digest typed back, is the one that records it.
    (handlers['decision.commit'] as ServiceHandler)(
      request('decision.commit', 'cli', { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest }),
      context,
    );
    assert.equal(box.db.prepare('SELECT COUNT(*) AS total FROM restores').get()?.['total'], 1);
  } finally {
    await box.close();
  }
});
