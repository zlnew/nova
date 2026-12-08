import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AuditReport } from '../../src/audit/audit.ts';
import { appendEvent } from '../../src/core/events.ts';
import { openDatabase, withTx } from '../../src/store/db.ts';
import { main } from '../../src/cli/run.ts';
import { runNova, sandbox, startService } from '../process/helpers.ts';

/** A state directory holding a chain, which the service that starts on it does not touch. */
function seed(home: string, mutate: (tx: ReturnType<typeof openDatabase>) => void): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = openDatabase(join(home, 'nova.db'));
  try {
    withTx(db, (tx) => {
      for (let index = 0; index < 3; index += 1) {
        appendEvent(tx, {
          actor: 'owner',
          route: 'terminal',
          type: 'task.updated',
          subject: `APP-${String(index + 1)}`,
          data: {},
          at: new Date(Date.UTC(2026, 11, 5, 0, index)).toISOString(),
        });
      }
    });
    withTx(db, (tx) => {
      const triggers = tx
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events'")
        .all() as Array<Record<string, unknown>>;
      for (const trigger of triggers) tx.exec(`DROP TRIGGER ${String(trigger['name'])}`);
      mutate(tx);
      for (const trigger of triggers) tx.exec(String(trigger['sql']));
    });
  } finally {
    db.close();
  }
}

interface Envelope {
  ok: boolean;
  data: AuditReport;
}

test('FR-411.2 nova audit exits 0 on a clean chain and 4 when the chain disagrees with itself', async () => {
  const box = sandbox();
  seed(box.home, () => {});

  const clean = await startService(box.home);
  try {
    const run = await runNova(box.home, ['audit', '--json']);
    assert.equal(run.code, 0, run.stderr);
    const envelope = JSON.parse(run.stdout) as Envelope;
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.ok, true);
    assert.equal(envelope.data.chain.checked, 3);
    assert.equal(envelope.data.chain.head?.seq, 3);
    assert.deepEqual(envelope.data.findings, []);

    const human = await runNova(box.home, ['audit']);
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /nothing to report/);
  } finally {
    await clean.stop();
  }

  // The same directory with one event edited underneath: the audit reports it and says so in its
  // exit code, and the report is still the answer on stdout.
  seed(box.home, (tx) => {
    tx.prepare('UPDATE events SET subject = ? WHERE seq = ?').run('somebody else', 2);
  });
  const broken = await startService(box.home);
  try {
    const run = await runNova(box.home, ['audit', '--json']);
    assert.equal(run.code, 4, run.stderr);
    const envelope = JSON.parse(run.stdout) as Envelope;
    assert.equal(envelope.data.ok, false);
    assert.ok(envelope.data.findings.some((finding) => finding.kind === 'chain'));
    assert.match(run.stderr, /nova audit reported \d+ findings \(chain\)/);
  } finally {
    await broken.stop();
    box.dispose();
  }
});

test('FR-411.2 nova audit without a running service exits 5, as every read does', async () => {
  const captured = { out: '', err: '' };
  const code = await main(
    ['audit'],
    {
      stdout: (text) => {
        captured.out += text;
      },
      stderr: (text) => {
        captured.err += text;
      },
    },
    { ...process.env, NOVA_HOME: '/nonexistent/nova-audit-home' },
  );
  assert.equal(code, 5);
  assert.match(captured.err, /not running/);
  assert.equal(captured.out, '');
});

test('FR-411.3 nova restore record is an owner decision and refuses to run under --json', async () => {
  const captured = { out: '', err: '' };
  const code = await main(
    ['restore', 'record', '--json'],
    {
      stdout: (text) => {
        captured.out += text;
      },
      stderr: (text) => {
        captured.err += text;
      },
    },
    process.env,
  );
  assert.equal(code, 6);
  assert.match(captured.err, /owner decision/);
  assert.equal(captured.out, '');
});
