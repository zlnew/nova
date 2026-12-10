import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { openDatabase } from '../../src/store/db.ts';
import { connectMcp, dataOf, payloadOf } from '../mcp/helpers.ts';
import { startService, waitFor } from '../process/helpers.ts';
import { accepted, git, moveTarget, prepared, rig, type Rig } from './helpers.ts';
import { addSecondRepo } from './two-repos.ts';

function refused(result: CallToolResult, pattern: RegExp): void {
  assert.equal(result.isError, true, JSON.stringify(payloadOf(result)));
  assert.match(JSON.stringify(payloadOf(result)), pattern);
}

function count(r: Rig, table: 'submissions' | 'runs' | 'evidence'): number {
  return Number(r.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0]?.['n']);
}

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

/** SIGKILL of the service does not reach a check's process group, so the test ends it itself. */
function endGroups(file: string): void {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line === '') continue;
    try {
      process.kill(-Number(line), 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

test('killing the service after claim, with a run queued and with a run going loses no verification', async () => {
  let root = '';
  const r = await rig(
    (folder) => {
      root = folder;
      return { unit: { run: `echo $$ >> ${folder}/groups; while [ ! -f ${folder}/go ]; do sleep 0.1; done` } };
    },
    { extra: 1, parallel: 1 },
  );
  const [first, second] = r.keys as [string, string];
  try {
    const firstLease = await r.claim(first);
    const secondLease = await r.claim(second);
    const commit = r.fixture.commit({ add: { 'src/ok.txt': 'ok\n' } });
    await r.restart('SIGKILL');

    accepted(await r.submit(firstLease, commit, first));
    await waitFor(() => existsSync(join(root, 'groups')), 20_000, 'the first check');
    accepted(await r.submit(secondLease, commit, second));
    assert.equal(count(r, 'evidence'), 0);
    await r.restart('SIGKILL');
    writeFileSync(join(root, 'go'), '');

    assert.equal((await r.settled(first))['state'], 'VERIFIED');
    assert.equal((await r.settled(second))['state'], 'VERIFIED');
    assert.equal(count(r, 'submissions'), 2);
    assert.equal(
      Number(r.rows('SELECT COUNT(DISTINCT run_id) AS n FROM evidence')[0]?.['n']),
      2,
      'one evidence set per task, however many gates and checks it holds',
    );
    assert.equal(r.rows("SELECT * FROM runs WHERE state = 'done'").length, 2);
    assert.equal(r.rows("SELECT * FROM runs WHERE state IN ('queued', 'running')").length, 0);
    assert.deepEqual(readdirSync(join(r.fixture.home, 'runs')), []);

    const before = r.rows('SELECT * FROM evidence ORDER BY id');
    await r.restart('SIGTERM');
    assert.deepEqual(r.rows('SELECT * FROM evidence ORDER BY id'), before);
  } finally {
    writeFileSync(join(root, 'go'), '');
    endGroups(join(root, 'groups'));
    await r.close();
  }
});

test('a lease that ran out while the service was down is returned at start, with its notes', async () => {
  const { fixture } = await prepared({ unit: { run: 'true' } });
  let service = await startService(fixture.home, { env: fixture.env });
  const mcp = await connectMcp(fixture.home, fixture.env);
  try {
    const lease = String(dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }))['lease_id']);
    accepted(await mcp.call('nova_note', { task: fixture.taskKey, lease_id: lease, text: 'half way there' }));
    await service.stop('SIGKILL');
    const db = openDatabase(fixture.database);
    db.prepare("UPDATE tasks SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE key = ?").run(fixture.taskKey);
    db.close();
    service = await startService(fixture.home, { env: fixture.env });

    await waitFor(
      async () => dataOf(await mcp.call('nova_status', { task: fixture.taskKey }))['state'] === 'READY',
      20_000,
      'the expired lease to be returned',
    );
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' } });
    refused(await mcp.call('nova_submit', { task: fixture.taskKey, lease_id: lease, commit }), /REFUSED/);
    const again = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'pi' }));
    assert.match(JSON.stringify(again['package']), /half way there/);
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('a submission needs the live lease of its own task, once, and nothing is written when refused', async () => {
  let root = '';
  const r = await rig(
    (folder) => {
      root = folder;
      return { unit: { run: `while [ ! -f ${folder}/go ]; do sleep 0.1; done` } };
    },
    { extra: 2 },
  );
  const [held, released, expired] = r.keys as [string, string, string];
  try {
    const commit = r.fixture.commit({ add: { 'src/ok.txt': 'ok\n' } });
    const lease = await r.claim(held);
    refused(await r.mcp.call('nova_claim', { task: held, agent: 'pi' }), /IN_PROGRESS/);
    refused(await r.submit('0'.repeat(32), commit, held), /not the lease held/);

    const gone = await r.claim(released);
    refused(await r.submit(gone, commit, held), /not the lease held/);
    accepted(await r.mcp.call('nova_release', { task: released, lease_id: gone }));
    refused(await r.submit(gone, commit, released), /no agent holds a lease/);

    const old = await r.claim(expired);
    const db = openDatabase(r.fixture.database);
    db.prepare("UPDATE tasks SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE key = ?").run(expired);
    db.close();
    refused(await r.submit(old, commit, expired), /ran out|no agent holds a lease/);
    assert.equal(count(r, 'submissions'), 0);
    assert.equal(count(r, 'runs'), 0);

    const both = await Promise.all([r.submit(lease, commit, held), r.submit(lease, commit, held)]);
    assert.equal(both.filter((result) => result.isError !== true).length, 1, 'one of two submissions wins');
    const newer = r.fixture.commit({ add: { 'src/newer.txt': 'newer\n' } });
    refused(await r.submit(lease, newer, held), /no agent holds a lease/);
    refused(await r.mcp.call('nova_claim', { task: held, agent: 'pi' }), /SUBMITTED|VERIFYING/);
    assert.equal(count(r, 'submissions'), 1);
    assert.equal(count(r, 'runs'), 1);

    writeFileSync(join(root, 'go'), '');
    assert.equal((await r.settled(held))['state'], 'VERIFIED');
    assert.equal(r.rows('SELECT head FROM runs')[0]?.['head'], commit);
  } finally {
    writeFileSync(join(root, 'go'), '');
    await r.close();
  }
});

test('each check is recorded as it ran: pass, fail, timeout and a signal', async () => {
  const r = await rig({
    good: { run: 'echo fine' },
    bad: { run: 'exit 7' },
    slow: { run: 'sleep 30', timeout_seconds: 1 },
    killed: { run: 'kill -KILL $$' },
    loud: { run: 'head -c 5000000 /dev/zero | tr "\\0" a' },
    stray: { run: 'sleep 30 & echo $! > ../out/stray; cat ../out/stray' },
  });
  try {
    const lease = await r.claim();
    accepted(await r.submit(lease, r.fixture.commit({ add: { 'src/ok.txt': 'ok\n' } })));
    assert.equal((await r.settled())['state'], 'CHANGES_REQUESTED');
    const rows = r.rows('SELECT check_name, result, exit_code, artifacts_json FROM evidence ORDER BY rowid');
    assert.deepEqual(
      rows.map((row) => [row['check_name'], row['result'], row['exit_code']]),
      [
        [null, 'PASS', null],
        [null, 'PASS', null],
        [null, 'PASS', null],
        ['good', 'PASS', 0],
        ['bad', 'FAIL', 7],
        ['slow', 'INCONCLUSIVE', null],
        ['killed', 'INCONCLUSIVE', null],
        ['loud', 'PASS', 0],
        ['stray', 'PASS', 0],
      ],
    );
    const logOf = (name: string): Buffer => {
      const row = rows.find((entry) => entry['check_name'] === name);
      const [log] = JSON.parse(String(row?.['artifacts_json'])) as Array<{ sha256: string }>;
      assert.ok(log !== undefined);
      return readFileSync(join(r.fixture.home, 'blobs', 'sha256', log.sha256.slice(0, 2), log.sha256));
    };
    assert.equal(logOf('loud').length, 1024 * 1024, 'the stored output is bounded');
    const stray = Number(logOf('stray').toString('utf8').trim());
    assert.ok(stray > 1);
    await waitFor(
      () => {
        try {
          return readFileSync(`/proc/${String(stray)}/stat`, 'utf8').split(') ')[1]?.startsWith('Z') === true;
        } catch {
          return true;
        }
      },
      5_000,
      'the process the check left behind to end',
    );
  } finally {
    await r.close();
  }
});

test('FR-402.1 FR-402.2 a target that moved after the claim is merged, and a conflict names its paths', async () => {
  const r = await rig({ unit: { run: 'test -f later.txt && test -f src/ok.txt' } }, { extra: 1 });
  const [clean, conflicting] = r.keys as [string, string];
  try {
    const cleanLease = await r.claim(clean);
    const conflictLease = await r.claim(conflicting);
    const tip = moveTarget(r.fixture, { 'later.txt': 'later\n', 'with space.txt': 'theirs\n' });

    const commit = r.fixture.commit({ add: { 'src/ok.txt': 'ok\n' } });
    accepted(await r.submit(cleanLease, commit, clean));
    assert.equal((await r.settled(clean))['state'], 'VERIFIED');
    const run = r.rows('SELECT * FROM runs')[0];
    assert.equal(run?.['head'], commit);
    assert.equal(run?.['target_tip'], tip);
    assert.notEqual(run?.['merge_result'], commit);

    const clashing = r.fixture.commit({ add: { 'with space.txt': 'ours\n' } });
    accepted(await r.submit(conflictLease, clashing, conflicting));
    assert.equal((await r.settled(conflicting))['state'], 'CHANGES_REQUESTED');
    const merge = r.rows("SELECT * FROM evidence WHERE gate = 'merge'");
    assert.equal(merge.length, 1);
    assert.equal(merge[0]?.['result'], 'FAIL');
    assert.deepEqual(
      (JSON.parse(String(merge[0]?.['findings_json'])) as Array<{ file: string }>).map((finding) => finding.file),
      ['with space.txt'],
    );
  } finally {
    await r.close();
  }
});

test('NFR-04.2 NFR-02.2 NFR-02.3 stored evidence refuses change, and holds no token or declared value', async () => {
  const token = 'ghp_plantedQAtoken999';
  const declared = 'declared-value-qa-123';
  const r = await rig(
    {
      unit: {
        run: 'env; printf %s declared-value-; echo qa-123 >&2; echo "$QA_DECLARED" > "$NOVA_REPORT"',
        env: ['QA_DECLARED'],
      },
    },
    { env: { GH_TOKEN: token, GITHUB_TOKEN: token, QA_DECLARED: declared, QA_UNDECLARED: 'undeclared-qa' } },
  );
  try {
    const lease = await r.claim();
    accepted(await r.submit(lease, r.fixture.commit({ add: { 'src/ok.txt': 'ok\n' } })));
    assert.equal((await r.settled())['state'], 'VERIFIED');

    const artifacts = JSON.parse(String(r.rows("SELECT artifacts_json FROM evidence WHERE gate = 'checks'")[0]?.['artifacts_json'])) as Array<{
      name: string;
      sha256: string;
    }>;
    const texts = artifacts.map((a) => readFileSync(join(r.fixture.home, 'blobs', 'sha256', a.sha256.slice(0, 2), a.sha256), 'utf8'));
    assert.deepEqual(artifacts.map((a) => a.name), ['log', 'report']);
    assert.match(texts[0] ?? '', /^QA_DECLARED=\*\*\*$/m);
    // `PWD`, `SHLVL`, `OLDPWD` and `_` are set by the shell that runs the check, not handed to it.
    const allowed = /^(PATH|HOME|LANG|TMPDIR|NOVA_\w+|QA_DECLARED|PWD|SHLVL|OLDPWD|_)$/;
    const names = (texts[0] ?? '').split('\n').flatMap((line) => /^([A-Za-z_]\w*)=/.exec(line)?.[1] ?? []);
    assert.ok(names.includes('PATH'));
    assert.deepEqual(
      names.filter((name) => !allowed.test(name)),
      [],
    );
    for (const file of filesUnder(r.fixture.home)) {
      const bytes = readFileSync(file);
      for (const value of [token, 'ghp_plantedAPPFAKE1', declared]) assert.equal(bytes.includes(value), false, `${file} holds ${value}`);
    }

    const db = openDatabase(r.fixture.database);
    try {
      const before = db.prepare('SELECT * FROM evidence').all();
      for (const sql of [
        "UPDATE evidence SET result = 'FAIL'",
        'DELETE FROM evidence',
        'REPLACE INTO evidence SELECT * FROM evidence',
        "UPDATE runs SET head = 'x'",
        'DELETE FROM runs',
        'REPLACE INTO runs SELECT * FROM runs',
        "UPDATE events SET type = 'x'",
        'DELETE FROM events',
        'REPLACE INTO events SELECT * FROM events',
      ]) {
        assert.throws(() => db.exec(sql), /append-only|frozen|not deleted/, sql);
      }
      assert.deepEqual(db.prepare('SELECT * FROM evidence').all(), before);
    } finally {
      db.close();
    }
  } finally {
    await r.close();
  }
});

test('FR-703.2 the MCP server offers no owner operation', async () => {
  const r = await rig({ unit: { run: 'true' } });
  try {
    const names = (await r.mcp.client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(
      names,
      ['claim', 'context', 'note', 'propose', 'ready', 'release', 'status', 'submit'].map((name) => `nova_${name}`),
    );
  } finally {
    await r.close();
  }
});

test('two repos are verified side by side, each from its own commit and checks', async () => {
  let root = '';
  // Each check passes only once it has seen the other one running.
  const meet = (own: string, other: string): string =>
    `touch ${root}/${own}; for i in $(seq 350); do [ -f ${root}/${other} ] && exit 0; sleep 0.1; done; exit 1`;
  const { fixture } = await prepared((folder) => {
    root = folder;
    return { unit: { run: meet('app', 'lib') } };
  });
  const lib = await addSecondRepo(fixture, meet('lib', 'app')).catch(async (error: unknown) => {
    await fixture.dispose();
    throw error;
  });
  const service = await startService(fixture.home, { env: fixture.env, args: ['--ui-port', '0', '--parallel', '2', '--no-notify'] });
  const mcp = await connectMcp(fixture.home, fixture.env);
  try {
    const claim = async (task: string): Promise<string> =>
      String(dataOf(await mcp.call('nova_claim', { task, agent: 'claude' }))['lease_id']);
    const appLease = await claim(fixture.taskKey);
    const libLease = await claim(lib.taskKey);
    const appCommit = fixture.commit({ add: { 'src/app.txt': 'app\n' } });
    writeFileSync(join(lib.clone, 'work.txt'), 'lib\n');
    git(fixture.env, '-C', lib.clone, 'add', 'work.txt');
    git(fixture.env, '-C', lib.clone, 'commit', '--quiet', '--message', 'lib work');
    const libCommit = git(fixture.env, '-C', lib.clone, 'rev-parse', 'HEAD');

    refused(await mcp.call('nova_submit', { task: lib.taskKey, lease_id: libLease, commit: appCommit }), /cannot be reached/);
    accepted(await mcp.call('nova_submit', { task: fixture.taskKey, lease_id: appLease, commit: appCommit }));
    accepted(await mcp.call('nova_submit', { task: lib.taskKey, lease_id: libLease, commit: libCommit }));
    for (const task of [fixture.taskKey, lib.taskKey]) {
      await waitFor(
        async () => dataOf(await mcp.call('nova_status', { task }))['state'] === 'VERIFIED',
        40_000,
        `${task} verified`,
      );
    }
    const db = openDatabase(fixture.database);
    try {
      const heads = db
        .prepare('SELECT p.repo_id AS repo, r.head AS head FROM runs r JOIN managed_prs p ON p.id = r.pr_id ORDER BY p.repo_id')
        .all()
        .map((row) => [row['repo'], row['head']]);
      assert.deepEqual(heads, [
        [fixture.repoId, appCommit],
        [lib.repoId, libCommit],
      ]);
    } finally {
      db.close();
    }
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});
