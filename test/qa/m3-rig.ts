/**
 * The milestone 3 rig: a fresh machine, driven only through `bin/nova.js`.
 *
 * Nothing here imports `src/`. The service, every CLI call and the MCP server are separate
 * processes; owner decisions are typed into a real pseudo-terminal made by util-linux `script`.
 * Only GitHub is fake: the in-memory API on loopback (behind the recording proxy, so a test can
 * make a read fail) and bare git remotes reached through the fake `ssh`.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { accessEnv } from '../access/helpers.ts';
import { mergeInRemote, syncRepos } from '../fake/git-bridge.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import type { FakeRepo, PullRequest } from '../fake/state.ts';
import { startProxy, type Proxy } from './m2-proxy.ts';

export const NOVA = new URL('../../bin/nova.js', import.meta.url).pathname;

/** The passphrase the rig's owner sets once and types at every terminal decision (FR-803.2). */
export const PASSPHRASE = 'correct horse battery staple';

/** One command line that runs nova, quoted for a shell. */
function novaCommand(args: readonly string[]): string {
  return [process.execPath, NOVA, ...args].map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(' ');
}
const TOKEN = 'ghp_QAM3fake';
export const SPEC_PATH = 'docs/specs/calc.md';

export const SPEC = `---
id: calc-v1
phase: 1
---

### FR-101 Add two numbers · product
- FR-101.1 add(a, b) SHALL return the sum of a and b. Verify: auto
`;

export interface ConfigOptions {
  readonly merger?: 'nova' | 'owner';
  readonly method?: 'merge' | 'squash' | 'rebase';
  readonly ownerReview?: boolean;
  /** Replaces the check's command, to slow it down or hold it open. */
  readonly run?: string;
  readonly target?: string;
}

export function config(options: ConfigOptions = {}): string {
  const run = options.run ?? 'node --test --test-reporter=junit --test-reporter-destination="$NOVA_REPORT"';
  return `version: 1
specs: [docs/specs/*.md]
default_profile: standard
checks:
  unit:
    run: '${run.replaceAll("'", "''")}'
    timeout_seconds: 120
    report: junit
    proves: Unit tests pass on the merge result
profiles:
  standard:
    checks: [unit]
    allowed_paths: ["src/**", "test/**"]
    owner_review: ${String(options.ownerReview ?? false)}
rules:
  - source: "feature/*"
    target: "${options.target ?? 'main'}"
    merger: ${options.merger ?? 'nova'}
    profile: standard
    method: ${options.method ?? 'squash'}
`;
}

export interface Out {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(command: string, args: string[], options: { cwd: string; env: Record<string, string>; input?: (chunk: string, write: (text: string) => void) => void; timeoutMs?: number }): Promise<Out> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 30_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      options.input?.(stdout, (text) => child.stdin.write(text));
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.input === undefined) child.stdin.end();
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Sets the rig's passphrase once, in a pseudo-terminal, the way an owner does (FR-801.1).
 *
 * Every terminal owner decision after it asks for the passphrase (FR-803.2), which is what
 * the rig's owner types back; without one the service refuses all of them (FR-803.3).
 */
export async function setPassphraseInTerminal(options: { cwd: string; env: Record<string, string> }): Promise<Out> {
  let currentTyped = false;
  let nextTyped = false;
  let againTyped = false;
  const setting = await run('script', ['-qefc', novaCommand(['passphrase', 'set']), '/dev/null'], {
    cwd: options.cwd,
    env: { ...options.env, SHELL: '/bin/sh' },
    input: (seen, send) => {
      if (!currentTyped && seen.includes('current passphrase')) {
        currentTyped = true;
        send('\n');
        return;
      }
      if (currentTyped && !nextTyped && seen.includes('new passphrase')) {
        nextTyped = true;
        send(`${PASSPHRASE}\n`);
        return;
      }
      if (nextTyped && !againTyped && seen.includes('type it again')) {
        againTyped = true;
        send(`${PASSPHRASE}\n`);
      }
    },
  });
  assert.equal(setting.code, 0, `nova passphrase set: ${setting.stdout}${setting.stderr}`);
  return setting;
}

export interface BoxOptions {
  readonly config?: ConfigOptions;
  readonly pollMs?: number;
  /** Stop before registration, for a first-run walk. */
  readonly bare?: boolean;
}

export interface Box {
  readonly root: string;
  readonly home: string;
  readonly clone: string;
  readonly remote: string;
  readonly env: Record<string, string>;
  readonly fake: FakeGitHub;
  readonly repo: FakeRepo;
  readonly proxy: Proxy;
  nova(args: string[], cwd?: string): Promise<Out>;
  ok(args: string[], cwd?: string): Promise<string>;
  /** An owner decision typed in a pseudo-terminal. */
  owner(args: string[], cwd?: string): Promise<Out>;
  start(): Promise<void>;
  stop(signal?: NodeJS.Signals): Promise<void>;
  tool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  git(...args: string[]): string;
  /** Git in the bare remote: what GitHub holds. */
  hub(...args: string[]): string;
  create(branch: string, objective?: string, target?: string): Promise<string>;
  /** Claims over MCP, commits the files on a fresh branch from the target, and submits. */
  work(key: string, files: Record<string, string>): Promise<string>;
  show(key: string): Promise<string>;
  state(key: string): Promise<string>;
  waitState(key: string, wanted: string | string[], timeoutMs?: number): Promise<string>;
  pulls(): PullRequest[];
  statuses(sha: string): string[];
  /** The owner presses a merge button on GitHub. */
  ownerMerge(number: number, method: 'merge' | 'squash' | 'rebase'): Promise<string>;
  /** Somebody pushes straight to a branch of GitHub. */
  push(branch: string, files: Record<string, string>): string;
  log(): Array<Record<string, unknown>>;
  /** Prints the push records and the service log when something is listed as outside work. */
  explainOutsideWork(): Promise<void>;
  logText(...events: string[]): string;
  close(): Promise<void>;
}

export async function box(options: BoxOptions = {}): Promise<Box> {
  const root = mkdtempSync(join(tmpdir(), 'nova-m3-'));
  const home = join(root, 'state');
  const remotes = join(root, 'remotes');
  const remote = join(remotes, 'app.git');
  const workspace = join(root, 'src');
  const clone = join(workspace, 'app');

  let refresh = (): void => undefined;
  let gitEnv: Record<string, string> = {};
  const fake = await startFakeGitHub({
    bridge: () => refresh(),
    merge: (input) => mergeInRemote({ remotes, env: gitEnv }, input),
  });
  const proxy = await startProxy(fake.url);
  const access = accessEnv(root, fake, { accounts: { octocat: TOKEN }, greeting: 'octocat' });
  const env: Record<string, string> = {
    ...access.env,
    TMPDIR: process.env['TMPDIR'] ?? tmpdir(),
    LANG: 'C',
    NOVA_HOME: home,
    NOVA_GITHUB_API: proxy.url,
    NOVA_POLL_MS: String(options.pollMs ?? 500),
  };
  gitEnv = env;
  const repo = fake.state.repo({ owner: 'acme', name: 'app', default_branch: 'main' });
  fake.state.account('octocat', { token: TOKEN });
  fake.state.grant(repo, 'octocat', { admin: true, push: true });
  refresh = () => syncRepos(fake, { remotes, env });
  mkdirSync(env['HOME'] as string, { recursive: true });

  const sh = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const write = (base: string, files: Record<string, string>): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), text);
    }
  };

  mkdirSync(remote, { recursive: true });
  sh(root, 'init', '--quiet', '--bare', '-b', 'main', remote);
  const seed = join(root, 'seed');
  mkdirSync(seed);
  sh(seed, 'init', '--quiet', '-b', 'main');
  write(seed, {
    'package.json': '{ "name": "calc", "private": true, "type": "module" }\n',
    'src/calc.js': 'export const zero = 0;\n',
    'test/zero.test.js':
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { zero } from '../src/calc.js';\ntest('zero', () => assert.equal(zero, 0));\n",
  });
  sh(seed, 'add', '.');
  sh(seed, 'commit', '--quiet', '-m', 'chore: seed');
  sh(seed, 'push', '--quiet', remote, 'main');
  mkdirSync(workspace);
  sh(workspace, 'clone', '--quiet', remote, 'app');
  sh(clone, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git');
  sh(clone, 'config', 'user.name', 'Owner');
  sh(clone, 'config', 'user.email', 'owner@example.test');

  let service: ChildProcess | null = null;
  let serviceErr = '';
  let mcp: Client | null = null;

  const nova = (args: string[], cwd = clone): Promise<Out> => run(process.execPath, [NOVA, ...args], { cwd, env });
  const ok = async (args: string[], cwd = clone): Promise<string> => {
    const out = await nova(args, cwd);
    assert.equal(out.code, 0, `nova ${args.join(' ')} -> ${String(out.code)}\n${out.stdout}${out.stderr}`);
    return out.stdout;
  };
  const owner = (args: string[], cwd = clone): Promise<Out> => {
    let typed = false;
    let secretTyped = false;
    return run('script', ['-qefc', novaCommand(args), '/dev/null'], {
      cwd,
      env: { ...env, SHELL: '/bin/sh' },
      input: (seen, send) => {
        const digest = /Digest:\s+(\S+)/.exec(seen)?.[1];
        if (!typed && digest !== undefined && seen.includes('type the digest:')) {
          typed = true;
          send(`${digest}\n`);
          return;
        }
        // The passphrase follows the digest, typed with no echo (FR-803.2, NFR-13.1).
        if (typed && !secretTyped && seen.includes('passphrase:')) {
          secretTyped = true;
          send(`${PASSPHRASE}\n`);
        }
      },
    });
  };

  const start = async (): Promise<void> => {
    const child = spawn(process.execPath, [NOVA, 'serve', '--ui-port', '0', '--no-notify'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (chunk: Buffer) => (serviceErr += chunk.toString('utf8')));
    service = child;
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`serve exited ${String(child.exitCode)}: ${serviceErr}`);
      return (await nova(['status', '--json'], root)).code === 0;
    }, 'serve to answer');
  };
  const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    const child = service;
    service = null;
    if (child === null || child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.kill(signal);
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    await closed;
    clearTimeout(timer);
  };

  const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (mcp === null) {
      mcp = new Client({ name: 'qa-m3', version: '0' });
      await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [NOVA, 'mcp'], env, cwd: clone }));
    }
    const result = await mcp.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? '';
    const payload = JSON.parse(text) as { ok: boolean; data: Record<string, unknown>; error: unknown };
    assert.ok(payload.ok, `${name}: ${text}`);
    return payload.data;
  };

  const show = (key: string): Promise<string> => ok(['task', 'show', key]);
  const state = async (key: string): Promise<string> => /^\S+\s+(\S+)/.exec(await show(key))?.[1] ?? '';
  const waitState = async (key: string, wanted: string | string[], timeoutMs = 40_000): Promise<string> => {
    const list = Array.isArray(wanted) ? wanted : [wanted];
    let last = '';
    try {
      await until(async () => list.includes((last = await state(key))), `${key} in ${list.join('/')}`, timeoutMs);
    } catch (error) {
      throw new Error(`${(error as Error).message}; it is ${last}\n${await show(key)}`);
    }
    return last;
  };
  const log = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(join(home, 'log', 'service.log'), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };

  const self: Box = {
    root,
    home,
    clone,
    remote,
    env,
    fake,
    repo,
    proxy,
    nova,
    ok,
    owner,
    start,
    stop,
    tool,
    git: (...args) => sh(clone, ...args),
    hub: (...args) => sh(remote, ...args),
    create: async (branch, objective = `work on ${branch}`, target = 'main') => {
      const out = await ok(['task', 'create', '--objective', objective, '--req', 'FR-101', '--source', branch, '--target', target, '--json']);
      return String((JSON.parse(out) as { data: { key?: string; task?: { key: string } } }).data.key);
    },
    work: async (key, files) => {
      const shown = await show(key);
      const [, source, target] = /branches: (\S+) -> (\S+)/.exec(shown) ?? [];
      const claim = await tool('nova_claim', { task: key, agent: 'claude' });
      sh(clone, 'fetch', '--quiet', 'origin');
      let base = `origin/${String(target)}`;
      try {
        sh(clone, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${String(source)}`);
        base = `origin/${String(source)}`;
      } catch {
        // The branch is not on GitHub yet.
      }
      sh(clone, 'checkout', '--quiet', '-B', String(source), base);
      write(clone, files);
      sh(clone, 'add', ...Object.keys(files));
      sh(clone, 'commit', '--quiet', '-m', `feat: work for ${key}`);
      const commit = sh(clone, 'rev-parse', 'HEAD');
      await tool('nova_submit', { task: key, lease_id: claim['lease_id'], commit });
      return commit;
    },
    show,
    state,
    waitState,
    pulls: () => {
      refresh();
      return repo.pulls;
    },
    statuses: (sha) => (repo.statuses.get(sha) ?? []).filter((s) => s.context === 'nova/verify').map((s) => `${s.state}: ${s.description}`),
    explainOutsideWork: async () => {
      const listed = await ok(['outside', 'list']);
      if (/no outside work/.test(listed)) return;
      const db = new DatabaseSync(join(home, 'nova.db'), { readOnly: true });
      console.error(listed);
      console.error(JSON.stringify(db.prepare('SELECT branch, sha, state, created_branch, created_at FROM pushes').all()));
      console.error(JSON.stringify(db.prepare('SELECT * FROM outside_work').all()));
      db.close();
      for (const line of self.log()) if (line['event'] !== 'request') console.error(JSON.stringify(line));
    },
    ownerMerge: async (number, method) => {
      const response = await fetch(`${fake.url}/repos/acme/app/pulls/${String(number)}/merge`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ merge_method: method }),
      });
      const body = (await response.json()) as { sha?: string };
      assert.equal(response.status, 200, `owner merge of #${String(number)}: ${JSON.stringify(body)}`);
      return String(body.sha);
    },
    push: (branch, files) => {
      const other = mkdtempSync(join(root, 'other-'));
      sh(root, 'clone', '--quiet', '--branch', branch, remote, other);
      write(other, files);
      sh(other, 'add', '.');
      sh(other, 'commit', '--quiet', '-m', 'chore: pushed directly');
      sh(other, 'push', '--quiet', 'origin', branch);
      return sh(other, 'rev-parse', 'HEAD');
    },
    log,
    logText: (...events) =>
      log()
        .filter((line) => events.length === 0 || events.includes(String(line['event'])))
        .map((line) => {
          const { at: _at, time: _time, ts: _ts, level, event, ...rest } = line;
          return `${String(level)} ${String(event)} ${JSON.stringify(rest)}`;
        })
        .join('\n'),
    close: async () => {
      await mcp?.close().catch(() => undefined);
      await stop();
      await proxy.close();
      await fake.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  if (options.bare === true) return self;

  await start();
  await ok(['workspace', 'add', workspace, '--name', 'personal'], root);
  await ok(['project', 'add', 'calc', '--workspace', 'personal'], root);
  await ok(['repo', 'add', clone, '--project', 'calc', '--account', 'octocat'], root);
  await ok(['init']);
  // The owner sets the passphrase once: after this every terminal decision asks for it.
  await setPassphraseInTerminal({ cwd: root, env });
  write(clone, { 'nova.yaml': config(options.config), [SPEC_PATH]: SPEC });
  const approvedConfig = await owner(['config', 'approve']);
  assert.equal(approvedConfig.code, 0, approvedConfig.stdout);
  const approvedSpec = await owner(['spec', 'approve', SPEC_PATH]);
  assert.equal(approvedSpec.code, 0, approvedSpec.stdout);
  return self;
}

/** The work that passes: a function and its test, named after the acceptance criterion. */
export function good(name = 'add'): Record<string, string> {
  return {
    [`src/${name}.js`]: `export const ${name} = (a, b) => a + b;\n`,
    [`test/${name}.test.js`]: `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from '../src/${name}.js';\ntest('FR-101.1 ${name} sums', () => assert.equal(${name}(1, 2), 3));\n`,
  };
}

export function bad(name = 'add'): Record<string, string> {
  return { ...good(name), [`src/${name}.js`]: `export const ${name} = (a, b) => a - b;\n` };
}
