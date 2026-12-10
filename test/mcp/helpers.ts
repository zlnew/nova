import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionEnv } from '../../src/decisions/kinds.ts';
import { createTask } from '../../src/tasks/create.ts';
import { specApproveKind } from '../../src/specs/kind.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { appFake } from '../access/helpers.ts';
import type { FakeGitHub } from '../fake/github.ts';
import { childEnv, sandbox, startService, waitFor, type Sandbox, type ServiceChild } from '../process/helpers.ts';
import { SPEC_TEXT, configText } from '../tasks/helpers.ts';

/** The program under test, run by Node with its types stripped. */
export const CLI_ENTRY = new URL('../../src/cli/index.ts', import.meta.url).pathname;

/** A fixed clock for the seeded records; a claim still reads the real one. */
const NOW = new Date('2026-12-05T00:00:00.000Z');

const GIT_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com'];

const SPEC_PATH = 'docs/specs/requirements.md';

const WORKSPACE_ID = 'WS0000000000000000000000';
const PROJECT_ID = 'PJ0000000000000000000000';
const REPO_ID = 'RP0000000000000000000000';

function git(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', [...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * A seed repository with `main` and `feature/one`, pushed to a bare remote, and a clone of it
 * whose origin is the GitHub URL a fake `ssh` answers for.
 */
function seedRemote(root: string, env: NodeJS.ProcessEnv): { clone: string; main: string; feature: string } {
  const remotes = join(root, 'remotes');
  const bare = join(remotes, 'app.git');
  mkdirSync(remotes, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', bare], { stdio: 'ignore', env });

  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed], { stdio: 'ignore', env });
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'add', 'README.md'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'commit', '--quiet', '--message', 'one'], { stdio: 'ignore', env });
  const main = git(['-C', seed, 'rev-parse', 'HEAD'], env);
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'checkout', '--quiet', '-b', 'feature/one'], { stdio: 'ignore', env });
  writeFileSync(join(seed, 'feature.txt'), 'feature\n');
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'add', 'feature.txt'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'commit', '--quiet', '--message', 'two'], { stdio: 'ignore', env });
  const feature = git(['-C', seed, 'rev-parse', 'HEAD'], env);
  execFileSync('git', ['-C', seed, 'push', '--quiet', bare, 'main', 'feature/one'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'ignore', env });

  const clone = join(root, 'clones', 'app');
  mkdirSync(dirname(clone), { recursive: true });
  execFileSync('git', ['clone', '--quiet', bare, clone], { stdio: 'ignore', env });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git'], { stdio: 'ignore', env });
  return { clone, main, feature };
}

/** One workspace, project and repo, as `nova repo add` would have written them. */
function registerRows(db: DatabaseSync, root: string, clone: string): { repoId: string } {
  const at = NOW.toISOString();
  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    WORKSPACE_ID,
    'personal',
    join(root, 'personal'),
    at,
  );
  db.prepare(
    'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(PROJECT_ID, WORKSPACE_ID, 'app', 'APP', null, 1, at);
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                        rights_json, access, access_cause, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    REPO_ID,
    PROJECT_ID,
    realpathSync(clone),
    'acme',
    'app',
    'git@github.com:acme/app.git',
    'octocat',
    'octocat <octocat@example.com>',
    JSON.stringify({ admin: false, push: true, pull: true }),
    'ok',
    null,
    'inactive',
    at,
  );
  return { repoId: REPO_ID };
}

export interface McpFixture {
  readonly box: Sandbox;
  readonly home: string;
  readonly clone: string;
  readonly repoId: string;
  readonly taskKey: string;
  /** Environment every child of this fixture runs with: fakes only, no real host. */
  readonly env: Record<string, string>;
  /** The fake GitHub the service reads access from; closed with the fixture. */
  readonly fake: FakeGitHub;
  openDb(): DatabaseSync;
  dispose(): Promise<void>;
}

/**
 * A state directory holding one approved repo, its approved spec and one READY task, built
 * the way the service would build them, and then closed so the service can own it.
 */
export async function mcpFixture(): Promise<McpFixture> {
  const box = sandbox();
  const { fake, env } = await appFake(box.root, 'octocat');
  const seeded = seedRemote(box.root, env);

  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  const database = join(box.home, 'nova.db');
  const db = openDatabase(database);
  const { repoId } = registerRows(db, box.root, seeded.clone);
  const decisionEnv: DecisionEnv = { blobs: createBlobStore(join(box.home, 'blobs')) };
  const kinds = createDecisionKinds([configApproveKind, specApproveKind]);

  writeFileSync(join(seeded.clone, 'nova.yaml'), configText());
  mkdirSync(join(seeded.clone, 'docs', 'specs'), { recursive: true });
  writeFileSync(join(seeded.clone, SPEC_PATH), SPEC_TEXT);

  for (const [kind, subject, input] of [
    [CONFIG_APPROVE_KIND, repoId, undefined],
    [SPEC_APPROVE_KIND, repoId, { path: SPEC_PATH }],
  ] as const) {
    const prepared = prepareDecision(
      kinds,
      db,
      input === undefined ? { kind, subject, now: NOW } : { kind, subject, input, now: NOW },
      decisionEnv,
    );
    commitDecision(kinds, db, { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: NOW }, decisionEnv);
  }

  const task = await createTask(db, {
    repo: repoId,
    cwd: seeded.clone,
    objective: 'add a widget',
    req_ids: ['FR-101'],
    source: 'feature/one',
    target: 'main',
    actor: 'owner',
    route: 'terminal',
    now: NOW,
    env: decisionEnv,
    git: { env, timeoutMs: 30_000 },
  });
  db.close();

  return {
    box,
    home: box.home,
    clone: seeded.clone,
    repoId,
    taskKey: task.key,
    env,
    fake,
    openDb: () => openDatabase(database),
    dispose: async () => {
      await fake.close();
      box.dispose();
    },
  };
}

export interface McpProcess {
  readonly client: Client;
  /** Everything the MCP process wrote to stderr. */
  stderr(): string;
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** Only the strings of an environment make it into the child. */
function stringsOf(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}

/** Spawns `nova mcp` and speaks MCP to it over its stdio, as a harness does. */
export async function connectMcp(home: string, env: Record<string, string>): Promise<McpProcess> {
  const cwd = join(dirname(home), 'mcp-cwd');
  mkdirSync(cwd, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_ENTRY, 'mcp'],
    cwd,
    env: stringsOf(childEnv(home, env)),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  const client = new Client({ name: 'nova-test', version: '0.0.0' });
  await client.connect(transport);

  return {
    client,
    stderr: () => stderr,
    call: async (name, args = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
    },
  };
}

/** The one text block of a result, parsed. */
export function payloadOf(result: CallToolResult): Record<string, unknown> {
  const block = result.content[0];
  if (block === undefined || block.type !== 'text') throw new Error('the result carries no text block');
  return JSON.parse(block.text) as Record<string, unknown>;
}

/** The `data` half of a successful result. */
export function dataOf(result: CallToolResult): Record<string, unknown> {
  const payload = payloadOf(result);
  if (payload['ok'] !== true) throw new Error(`the call failed: ${JSON.stringify(payload['error'])}`);
  return payload['data'] as Record<string, unknown>;
}

/** The error code of a failed result. */
export function errorCodeOf(result: CallToolResult): string {
  const payload = payloadOf(result);
  return String((payload['error'] as { code?: unknown } | undefined)?.code);
}

/** Starts the fixture's service and waits for its socket, plus its first access check. */
export async function startFixtureService(fixture: McpFixture, env: Record<string, string> = fixture.env): Promise<ServiceChild> {
  const service = await startService(fixture.home, { env });
  await waitFor(
    () => {
      try {
        return readFileSync(join(fixture.home, 'log', 'service.log'), 'utf8').includes('repo.access_checked');
      } catch {
        return false;
      }
    },
    20_000,
    'the start-time access check',
  );
  return service;
}

/** A shell script directory holding one `ssh` that hangs once a marker file exists. */
export function hangingSsh(realSsh: string): { bin: string; marker: string } {
  const bin = mkdtempSync(join(tmpdir(), `nova-mcp-ssh-${process.pid}-`));
  const marker = join(bin, 'hang');
  const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
if [ -f ${quoted(marker)} ]; then
  sleep 30
  exit 0
fi
exec ${quoted(realSsh)} "$@"
`,
    { mode: 0o755 },
  );
  return { bin, marker };
}

/**
 * A directory holding one `ssh` that, once a marker file exists, answers truthfully but only
 * after `seconds`.
 */
export function slowSsh(realSsh: string, seconds: number): { bin: string; marker: string } {
  const bin = mkdtempSync(join(tmpdir(), `nova-mcp-slow-ssh-${process.pid}-`));
  const marker = join(bin, 'slow');
  const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
if [ -f ${quoted(marker)} ]; then
  sleep ${String(seconds)}
fi
exec ${quoted(realSsh)} "$@"
`,
    { mode: 0o755 },
  );
  return { bin, marker };
}

/** The fake `ssh` the fixture's `PATH` leads to. */
export function sshOf(env: Record<string, string>): string {
  for (const directory of (env['PATH'] ?? '').split(':')) {
    if (directory === '') continue;
    try {
      readFileSync(join(directory, 'ssh'));
      return join(directory, 'ssh');
    } catch {
      // Not this one.
    }
  }
  throw new Error('the fixture has no fake ssh on PATH');
}
