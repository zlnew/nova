import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { createTask, type CreateTaskInput } from '../../src/tasks/create.ts';
import { TASK_CANCEL_KIND } from '../../src/tasks/names.ts';
import { taskCancelKind } from '../../src/tasks/kind.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { syncRepos, mergeInRemote } from '../fake/git-bridge.ts';
import type { FakeRepo, PullRequest, StatusRecord } from '../fake/state.ts';
import { connectMcp, dataOf, payloadOf, type McpProcess } from '../mcp/helpers.ts';
import { runNova, startService, waitFor, type ServiceChild } from '../process/helpers.ts';
import { submitFixture, type SubmitFixture } from '../submit/fixture.ts';
import { startProxy, type Proxy } from './m2-proxy.ts';

/** A distinctive token that must never be written anywhere. */
export const SECRET = 'ghp_QAM2distinctSECRET';

const IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];

export function sh(env: Record<string, string>, ...args: string[]): string {
  return execFileSync('git', [...IDENTITY, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).trim();
}

export interface RigOptions {
  readonly checkRun?: string;
  /** The `nova.yaml` the fixture approves, when a test needs rules the default ones do not hold. */
  readonly config?: string;
  /** The check waits for this rig's gate file before it judges, so a test can hold a run open. */
  readonly gated?: boolean;
  readonly pollMs?: number;
  readonly parallel?: number;
  readonly token?: string;
  readonly env?: Record<string, string>;
}

export interface M2Rig {
  readonly fixture: SubmitFixture;
  readonly fake: FakeGitHub;
  readonly repo: FakeRepo;
  readonly proxy: Proxy;
  readonly env: Record<string, string>;
  readonly bare: string;
  readonly token: string;
  /** Lets every gated check judge. */
  open(): void;
  readonly mcp: McpProcess;
  service: ServiceChild;
  restart(signal?: NodeJS.Signals): Promise<void>;
  /** Creates a task in the fixture's repo, as the owner would. */
  task(input?: Partial<CreateTaskInput>): Promise<string>;
  /** Claims, commits the files on top of the branch's remote tip (or main) and submits. */
  work(key: string, options?: WorkOptions): Promise<{ lease: string; commit: string; result: CallToolResult }>;
  cancel(key: string): void;
  settled(key: string, states?: string[], timeoutMs?: number): Promise<Record<string, unknown>>;
  rows(sql: string, ...params: string[]): Array<Record<string, unknown>>;
  pulls(branch?: string): PullRequest[];
  /** What the fake holds as `nova/verify` on one commit, oldest first. */
  statuses(sha: string): StatusRecord[];
  tip(branch: string): string | null;
  sync(): void;
  /** Waits until no status row is an unanswered attempt. */
  posted(): Promise<void>;
  log(): string;
  close(): Promise<void>;
}

export interface WorkOptions {
  readonly files?: Record<string, string>;
  readonly from?: 'branch' | 'main';
  readonly message?: string;
  readonly agent?: string;
}

export async function m2Rig(options: RigOptions = {}): Promise<M2Rig> {
  const token = options.token ?? SECRET;
  const gateDir = mkdtempSync(join(tmpdir(), 'nova-m2-gate-'));
  const gate = join(gateDir, 'go');
  const judged = options.checkRun ?? 'test -f src/ok.txt';
  const fixture = await submitFixture({
    ...(options.config === undefined ? {} : { config: options.config }),
    checkRun: options.gated === true ? `while [ ! -f ${gate} ]; do sleep 0.1; done; ${judged}` : judged,
  });
  // The fixture's own fake has no bridge to the git remotes; this one follows them.
  await fixture.fake.close();
  const remotes = join(fixture.box.root, 'remotes');
  let refresh = (): void => undefined;
  const fake = await startFakeGitHub({
    bridge: () => refresh(),
    // A merge writes the commit it made into the bare remote, as GitHub writes one into its own.
    merge: (input) => mergeInRemote({ remotes, env: fixture.env }, input),
  });
  const repo = fake.state.repo({ owner: 'acme', name: 'app', default_branch: 'main' });
  fake.state.account('octocat', { token });
  fake.state.grant(repo, 'octocat', { admin: true, push: true });
  refresh = () => syncRepos(fake, { remotes, env: fixture.env });
  // The fake `gh` of the fixture prints whatever this file holds for the account.
  writeFileSync(join(fixture.box.root, 'gh-accounts.txt'), `octocat ${token}\n`);

  const proxy = await startProxy(fake.url);
  const env: Record<string, string> = {
    ...fixture.env,
    NOVA_GITHUB_API: proxy.url,
    NOVA_POLL_MS: String(options.pollMs ?? 300),
    ...(options.env ?? {}),
  };
  const args = ['--ui-port', '0', '--parallel', String(options.parallel ?? 2), '--no-notify'];
  let service = await startService(fixture.home, { env, args });
  const mcp = await connectMcp(fixture.home, env);
  const bare = join(remotes, 'app.git');

  const decisionEnv = { blobs: createBlobStore(join(fixture.home, 'blobs')) };
  const kinds = createDecisionKinds([taskCancelKind]);
  const rows = (sql: string, ...params: string[]): Array<Record<string, unknown>> => {
    const db: DatabaseSync = openDatabase(fixture.database);
    try {
      return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };

  const self: M2Rig = {
    fixture,
    fake,
    repo,
    proxy,
    env,
    bare,
    token,
    open: () => writeFileSync(gate, ''),
    mcp,
    get service() {
      return service;
    },
    set service(value) {
      service = value;
    },
    restart: async (signal = 'SIGTERM') => {
      await service.stop(signal);
      service = await startService(fixture.home, { env, args });
    },
    task: async (input = {}) => {
      const db = openDatabase(fixture.database);
      try {
        const created = await createTask(db, {
          repo: fixture.repoId,
          cwd: fixture.clone,
          objective: 'more work',
          req_ids: ['FR-101'],
          source: 'feature/one',
          target: 'main',
          actor: 'owner',
          route: 'terminal',
          now: new Date(),
          env: decisionEnv,
          git: { env: fixture.env, timeoutMs: 30_000 },
          ...input,
        });
        return created.key;
      } finally {
        db.close();
      }
    },
    work: async (key, work = {}) => {
      const taskRow = rows('SELECT source, target FROM tasks WHERE key = ?', key)[0];
      assert.ok(taskRow !== undefined, `task ${key} exists`);
      const source = String(taskRow['source']);
      const lease = String(dataOf(await mcp.call('nova_claim', { task: key, agent: work.agent ?? 'claude' }))['lease_id']);
      sh(fixture.env, '-C', fixture.clone, 'fetch', '--quiet', 'origin');
      let base = 'origin/main';
      if (work.from !== 'main') {
        try {
          sh(fixture.env, '-C', fixture.clone, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${source}`);
          base = `origin/${source}`;
        } catch {
          base = 'origin/main';
        }
      }
      sh(fixture.env, '-C', fixture.clone, 'checkout', '--quiet', '-B', source, base);
      const commit = fixture.commit({
        add: work.files ?? { 'src/ok.txt': `ok for ${key}\n` },
        message: work.message ?? `work for ${key}`,
      });
      const result = await mcp.call('nova_submit', { task: key, lease_id: lease, commit });
      return { lease, commit, result };
    },
    cancel: (key) => {
      const db = openDatabase(fixture.database);
      try {
        const prepared = prepareDecision(kinds, db, { kind: TASK_CANCEL_KIND, subject: key, now: new Date() }, decisionEnv);
        commitDecision(kinds, db, { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: new Date() }, decisionEnv);
      } finally {
        db.close();
      }
    },
    settled: async (key, states = ['VERIFIED', 'CHANGES_REQUESTED'], timeoutMs = 40_000) => {
      let last: Record<string, unknown> = {};
      await waitFor(
        async () => {
          last = dataOf(await mcp.call('nova_status', { task: key }));
          return states.includes(String(last['state']));
        },
        timeoutMs,
        `${key} in ${states.join('/')} (last ${String(last['state'])})`,
      );
      return last;
    },
    rows,
    pulls: (branch) => {
      refresh();
      return repo.pulls.filter((pull) => branch === undefined || pull.head_ref === branch);
    },
    statuses: (sha) => (repo.statuses.get(sha) ?? []).filter((status) => status.context === 'nova/verify'),
    tip: (branch) => {
      try {
        return sh(fixture.env, '-C', bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
      } catch {
        return null;
      }
    },
    sync: () => refresh(),
    posted: () => waitFor(() => rows("SELECT * FROM statuses WHERE outcome != 'posted'").length === 0, 10_000, 'every status row to be marked posted'),
    log: () => {
      try {
        return filesUnder(fixture.home).filter((file) => file.endsWith('.log')).map((file) => readFileSync(file, 'utf8')).join('\n');
      } catch {
        return '';
      }
    },
    close: async () => {
      writeFileSync(gate, '');
      await mcp.close().catch(() => undefined);
      await service.stop().catch(() => undefined);
      await proxy.close();
      await fake.close();
      await fixture.dispose();
      rmSync(gateDir, { recursive: true, force: true });
    },
  };
  return self;
}

export function filesUnder(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

/** Every place a secret could be written: the state directory's files, the proxy's recorded bodies, the fake's text, `nova status`. */
export async function whereIs(rig: M2Rig, secret: string): Promise<string[]> {
  const found: string[] = [];
  const needle = Buffer.from(secret);
  for (const file of filesUnder(rig.fixture.home)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      continue;
    }
    if (bytes.includes(needle)) found.push(`file ${file.slice(rig.fixture.home.length)}`);
  }
  // The database the way a reader sees it: every column of every table, so a value that sqlite
  // compressed or split across pages cannot hide.
  const db = openDatabase(rig.fixture.database);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<Record<string, unknown>>;
    for (const table of tables) {
      const name = String(table['name']);
      const text = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all());
      if (text.includes(secret)) found.push(`table ${name}`);
    }
  } finally {
    db.close();
  }
  for (const seen of rig.proxy.seen) {
    if (seen.body.includes(secret)) found.push(`request body ${seen.method} ${seen.path}`);
    if (seen.path.includes(secret)) found.push(`request path ${seen.method}`);
    if (seen.answer.includes(secret)) found.push(`answer ${seen.method} ${seen.path}`);
  }
  for (const pull of rig.repo.pulls) {
    if (`${pull.title}\n${pull.body}`.includes(secret)) found.push(`pull ${String(pull.number)}`);
  }
  for (const list of rig.repo.statuses.values()) {
    for (const status of list) if (status.description.includes(secret)) found.push('status description');
  }
  for (const args of [['status'], ['status', '--json']]) {
    const out = await runNova(rig.fixture.home, args, { env: rig.env });
    if (`${out.stdout}${out.stderr}`.includes(secret)) found.push(`nova ${args.join(' ')}`);
  }
  return found;
}

export { dataOf, payloadOf, waitFor };
