/**
 * A service that can be stopped at a named point and started again.
 *
 * The rig is the milestone rig with one difference: the service is a child of this test, so the
 * test can start it with `NOVA_FAULT` naming a point and watch the signal it died of. Everything
 * else — the fake GitHub on loopback, the bare git remotes behind the fake `ssh`, the owner
 * decisions typed into a real terminal, the CLI and the clock — is the rig the milestone tests
 * already drive, reached only through `bin/nova.js`.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import {
  NOVA,
  SPEC,
  SPEC_PATH,
  box,
  config,
  setPassphraseInTerminal,
  until,
  type ConfigOptions,
  type Box,
  type Out,
} from '../qa/m3-rig.ts';

export interface RigOptions {
  readonly config?: ConfigOptions;
  readonly pollMs?: number;
}

/** A task whose branch holds a commit that is not submitted yet. */
export interface Prepared {
  readonly key: string;
  readonly branch: string;
  readonly commit: string;
  readonly lease: string;
}

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface Rig {
  readonly box: Box;
  readonly home: string;
  readonly clone: string;
  readonly env: Record<string, string>;
  /** The service process this rig started, or null when none is running. */
  service(): ChildProcess | null;
  /** Starts a service with no point armed and waits until it answers. */
  start(): Promise<void>;
  /** Starts a service armed for one point and waits until it answers; it dies when the point is reached. */
  arm(point: string): Promise<void>;
  /** Waits for the running service to die, and answers the signal it died of. */
  killed(timeoutMs?: number): Promise<Exit>;
  /** Stops the service with a signal, and waits for the exit. */
  stop(signal?: NodeJS.Signals): Promise<Exit | null>;
  /** An open connection to the state database; callers close what they open. */
  db(): DatabaseSync;
  row(sql: string, ...params: Array<string | number | null>): Record<string, unknown> | undefined;
  rows(sql: string, ...params: Array<string | number | null>): Array<Record<string, unknown>>;
  nova(args: readonly string[], cwd?: string): Promise<Out>;
  ok(args: readonly string[], cwd?: string): Promise<string>;
  owner(args: readonly string[], cwd?: string): Promise<Out>;
  git(...args: string[]): string;
  /** The service's own bare clone of the registered repo. */
  bareClone(): string;
  hub(...args: string[]): string;
  /** Creates a task on a branch of its own, and nothing else. */
  create(name?: string): Promise<{ readonly key: string; readonly branch: string }>;
  /** Creates a task and commits `files` on its branch. Nothing is submitted. */
  prepare(files: Record<string, string>, options?: { readonly name?: string }): Promise<Prepared>;
  /** Claims a task and answers the lease the holder was given. */
  claim(key: string): Promise<string>;
  /**
   * Submits the commit the branch holds, with the lease that holds it.
   *
   * The answer is not asserted: a service stopped at a point inside the call never answers, and
   * what the call recorded is what the rows say.
   */
  submit(prepared: Prepared): Promise<Out>;
  show(key: string): Promise<string>;
  state(key: string): Promise<string>;
  waitState(key: string, wanted: string | readonly string[], timeoutMs?: number): Promise<string>;
  pulls(): ReturnType<Box['pulls']>;
  /** Somebody pushes straight to a branch of the fake GitHub, with no pull request of their own. */
  push(branch: string, files: Record<string, string>): string;
  /** The owner presses a merge button on the fake GitHub. */
  ownerMerge(number: number, method: 'merge' | 'squash' | 'rebase'): Promise<string>;
  statuses(sha: string): string[];
  log(): Array<Record<string, unknown>>;
  logText(...events: string[]): string;
  waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void>;
  /** The rows of `PRAGMA integrity_check`, which must be the one row `ok`. */
  integrity(): string[];
  close(): Promise<void>;
}

/** Writes files under a directory, making what they need. */
function write(base: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  }
}

/** Distinguishes the branches this file's tests make from one another. */
let branches = 0;

const START_TIMEOUT_MS = 60_000;
const DEATH_TIMEOUT_MS = 180_000;

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const boxed = await box({ bare: true, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }) });
  let child: ChildProcess | null = null;
  let stderr = '';

  const spawnService = (fault: string | undefined): ChildProcess => {
    const env: Record<string, string> = { ...boxed.env };
    if (fault === undefined) delete env['NOVA_FAULT'];
    else env['NOVA_FAULT'] = fault;
    stderr = '';
    const started = spawn(process.execPath, [NOVA, 'serve', '--ui-port', '0', '--no-notify'], {
      cwd: boxed.root,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    started.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    return started;
  };

  const hasExited = (process: ChildProcess): boolean => process.exitCode !== null || process.signalCode !== null;

  /** Resolves with the exit of a child, whatever it was. */
  const exitOf = (process: ChildProcess, timeoutMs: number, label: string): Promise<Exit> =>
    new Promise((resolve, reject) => {
      if (hasExited(process)) {
        resolve({ code: process.exitCode, signal: process.signalCode });
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`timed out after ${String(timeoutMs)} ms waiting for ${label}\n${stderr}`));
      }, timeoutMs);
      process.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

  /** Waits until the running service answers, or fails with why it is not there. */
  const ready = async (): Promise<void> => {
    const starting = child;
    if (starting === null) throw new Error('no service was started');
    await until(async () => {
      if (hasExited(starting)) {
        throw new Error(`serve exited ${String(starting.exitCode ?? starting.signalCode)}: ${stderr}`);
      }
      return (await boxed.nova(['status', '--json'], boxed.root)).code === 0;
    }, 'serve to answer', START_TIMEOUT_MS);
  };

  const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<Exit | null> => {
    const stopping = child;
    child = null;
    if (stopping === null) return null;
    if (hasExited(stopping)) return { code: stopping.exitCode, signal: stopping.signalCode };
    const closed = exitOf(stopping, START_TIMEOUT_MS, 'the service to stop');
    stopping.kill(signal);
    const timer = setTimeout(() => stopping.kill('SIGKILL'), 20_000);
    try {
      return await closed;
    } finally {
      clearTimeout(timer);
    }
  };

  const db = (): DatabaseSync => {
    const store = new DatabaseSync(join(boxed.home, 'nova.db'));
    store.exec('PRAGMA busy_timeout = 10000');
    return store;
  };
  const rows = (sql: string, ...params: Array<string | number | null>): Array<Record<string, unknown>> => {
    const store = db();
    try {
      return store.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    } finally {
      store.close();
    }
  };
  const row = (sql: string, ...params: Array<string | number | null>): Record<string, unknown> | undefined =>
    rows(sql, ...params)[0];

  const self: Rig = {
    box: boxed,
    home: boxed.home,
    clone: boxed.clone,
    env: boxed.env,
    service: () => child,

    start: async () => {
      await stop('SIGTERM');
      child = spawnService(undefined);
      await ready();
    },

    arm: async (point: string) => {
      await stop('SIGTERM');
      child = spawnService(point);
      const starting = child;
      // The service answers, or it is already gone: a point that is reached by the cycle a start
      // runs can kill it before it ever answers, and that is the test's business, not a failure.
      await until(async () => {
        if (hasExited(starting)) return true;
        return (await boxed.nova(['status', '--json'], boxed.root)).code === 0;
      }, 'the armed service to answer or die', START_TIMEOUT_MS);
    },

    killed: async (timeoutMs = DEATH_TIMEOUT_MS): Promise<Exit> => {
      const dying = child;
      if (dying === null) throw new Error('no service was started');
      const exit = await exitOf(dying, timeoutMs, 'the service to die');
      child = null;
      return exit;
    },

    stop,

    db,
    row,
    rows,
    nova: (args, cwd) => boxed.nova([...args], cwd),
    ok: (args, cwd) => boxed.ok([...args], cwd),
    owner: (args, cwd) => boxed.owner([...args], cwd),
    git: (...args) => boxed.git(...args),
    bareClone: () => {
      const found = readdirSync(join(boxed.home, 'clones')).filter((entry) => entry.endsWith('.git'));
      assert.equal(found.length, 1, 'the state directory holds the clone of the one registered repo');
      return join(boxed.home, 'clones', String(found[0]));
    },
    hub: (...args) => boxed.hub(...args),

    claim: async (key: string): Promise<string> => {
      const claimed = JSON.parse(await self.ok(['task', 'claim', key, '--agent', 'claude', '--json'])) as {
        data: { lease_id: string };
      };
      return claimed.data.lease_id;
    },

    submit: (prepared: Prepared): Promise<Out> =>
      self.nova(['task', 'submit', prepared.key, '--lease', prepared.lease, '--commit', prepared.commit, '--json']),

    create: async (wanted) => {
      branches += 1;
      const name = wanted ?? `work${String(branches)}`;
      const branch = `feature/${name}`;
      const created = JSON.parse(
        await self.ok([
          'task',
          'create',
          '--objective',
          `the work of ${name}`,
          '--req',
          'FR-101',
          '--source',
          branch,
          '--target',
          'main',
          '--json',
        ]),
      ) as { data: { key: string } };
      return { key: created.data.key, branch };
    },

    prepare: async (files, taskOptions) => {
      const made = await self.create(taskOptions?.name);
      const { key, branch } = made;
      const lease = await self.claim(key);
      self.git('fetch', '--quiet', 'origin');
      self.git('checkout', '--quiet', '-B', branch, 'origin/main');
      write(self.clone, files);
      self.git('add', ...Object.keys(files));
      self.git('-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '--quiet', '-m', `feat: ${branch}`);
      const commit = self.git('rev-parse', 'HEAD');
      return { key, branch, commit, lease };
    },

    show: (key) => boxed.show(key),
    state: (key) => boxed.state(key),
    waitState: (key, wanted, timeoutMs) => boxed.waitState(key, wanted as string | string[], timeoutMs),
    pulls: () => boxed.pulls(),
    push: (branch, files) => boxed.push(branch, files),
    ownerMerge: (number, method) => boxed.ownerMerge(number, method),
    statuses: (sha) => boxed.statuses(sha),
    log: () => boxed.log(),
    logText: (...events) => boxed.logText(...events),

    waitFor: (predicate, timeoutMs, label) => until(predicate, label, timeoutMs),

    integrity: () => {
      const store = db();
      try {
        return (store.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>).map((entry) => String(entry['integrity_check']));
      } finally {
        store.close();
      }
    },

    close: async () => {
      await stop('SIGKILL');
      await boxed.close();
    },
  };

  await self.start();
  await self.ok(['workspace', 'add', join(boxed.root, 'src'), '--name', 'personal'], boxed.root);
  await self.ok(['project', 'add', 'calc', '--workspace', 'personal'], boxed.root);
  await self.ok(['repo', 'add', boxed.clone, '--project', 'calc', '--account', 'octocat'], boxed.root);
  await self.ok(['init']);
  // The bare setup skipped the milestone's passphrase: a terminal decision needs one here too.
  await setPassphraseInTerminal({ cwd: boxed.root, env: boxed.env });
  write(boxed.clone, { 'nova.yaml': config(options.config ?? {}), [SPEC_PATH]: SPEC });
  const approvedConfig = await self.owner(['config', 'approve']);
  assert.equal(approvedConfig.code, 0, approvedConfig.stdout + approvedConfig.stderr);
  const approvedSpec = await self.owner(['spec', 'approve', SPEC_PATH]);
  assert.equal(approvedSpec.code, 0, approvedSpec.stdout + approvedSpec.stderr);
  return self;
}

/** The work that passes: a function and its test, named after the acceptance criterion. */
export function good(name = 'add'): Record<string, string> {
  return {
    [`src/${name}.js`]: `export const ${name} = (a, b) => a + b;\n`,
    [`test/${name}.test.js`]:
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      `import { ${name} } from '../src/${name}.js';\n` +
      `test('FR-101.1 ${name} sums', () => assert.equal(${name}(1, 2), 3));\n`,
  };
}
