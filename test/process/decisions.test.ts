import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { rawRequest } from '../service/helpers.ts';
import { sandbox, startService } from './helpers.ts';

const CLI_HEADERS: Record<string, string> = {
  'x-nova-client': 'cli',
  'x-nova-version': '9.9.9',
  'content-type': 'application/json',
};

const MCP_HEADERS: Record<string, string> = { ...CLI_HEADERS, 'x-nova-client': 'mcp' };

interface Envelope {
  readonly ok?: boolean;
  readonly error?: { code?: string; message?: string };
}

function socketOf(home: string): string {
  return join(home, 'nova.sock');
}

async function post(home: string, op: string, body: unknown, headers: Record<string, string> = CLI_HEADERS): Promise<Envelope> {
  const answer = await rawRequest(socketOf(home), `/v1/${op}`, { headers, body: JSON.stringify(body) });
  assert.equal(answer.status, 200, answer.raw);
  return answer.json as Envelope;
}

test('a decision kind that only tests register is not served by a normal start', async () => {
  const box = sandbox();
  const service = await startService(box.home);
  try {
    const answer = await post(box.home, 'decision.prepare', { kind: 'test.probe', subject: 'probe-subject' });
    assert.equal(answer.ok, false);
    assert.equal(answer.error?.code, 'REFUSED');
    assert.match(String(answer.error?.message), /test\.probe/);
  } finally {
    await service.stop();
    box.dispose();
  }
});

test('an owner decision asked for by an agent is refused and the attempt is on the chain', async () => {
  const box = sandbox();
  const service = await startService(box.home);
  try {
    const prepared = await post(box.home, 'decision.prepare', { kind: 'spec.approve', subject: 'docs/requirements.md' }, MCP_HEADERS);
    assert.equal(prepared.ok, false);
    assert.equal(prepared.error?.code, 'DECISION_REFUSED');
    assert.match(String(prepared.error?.message), /mcp/);

    const committed = await post(
      box.home,
      'decision.commit',
      { challenge_id: 'NOSUCHCHALLENGE', route: 'terminal', typed: 'deadbeef' },
      MCP_HEADERS,
    );
    assert.equal(committed.ok, false);
    assert.equal(committed.error?.code, 'DECISION_REFUSED');
  } finally {
    await service.stop();
  }

  try {
    const db = new DatabaseSync(join(box.home, 'nova.db'), { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT actor, route, subject, data_json FROM events WHERE type = 'decision.refused' ORDER BY seq")
        .all();
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row['actor'], 'agent:mcp');
        assert.equal(row['route'], 'mcp');
        assert.match(String(row['data_json']), /"client":"mcp"/);
      }
      assert.equal(rows[0]?.['subject'], 'docs/requirements.md');
      assert.match(String(rows[0]?.['data_json']), /"op":"decision\.prepare"/);
      assert.match(String(rows[1]?.['data_json']), /"op":"decision\.commit"/);
    } finally {
      db.close();
    }
  } finally {
    box.dispose();
  }
});
