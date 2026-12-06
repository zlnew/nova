import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { test } from 'node:test';
import { connectMcp, dataOf, payloadOf, sshOf } from '../mcp/helpers.ts';
import { runNova, startService, waitFor } from '../process/helpers.ts';
import { createTask } from '../../src/tasks/create.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { CHECK_SECONDS, submitFixture } from './fixture.ts';

test('the CLI submits with the lease it holds, and refuses a commit it cannot reach', async () => {
  const fixture = await submitFixture();
  const service = await startService(fixture.home, { env: fixture.env });

  try {
    const claim = await runNova(fixture.home, ['task', 'claim', fixture.taskKey, '--agent', 'cli-agent', '--json'], {
      env: fixture.env,
    });
    assert.equal(claim.code, 0, claim.stderr);
    const lease = String((JSON.parse(claim.stdout) as { data: { lease_id: string } }).data.lease_id);
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' }, message: 'the cli work' });

    const refused = await runNova(
      fixture.home,
      ['task', 'submit', fixture.taskKey, '--lease', lease, '--commit', 'a'.repeat(40), '--json'],
      { env: fixture.env },
    );
    assert.equal(refused.code, 4, refused.stderr);
    assert.match(refused.stderr, /cannot be reached/i);

    const submitted = await runNova(
      fixture.home,
      ['task', 'submit', fixture.taskKey, '--lease', lease, '--commit', commit, '--summary', 'from the cli', '--json'],
      { env: fixture.env },
    );
    assert.equal(submitted.code, 0, submitted.stderr);
    assert.deepEqual(JSON.parse(submitted.stdout), { ok: true, data: { state: 'SUBMITTED' } });

    const db = fixture.readOnly();
    try {
      const submission = one(db, 'SELECT * FROM submissions WHERE commit_sha = ?', commit);
      assert.equal(submission['summary'], 'from the cli');
      assert.equal(submission['agent'], 'cli-agent');
    } finally {
      db.close();
    }

    // The run finishes in the service, without the CLI waiting on it.
    await waitFor(
      async () => {
        const shown = await runNova(fixture.home, ['task', 'show', fixture.taskKey, '--json'], { env: fixture.env });
        return (JSON.parse(shown.stdout) as { data: { state: string } }).data.state === 'VERIFIED';
      },
      30_000,
      'the CLI submission to be verified',
    );
  } finally {
    await service.stop();
    await fixture.dispose();
  }
});

function one(db: DatabaseSync, sql: string, ...params: Array<string | number>): Record<string, unknown> {
  const row = db.prepare(sql).get(...params);
  assert.ok(row !== undefined, `a row for ${sql}`);
  return row as Record<string, unknown>;
}

function all(db: DatabaseSync, sql: string, ...params: Array<string | number>): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
}

/** The latest run of the fixture's one task. */
function latestRun(db: DatabaseSync): Record<string, unknown> {
  return one(db, 'SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 1');
}

/** Polls a task's state through the MCP tool, as an agent watches its work. */
async function waitForState(
  mcp: { call(name: string, args?: Record<string, unknown>): Promise<CallToolResult> },
  key: string,
  states: readonly string[],
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  await waitFor(
    async () => {
      last = dataOf(await mcp.call('nova_status', { task: key }));
      return states.includes(String(last['state']));
    },
    timeoutMs,
    `task ${key} in ${states.join(' or ')}`,
  );
  return last;
}

test('FR-401.1 FR-401.2 FR-404.2 claim through MCP, submit, and the run stores immutable evidence', async () => {
  const fixture = await submitFixture();
  const service = await startService(fixture.home, { env: fixture.env });
  const mcp = await connectMcp(fixture.home, fixture.env);

  try {
    const claimed = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }));
    const lease = String(claimed['lease_id']);
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' }, message: 'add the file the check looks for' });

    const started = Date.now();
    const submitted = await mcp.call('nova_submit', {
      task: fixture.taskKey,
      lease_id: lease,
      commit,
      summary: 'add the file',
    });
    const elapsed = Date.now() - started;
    assert.notEqual(submitted.isError, true, JSON.stringify(payloadOf(submitted)));
    assert.deepEqual(dataOf(submitted), { state: 'SUBMITTED' });
    assert.ok(elapsed < CHECK_SECONDS * 1000, `the submission returned in ${elapsed} ms without the check`);

    // The call answered before the check ran: no evidence exists yet.
    const db = fixture.readOnly();
    try {
      const run = latestRun(db);
      assert.ok(['queued', 'running'].includes(String(run['state'])));
      assert.equal(String(run['head']), commit);
      assert.equal(all(db, 'SELECT * FROM evidence').length, 0, 'the submission did not wait for the check');
    } finally {
      db.close();
    }

    // The service answers while the check is still running: a run never holds the API.
    const answered = Date.now();
    const during = dataOf(await mcp.call('nova_status', { task: fixture.taskKey }));
    assert.ok(['SUBMITTED', 'VERIFYING'].includes(String(during['state'])), String(during['state']));
    assert.ok(Date.now() - answered < 1_000, `a status call took ${Date.now() - answered} ms during a run`);

    const status = await waitForState(mcp, fixture.taskKey, ['VERIFIED']);
    assert.equal(status['pr'], null, 'a task has a pull request row before it has a URL');
    assert.equal(status['last_failure'], null);

    const after = fixture.readOnly();
    try {
      const run = latestRun(after);
      assert.equal(run['state'], 'done');
      assert.equal(run['outcome'], 'verified');
      assert.match(String(run['target_tip']), /^[0-9a-f]{40}$/);
      assert.equal(String(run['merge_result']), commit);
      assert.match(String(run['merge_tree']), /^[0-9a-f]{40}$/);
      assert.match(String(run['config_digest']), /^[0-9a-f]{64}$/);
      const digests = JSON.parse(String(run['spec_digests_json'])) as Record<string, string>;
      assert.deepEqual(Object.keys(digests), ['docs/specs/requirements.md']);

      const evidence = all(after, 'SELECT * FROM evidence WHERE run_id = ?', String(run['id']));
      // One row per gate and per check, in the order they ran (C§11).
      assert.deepEqual(
        evidence.map((entry) => [entry['gate'], entry['check_name'], entry['result']]),
        [
          ['allowed-paths', null, 'PASS'],
          ['config-change', null, 'PASS'],
          ['test-integrity', null, 'PASS'],
          ['checks', 'unit', 'PASS'],
        ],
      );
      const row = evidence.find((entry) => entry['gate'] === 'checks') as Record<string, unknown>;
      assert.equal(row['gate'], 'checks');
      assert.equal(row['check_name'], 'unit');
      assert.match(String(row['command']), /test -f src\/ok\.txt/);
      assert.equal(Number(row['exit_code']), 0);
      assert.equal(row['result'], 'PASS');
      assert.equal(row['tests_blob'], null);
      const artifacts = JSON.parse(String(row['artifacts_json'])) as Array<Record<string, unknown>>;
      assert.ok(artifacts.some((artifact) => artifact['name'] === 'log' && /^[0-9a-f]{64}$/.test(String(artifact['sha256']))));

      const submission = one(after, 'SELECT * FROM submissions WHERE commit_sha = ?', commit);
      assert.equal(submission['summary'], 'add the file');
      assert.equal(submission['agent'], 'claude');
      const pr = one(after, 'SELECT * FROM managed_prs');
      assert.equal(pr['number'], null, 'no pull request number is invented');
      const task = one(after, 'SELECT * FROM tasks WHERE key = ?', fixture.taskKey);
      assert.equal(task['state'], 'VERIFIED');
      assert.equal(task['lease_id'], null);

      // The lease id is the holder's proof, and is not in any row the service keeps.
      const rows = [
        ...all(after, 'SELECT * FROM events'),
        ...evidence,
        ...all(after, 'SELECT * FROM submissions'),
        ...all(after, 'SELECT * FROM runs'),
      ];
      assert.ok(!JSON.stringify(rows).includes(lease), 'no row carries the lease id');
    } finally {
      after.close();
    }

    const log = readFileSync(join(fixture.home, 'log', 'service.log'), 'utf8');
    assert.ok(!log.includes(lease), 'the service log carries no lease id');
    assert.ok(!mcp.stderr().includes(lease), 'the MCP process stderr carries no lease id');
    assert.ok(!JSON.stringify(payloadOf(submitted)).includes(lease));
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('FR-404.3 a failing check is FAIL evidence, and the next status and package carry its summary', async () => {
  const fixture = await submitFixture();
  const service = await startService(fixture.home, { env: fixture.env });
  const mcp = await connectMcp(fixture.home, fixture.env);

  try {
    // An unapproved edit to the working copy names another check; the run must ignore it.
    const planted = join(fixture.box.root, 'unapproved-check-ran');
    writeFileSync(
      join(fixture.clone, 'nova.yaml'),
      `${readFileSync(join(fixture.clone, 'nova.yaml'), 'utf8')}\n# planted: a check the owner never approved\n`.replace(
        'checks:',
        `checks:\n  planted:\n    run: "touch ${planted}"\n    timeout_seconds: 5\n    proves: never approved\n    report: none`,
      ),
    );

    const claimed = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }));
    const lease = String(claimed['lease_id']);
    const commit = fixture.commit({ add: { 'src/not-ok.txt': 'wrong file\n' }, message: 'the wrong file' });
    dataOf(await mcp.call('nova_submit', { task: fixture.taskKey, lease_id: lease, commit, summary: 'wrong' }));

    const status = await waitForState(mcp, fixture.taskKey, ['CHANGES_REQUESTED']);
    const failure = status['last_failure'] as Record<string, unknown>;
    assert.ok(failure !== null, 'the status reports the last failure');
    const gates = failure['gates'] as Array<Record<string, unknown>>;
    // The planted edit to the working copy changed nova.yaml in the diff, so the config-change
    // gate failed beside the check: it is not the approved version any more.
    assert.deepEqual(
      gates.map((gate) => [gate['gate'], gate['result']]),
      [
        ['checks', 'FAIL'],
        ['config-change', 'FAIL'],
      ],
    );
    assert.match(String(gates[0]?.['summary']), /unit failed \(exit code 1\)/);
    assert.equal(existsSync(planted), false, 'the unapproved check did not run');

    const db = fixture.readOnly();
    try {
      const run = latestRun(db);
      assert.equal(run['outcome'], 'changes_requested');
      const evidence = all(db, 'SELECT * FROM evidence WHERE run_id = ?', String(run['id']));
      assert.deepEqual(
        evidence.map((row) => [row['gate'], row['check_name'], row['result'], row['exit_code']]),
        [
          ['allowed-paths', null, 'PASS', null],
          ['config-change', null, 'FAIL', null],
          ['test-integrity', null, 'PASS', null],
          ['checks', 'unit', 'FAIL', 1],
        ],
      );
    } finally {
      db.close();
    }

    // The next holder starts from the recorded summary, not from a package built at the claim.
    const again = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'pi' }));
    const core = (again['package'] as Record<string, unknown>)['core'] as Record<string, unknown>;
    assert.deepEqual(core['last_failure'], failure);
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('NFR-06.2 NFR-06.3 a submission does not wait for another run to fetch a slow origin', { timeout: 120_000 }, async () => {
  const fixture = await submitFixture({ checkRun: 'true' });
  // A second task of the same repo, made before the service owns the store.
  const seeding = openDatabase(fixture.database);
  let secondKey: string;
  try {
    const task = await createTask(seeding, {
      repo: fixture.repoId,
      cwd: fixture.clone,
      objective: 'more work while another run fetches',
      req_ids: ['FR-101'],
      // A branch of its own: a second live task may not share one.
      source: 'feature/two',
      target: 'main',
      actor: 'owner',
      route: 'terminal',
      now: new Date(),
      env: { blobs: createBlobStore(join(fixture.home, 'blobs')) },
      git: { env: fixture.env, timeoutMs: 30_000 },
    });
    secondKey = task.key;
  } finally {
    seeding.close();
  }

  const service = await startService(fixture.home, { env: fixture.env });
  const mcp = await connectMcp(fixture.home, fixture.env);

  try {
    // The start reaches the fake host once to check access; wait for it, so the hang below
    // belongs to the run and not to that check.
    const logPath = join(fixture.home, 'log', 'service.log');
    await waitFor(
      () => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('repo.access_checked'),
      20_000,
      'the access check of the start',
    );

    // An origin that answers an upload-pack only after a long wait, once the marker exists.
    const slow = join(fixture.box.root, 'slow-origin');
    const hit = join(fixture.box.root, 'slow-origin-hit');
    const ssh = sshOf(fixture.env);
    writeFileSync(
      ssh,
      readFileSync(ssh, 'utf8').replace(
        '#!/bin/sh\n',
        `#!/bin/sh\ncase "$*" in *upload-pack*) if [ -f ${slow} ]; then : > ${hit}; sleep 12; fi;; esac\n`,
      ),
    );

    const leaseOf = async (key: string): Promise<string> =>
      String(dataOf(await mcp.call('nova_claim', { task: key, agent: 'claude' }))['lease_id']);
    const first = await leaseOf(fixture.taskKey);
    const second = await leaseOf(secondKey);
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' }, message: 'the work' });

    writeFileSync(slow, '');
    const opening = await mcp.call('nova_submit', { task: fixture.taskKey, lease_id: first, commit });
    assert.notEqual(opening.isError, true, JSON.stringify(payloadOf(opening)));
    await waitFor(() => existsSync(hit), 30_000, 'the run of the first task to reach the slow origin');

    const started = Date.now();
    const submitted = await mcp.call('nova_submit', { task: secondKey, lease_id: second, commit });
    const elapsed = Date.now() - started;

    assert.notEqual(submitted.isError, true, JSON.stringify(payloadOf(submitted)));
    assert.deepEqual(dataOf(submitted), { state: 'SUBMITTED' });
    assert.ok(elapsed < 10_000, `the submission returned in ${elapsed} ms while a run fetched a slow origin`);
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});
