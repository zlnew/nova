import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configText } from '../config/helpers.ts';
import type { NeededDecision } from '../../src/decisions/needs.ts';
import { checkAccess, githubPaused } from '../../src/github/access.ts';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { apiEndpoint } from '../../src/github/api.ts';
import { recordAccess } from '../../src/registry/access.ts';
import { setRepoAccount } from '../../src/registry/store.ts';
import type { RepoDetail, RepoRow } from '../../src/registry/types.ts';
import type { StatusPayload } from '../../src/service/status.ts';
import { openDatabase } from '../../src/store/db.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { runNova, sandbox, startService, waitFor, type Sandbox } from '../process/helpers.ts';
import { cloneWithRemote } from '../registry/helpers.ts';
import { accessEnv, callsOf, filesUnder } from './helpers.ts';

const OWNER_TOKEN = 'ghp_plantedOWNER0001';
const OUTSIDER_TOKEN = 'ghp_plantedOUTSIDER2';

interface Envelope<T> {
  ok: boolean;
  data: T;
}

/** The `data` half of a successful `--json` envelope. */
function dataOf<T>(run: { stdout: string }): T {
  const envelope = JSON.parse(run.stdout) as Envelope<T>;
  assert.equal(envelope.ok, true);
  return envelope.data;
}

/** Event types in the order they were appended. */
function eventTypesOf(database: string): string[] {
  const db = openDatabase(database);
  try {
    return (db.prepare('SELECT type FROM events ORDER BY seq').all() as Array<{ type: string }>).map((row) =>
      String(row.type),
    );
  } finally {
    db.close();
  }
}

/** A workspace and a project inside it, so a repo has somewhere to hang. */
async function projectOf(box: Sandbox, env: Record<string, string>): Promise<void> {
  const directory = box.path('personal');
  mkdirSync(directory, { recursive: true });
  const workspace = await runNova(box.home, ['workspace', 'add', directory, '--name', 'personal'], { env });
  assert.equal(workspace.code, 0, workspace.stderr);
  const project = await runNova(box.home, ['project', 'add', 'app', '--workspace', 'personal'], { env });
  assert.equal(project.code, 0, project.stderr);
}

type RepoStatusRow = StatusPayload['repos'][number];

/**
 * Waits for the check that runs after a start, then returns the repo row it recorded.
 *
 * The check is not on the start path: an unreachable host must not keep the service from
 * answering, so a test that restarts waits for the result instead of assuming it.
 */
async function waitForAccess(
  box: Sandbox,
  env: Record<string, string>,
  wanted: (row: RepoStatusRow) => boolean,
): Promise<RepoStatusRow> {
  let seen: RepoStatusRow | undefined;
  await waitFor(
    async () => {
      const run = await runNova(box.home, ['status', '--json'], { env });
      if (run.code !== 0) return false;
      seen = dataOf<StatusPayload>(run).repos[0];
      return seen !== undefined && wanted(seen);
    },
    20_000,
    'the repo access result to be recorded',
  );
  assert.ok(seen !== undefined);
  return seen;
}

/** One registered repo's row, by id. */
async function repoRowOf(box: Sandbox, env: Record<string, string>, id: string): Promise<RepoRow> {
  const shown = await runNova(box.home, ['repo', 'show', id, '--json'], { env });
  assert.equal(shown.code, 0, shown.stderr);
  return dataOf<RepoDetail>(shown).repo;
}

/** A fake GitHub holding `acme/widgets`, and the accounts that read it. */
async function widgets(): Promise<FakeGitHub> {
  const fake = await startFakeGitHub();
  const repo = fake.state.repo({ owner: 'acme', name: 'widgets' });
  fake.state.account('owner-one', { token: OWNER_TOKEN });
  fake.state.account('outsider', { token: OUTSIDER_TOKEN });
  fake.state.grant(repo, 'owner-one', { admin: true, push: true });
  return fake;
}

test('FR-702.4 repo add proves git reaches the remote and the named account can read it, records both identities and the rights, and refuses a repo where either half fails', async () => {
  const box = sandbox();
  const fake = await widgets();
  const gadgets = fake.state.repo({ owner: 'acme', name: 'gadgets' });
  fake.state.grant(gadgets, 'outsider', { admin: false, push: true });
  const missing = fake.state.repo({ owner: 'acme', name: 'missing' });
  fake.state.grant(missing, 'owner-one', { admin: true, push: true });

  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const second = cloneWithRemote(box.root, 'widgets-two', 'git@github.com:acme/widgets.git');
  const gadgetsClone = cloneWithRemote(box.root, 'gadgets', 'git@github.com:acme/gadgets.git');
  const unreachable = cloneWithRemote(box.root, 'widgets-three', 'git@github.com:acme/missing.git');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN, outsider: OUTSIDER_TOKEN },
    greeting: 'owner-one',
  });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);

      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);
      const detail = dataOf<RepoDetail>(added);
      assert.equal(detail.repo.access, 'ok');
      assert.equal(detail.repo.access_cause, null);
      assert.equal(detail.repo.git_identity, 'owner-one', 'the SSH greeting is the git identity');
      assert.equal(detail.repo.account, 'owner-one');
      assert.deepEqual(JSON.parse(detail.repo.rights_json), { admin: true, push: true });
      assert.equal(detail.repo.status, 'inactive', 'a repo waits for its config to be approved');

      // An account that may read but not administer is accepted, and its rights are shown.
      const readable = await runNova(
        box.home,
        ['repo', 'add', gadgetsClone, '--project', 'app', '--account', 'outsider', '--json'],
        { env: access.env },
      );
      assert.equal(readable.code, 0, readable.stderr);
      assert.deepEqual(JSON.parse(dataOf<RepoDetail>(readable).repo.rights_json), { admin: false, push: true });

      // git cannot reach the remote at all: refused, and both halves are printed.
      const gitFailed = await runNova(
        box.home,
        ['repo', 'add', unreachable, '--project', 'app', '--account', 'owner-one'],
        { env: access.env },
      );
      assert.equal(gitFailed.code, 4);
      assert.match(gitFailed.stderr, /git failed/);
      assert.match(gitFailed.stderr, /api ok for owner-one/, 'the API result is printed even when git fails');

      // The named account has no token, so the API half fails: refused, both halves printed.
      const apiFailed = await runNova(
        box.home,
        ['repo', 'add', second, '--project', 'app', '--account', 'ghost'],
        { env: access.env },
      );
      assert.equal(apiFailed.code, 4);
      assert.match(apiFailed.stderr, /api failed/);
      assert.match(apiFailed.stderr, /git ok/);
      assert.doesNotMatch(apiFailed.stderr, /ghp_/, 'an error message never carries a token');

      const listed = await runNova(box.home, ['repo', 'list', '--json'], { env: access.env });
      assert.equal(listed.code, 0, listed.stderr);
      assert.equal(dataOf<RepoRow[]>(listed).length, 2, 'a refused repo is not recorded');
    } finally {
      await service.stop();
    }

    const db = openDatabase(join(box.home, 'nova.db'));
    try {
      const types = (db.prepare('SELECT type FROM events ORDER BY seq').all() as Array<{ type: string }>).map((row) =>
        String(row.type),
      );
      assert.deepEqual(types, ['workspace.added', 'project.added', 'repo.added', 'repo.added']);
    } finally {
      db.close();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('FR-702.4 gh holding several github.com accounts refuses to guess, and one account is used without asking', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'https://github.com/acme/widgets.git');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN, outsider: OUTSIDER_TOKEN },
    greeting: 'owner-one',
  });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);

      const guessed = await runNova(box.home, ['repo', 'add', clone, '--project', 'app'], { env: access.env });
      assert.equal(guessed.code, 4, 'two accounts are ambiguous, so the repo is refused');
      assert.match(guessed.stderr, /owner-one/);
      assert.match(guessed.stderr, /outsider/);
      assert.match(guessed.stderr, /--account/);

      // With one account gh holds, no flag is needed: the account is not a guess.
      access.gh.set({ 'owner-one': OWNER_TOKEN });
      const added = await runNova(box.home, ['repo', 'add', clone, '--project', 'app', '--json'], { env: access.env });
      assert.equal(added.code, 0, added.stderr);
      assert.equal(dataOf<RepoDetail>(added).repo.account, 'owner-one');
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('FR-702.4 a locked keyring leaves git reachable and the API unauthenticated, so the repo is refused with that cause', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN },
    greeting: 'owner-one',
    ghMode: 'locked',
  });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);
      const refused = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one'],
        { env: access.env },
      );
      assert.equal(refused.code, 4);
      assert.match(refused.stderr, /git ok/);
      assert.match(refused.stderr, /keyring/);
      assert.doesNotMatch(refused.stderr, /ghp_/);

      const listed = await runNova(box.home, ['repo', 'list', '--json'], { env: access.env });
      assert.equal(dataOf<RepoRow[]>(listed).length, 0, 'a repo whose token cannot be read is not registered');
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('FR-702.5 a repo whose API authentication fails is paused, listed under needs your decision with the cause, and local work goes on', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const access = accessEnv(box.root, fake, { accounts: { 'owner-one': OWNER_TOKEN }, greeting: 'owner-one' });

  try {
    const service = await startService(box.home, { env: access.env });
    let id = '';
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);
      id = dataOf<RepoDetail>(added).repo.id;
    } finally {
      await service.stop();
    }

    // The token stops being accepted while gh keeps handing it out: a 401 on both tries.
    fake.state.accounts.delete(OWNER_TOKEN);

    const restarted = await startService(box.home, { env: access.env });
    try {
      await waitForAccess(box, access.env, (row) => row.access === 'api_failed');
      const statusRun = await runNova(box.home, ['status', '--json'], { env: access.env });
      assert.equal(statusRun.code, 0, statusRun.stderr);
      const listed = dataOf<StatusPayload>(statusRun).repos[0];
      assert.equal(listed?.access, 'api_failed');
      assert.match(listed?.access_cause ?? '', /401/);

      const neededRun = await runNova(box.home, ['decisions', '--json'], { env: access.env });
      assert.equal(neededRun.code, 0, neededRun.stderr);
      const needed = dataOf<NeededDecision[]>(neededRun);
      assert.equal(needed.length, 1);
      assert.equal(needed[0]?.kind, 'repo.access');
      assert.equal(needed[0]?.subject, id);
      assert.equal(needed[0]?.repo, 'acme/widgets');
      assert.match(needed[0]?.cause ?? '', /401/);

      const human = await runNova(box.home, ['decisions'], { env: access.env });
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /acme\/widgets/);
      assert.match(human.stdout, /401/);

      // GitHub actions pause while the local half keeps working.
      const shown = await runNova(box.home, ['repo', 'show', id, '--json'], { env: access.env });
      assert.equal(shown.code, 0, shown.stderr);
      const paused = dataOf<RepoDetail>(shown).repo;
      assert.equal(paused.access, 'api_failed');
      assert.equal(githubPaused(paused), true);

      // The status shows the failing half and its cause next to the repo.
      const humanStatus = await runNova(box.home, ['status'], { env: access.env });
      assert.equal(humanStatus.code, 0, humanStatus.stderr);
      assert.match(humanStatus.stdout, /api_failed/);
      assert.match(humanStatus.stdout, /401/);

      // Local work still runs on the paused repo: its working copy is compared to the
      // approved version with no GitHub call at all.
      mkdirSync(clone, { recursive: true });
      writeFileSync(join(clone, 'nova.yaml'), configText());
      const diff = await runNova(box.home, ['config', 'diff', '--json'], { env: access.env, cwd: clone });
      assert.equal(diff.code, 0, diff.stderr);
      assert.equal(dataOf<{ changed: boolean }>(diff).changed, true, 'the local comparison ran');
      assert.equal((await runNova(box.home, ['repo', 'list', '--json'], { env: access.env })).code, 0);
    } finally {
      await restarted.stop();
    }

    // A working token lifts the pause at the next check.
    fake.state.account('owner-one', { token: OWNER_TOKEN });
    const recovered = await startService(box.home, { env: access.env });
    try {
      const record = await waitForAccess(box, access.env, (row) => row.access === 'ok');
      assert.equal(record.access_cause, null);
      const row = await repoRowOf(box, access.env, id);
      assert.equal(row.access, 'ok');
      assert.equal(githubPaused(row), false);
      const needed = dataOf<NeededDecision[]>(
        await runNova(box.home, ['decisions', '--json'], { env: access.env }),
      );
      assert.deepEqual(needed, []);
    } finally {
      await recovered.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('NFR-09.4 every git, ssh and gh call runs without a prompt, and an authentication failure reaches nova status and the decision list', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const record = join(box.root, 'calls.log');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN },
    greeting: 'owner-one',
    record,
  });

  try {
    const service = await startService(box.home, { env: access.env });
    let id = '';
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);
      id = dataOf<RepoDetail>(added).repo.id;
    } finally {
      await service.stop();
    }

    const calls = callsOf(record);
    const gitCalls = calls.filter((line) => line.startsWith('git '));
    assert.ok(gitCalls.length >= 2, `git is called for the remote and for the check: ${calls.join(' | ')}`);
    for (const line of gitCalls) {
      assert.match(line, /terminal_prompt=0/, line);
      assert.match(line, /ssh_command=ssh -o BatchMode=yes/, line);
    }

    const sshCalls = calls.filter((line) => line.startsWith('ssh '));
    assert.ok(
      sshCalls.some((line) => line.includes('-T') && line.includes('batchmode=yes')),
      `the identity probe runs in batch mode: ${sshCalls.join(' | ')}`,
    );

    const ghCalls = calls.filter((line) => line.startsWith('gh '));
    assert.ok(ghCalls.length > 0, 'the token comes from gh');
    for (const line of ghCalls) assert.match(line, /prompt_disabled=1/, line);

    // An authentication failure is visible in nova status and in the decision list at the
    // next check, without the owner asking for it.
    fake.state.accounts.delete(OWNER_TOKEN);
    const restarted = await startService(box.home, { env: access.env });
    try {
      await waitForAccess(box, access.env, (row) => row.access === 'api_failed');
      const needed = dataOf<NeededDecision[]>(
        await runNova(box.home, ['decisions', '--json'], { env: access.env }),
      );
      assert.deepEqual(
        needed.map((item) => item.subject),
        [id],
      );
    } finally {
      await restarted.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('NFR-02.1 a planted token is never written to the database, the log, an event or an error message', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const second = cloneWithRemote(box.root, 'widgets-two', 'git@github.com:acme/widgets.git');
  const access = accessEnv(box.root, fake, { accounts: { 'owner-one': OWNER_TOKEN }, greeting: 'owner-one' });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);

      // The fake stops accepting the token while gh still prints it, so it is read twice.
      fake.state.accounts.delete(OWNER_TOKEN);
      const refused = await runNova(
        box.home,
        ['repo', 'add', second, '--project', 'app', '--account', 'owner-one'],
        { env: access.env },
      );
      assert.equal(refused.code, 4);
      assert.match(refused.stderr, /401/, 'the cause names the refusal, not the token');
      assert.ok(!refused.stderr.includes(OWNER_TOKEN));
      assert.ok(!refused.stdout.includes(OWNER_TOKEN));
    } finally {
      await service.stop();
    }

    const db = openDatabase(join(box.home, 'nova.db'));
    try {
      for (const table of ['events', 'repos', 'workspaces', 'projects']) {
        const rows = db.prepare(`SELECT * FROM ${table}`).all();
        assert.ok(!JSON.stringify(rows).includes(OWNER_TOKEN), `${table} holds no token`);
      }
    } finally {
      db.close();
    }

    const files = filesUnder(box.home);
    assert.ok(files.length > 0, 'the state directory holds files');
    for (const file of files) {
      assert.ok(!readFileSync(file).includes(OWNER_TOKEN), `${file} holds no token`);
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('a result for an account that changed while the check ran is never written onto the new account', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const access = accessEnv(box.root, fake, { accounts: { 'owner-one': OWNER_TOKEN }, greeting: 'owner-one' });

  try {
    const service = await startService(box.home, { env: access.env });
    let id = '';
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);
      id = dataOf<RepoDetail>(added).repo.id;
    } finally {
      await service.stop();
    }

    const database = join(box.home, 'nova.db');
    const db = openDatabase(database);
    try {
      // What a check of the old account saw, held while the owner names another one.
      const checked = db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as Record<string, unknown>;
      const accounts = new GitHubAccounts({ env: access.env });
      const changed = await setRepoAccount(db, {
        ref: id,
        cwd: box.root,
        login: 'ghost',
        env: access.env,
        accounts,
        actor: 'owner',
        route: 'terminal',
      });
      assert.equal(changed.account, 'ghost');
      assert.equal(changed.access, 'api_failed', 'the new account cannot be read');

      const events = eventTypesOf(database).length;
      const written = recordAccess(
        db,
        {
          id: String(checked['id']),
          project_id: String(checked['project_id']),
          local_path: String(checked['local_path']),
          gh_owner: String(checked['gh_owner']),
          gh_name: String(checked['gh_name']),
          remote_url: String(checked['remote_url']),
          account: String(checked['account']),
          git_identity: String(checked['git_identity']),
          rights_json: String(checked['rights_json']),
          access: String(checked['access']) as RepoRow['access'],
          access_cause: null,
          status: String(checked['status']) as RepoRow['status'],
          created_at: String(checked['created_at']),
        },
        {
          // What that check found once its token was refused, while the row still said ok.
          ok: false,
          account: 'owner-one',
          gitIdentity: 'owner-one',
          rights: null,
          gitCause: null,
          apiCause: 'the token for "owner-one" was refused (401)',
        },
        { actor: 'service', route: 'service' },
      );

      assert.equal(written, null, 'the stale check records nothing');
      const final = db
        .prepare('SELECT account, access, access_cause, git_identity FROM repos WHERE id = ?')
        .get(id) as Record<string, unknown>;
      assert.equal(String(final['account']), 'ghost');
      assert.equal(String(final['access']), 'api_failed');
      assert.match(String(final['access_cause']), /ghost|no token/, 'the cause is the new account\'s, not the old one\'s');
      assert.equal(eventTypesOf(database).length, events, 'and appends no event');
    } finally {
      db.close();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('NFR-02.1 what gh writes on stdout never becomes a cause, even when it is a token', async () => {
  const planted = 'ghp_plantedSTDOUT01';
  const failed = new GitHubAccounts({
    env: {},
    run: async () => ({ command: 'gh', args: [], code: 1, stdout: `${planted}\n`, stderr: '', failure: null }),
  });
  const refused = await failed.token('owner-one');
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.ok(!refused.cause.includes(planted), 'the printed value is not repeated');
    assert.match(refused.cause, /gh exited 1/, 'the cause names the exit code instead');
  }

  const odd = new GitHubAccounts({
    env: {},
    run: async () => ({ command: 'gh', args: [], code: 0, stdout: `${planted}\ntrailing\n`, stderr: '', failure: null }),
  });
  const unexpected = await odd.token('owner-one');
  assert.equal(unexpected.ok, false, 'two lines are not a token');
  if (!unexpected.ok) assert.ok(!unexpected.cause.includes(planted));
});

test('a poll cycle that arrives while a re-check is still running is skipped, not queued', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const record = join(box.root, 'calls.log');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN },
    greeting: 'owner-one',
    record,
    extra: { NOVA_POLL_MS: '100' },
  });
  const checks = (): number => callsOf(record).filter((line) => line.includes('ls-remote')).length;

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);

      // Every answer takes 700 ms, so a cycle every 100 ms would stack up if they queued.
      fake.slow(700);
      const before = checks();
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      const ran = checks() - before;

      assert.ok(ran >= 1, 'the cycle re-checks at all');
      assert.ok(ran <= 4, `${String(ran)} checks in 1.2 s means they queued instead of being skipped`);
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('NFR-09.4 a token revoked while the service runs is reported within one poll cycle and the retry lifts it', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN },
    greeting: 'owner-one',
    extra: { NOVA_POLL_MS: '250' },
  });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);
      await waitForAccess(box, access.env, (row) => row.access === 'ok');

      // The token stops being accepted while the service keeps running.
      fake.state.accounts.delete(OWNER_TOKEN);
      const revoked = Date.now();
      await waitForAccess(box, access.env, (row) => row.access === 'api_failed');
      const noticed = Date.now() - revoked;
      assert.ok(noticed < 5_000, `the failure was reported after ${String(noticed)} ms`);

      // Put it back: the next cycle reads it again and the pause lifts without a restart.
      fake.state.account('owner-one', { token: OWNER_TOKEN });
      await waitForAccess(box, access.env, (row) => row.access === 'ok');
      const needed = dataOf<NeededDecision[]>(
        await runNova(box.home, ['decisions', '--json'], { env: access.env }),
      );
      assert.deepEqual(needed, []);
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('a test build reads the API only from a loopback URL, in any of its forms, and never follows a redirect', () => {
  const test = { NOVA_TEST: '1' } as NodeJS.ProcessEnv;

  assert.deepEqual(apiEndpoint({ ...test, NOVA_GITHUB_API: 'http://[::1]:8080' }), {
    base: 'http://[::1]:8080',
    cause: null,
    redirect: 'manual',
  });
  assert.equal(apiEndpoint({ ...test, NOVA_GITHUB_API: 'http://127.0.0.1:8080/' }).base, 'http://127.0.0.1:8080');
  assert.equal(apiEndpoint({ ...test, NOVA_GITHUB_API: 'http://localhost:8080' }).base, 'http://localhost:8080');
  assert.equal(apiEndpoint({ ...test, NOVA_GITHUB_API: 'https://api.github.com' }).base, null);
  assert.equal(apiEndpoint({ ...test, NOVA_GITHUB_API: 'http://10.0.0.1:8080' }).base, null);
  assert.equal(apiEndpoint({}).redirect, 'follow');
});

test('a service stopped while a re-check still waits on GitHub exits at once and writes nothing after close', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const record = join(box.root, 'calls.log');
  const access = accessEnv(box.root, fake, {
    accounts: { 'owner-one': OWNER_TOKEN },
    greeting: 'owner-one',
    record,
  });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);
      const added = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'owner-one', '--json'],
        { env: access.env },
      );
      assert.equal(added.code, 0, added.stderr);
    } finally {
      await service.stop();
    }

    const before = eventTypesOf(join(box.home, 'nova.db'));
    const listed = callsOf(record).length;

    // Every answer now takes five seconds, so a fresh start is inside its re-check when the
    // service is told to stop.
    fake.slow(5_000);
    const restarted = await startService(box.home, { env: access.env });
    await waitFor(() => callsOf(record).length > listed, 10_000, 'the re-check to reach a fake');

    const started = Date.now();
    const stopped = await restarted.stop();
    const took = Date.now() - started;

    assert.equal(stopped.code, 0, 'the service exits cleanly, not through an unhandled failure');
    assert.ok(took < 3_000, `stopping took ${String(took)} ms while a call needed 5000 ms`);

    // A cancelled check recorded nothing, and the database and the log closed in that order.
    assert.deepEqual(eventTypesOf(join(box.home, 'nova.db')), before);
    const db = openDatabase(join(box.home, 'nova.db'));
    try {
      const row = db.prepare("SELECT access, access_cause FROM repos").get() as
        | { access: string; access_cause: string | null }
        | undefined;
      assert.equal(row?.access, 'ok');
      assert.equal(row?.access_cause, null);
      const integrity = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
      assert.equal(Object.values(integrity)[0], 'ok');
    } finally {
      db.close();
    }
    const log = readFileSync(join(box.home, 'log', 'service.log'), 'utf8');
    assert.doesNotMatch(log, /repo\.access_failed/, 'nothing was logged after the log closed');
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('FR-702.4 a repo row written before the check existed is checked at the next start', async () => {
  const box = sandbox();
  const fake = await widgets();
  const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
  const access = accessEnv(box.root, fake, { accounts: { 'owner-one': OWNER_TOKEN }, greeting: 'owner-one' });

  try {
    const service = await startService(box.home, { env: access.env });
    try {
      await projectOf(box, access.env);
    } finally {
      await service.stop();
    }

    const database = join(box.home, 'nova.db');
    {
      const db = openDatabase(database);
      try {
        const project = db.prepare('SELECT id FROM projects').get() as { id: string };
        db.prepare(
          `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                              rights_json, access, access_cause, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          '01JC0K7Q2R4M6P8T0V2X4Z6B8D',
          project.id,
          clone,
          'acme',
          'widgets',
          'git@github.com:acme/widgets.git',
          'owner-one',
          '',
          '{}',
          'git_failed',
          'the access check has not run yet',
          'inactive',
          new Date().toISOString(),
        );
      } finally {
        db.close();
      }
    }

    const restarted = await startService(box.home, { env: access.env });
    try {
      await waitForAccess(box, access.env, (row) => row.access === 'ok');
      const row = await repoRowOf(box, access.env, '01JC0K7Q2R4M6P8T0V2X4Z6B8D');
      assert.equal(row.access, 'ok');
      assert.equal(row.access_cause, null);
      assert.equal(row.git_identity, 'owner-one');
      assert.deepEqual(JSON.parse(row.rights_json), { admin: true, push: true });
    } finally {
      await restarted.stop();
    }

    const db = openDatabase(database);
    try {
      const types = (db.prepare('SELECT type FROM events ORDER BY seq').all() as Array<{ type: string }>).map((entry) =>
        String(entry.type),
      );
      assert.deepEqual(types, ['workspace.added', 'project.added', 'repo.access_changed']);
    } finally {
      db.close();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test("FR-702.4 the check reaches the remote with the clone's own SSH command, still without a prompt", async () => {
  const box = sandbox();
  const fake = await widgets();
  try {
    const clone = cloneWithRemote(box.root, 'widgets', 'git@github.com:acme/widgets.git');
    const access = accessEnv(box.root, fake, { accounts: { 'owner-one': OWNER_TOKEN }, greeting: 'work-key' });
    const used = join(box.root, 'own-ssh.log');
    const own = join(box.root, 'own-ssh.sh');
    writeFileSync(own, `#!/bin/sh\necho "$*" >> '${used}'\nexec ssh "$@"\n`, { mode: 0o755 });
    execFileSync('git', ['-C', clone, 'config', 'core.sshCommand', `${own} -o IdentityFile=from-clone`], {
      env: access.env,
    });
    const target = {
      localPath: clone,
      remoteUrl: 'git@github.com:acme/widgets.git',
      owner: 'acme',
      name: 'widgets',
      account: 'owner-one',
    };

    for (const [env, key] of [
      [access.env, 'from-clone'],
      // As git itself does, an SSH command in the environment wins over the clone's.
      [{ ...access.env, GIT_SSH_COMMAND: `${own} -o IdentityFile=from-env` }, 'from-env'],
    ] as const) {
      writeFileSync(used, '');
      const result = await checkAccess(target, { env, accounts: new GitHubAccounts({ env }) });
      assert.equal(result.gitCause, null);
      assert.equal(result.gitIdentity, 'work-key');

      const lines = callsOf(used);
      assert.ok(lines.some((line) => line.includes('upload-pack')), `the remote is reached with it: ${lines.join(' | ')}`);
      assert.ok(lines.some((line) => line.includes('-T')), `the identity probe uses it: ${lines.join(' | ')}`);
      for (const line of lines.filter((entry) => !entry.startsWith('-G '))) {
        assert.ok(line.includes(`IdentityFile=${key}`), line);
        assert.ok(line.includes('BatchMode=yes'), line);
      }
    }
  } finally {
    await fake.close();
  }
});
