import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** The source entry point; Node runs it by stripping types, as `node --test` does. */
const CLI_ENTRY = new URL('../../src/cli/index.ts', import.meta.url).pathname;

/** Isolated scratch space; nothing here touches the real home or a real state directory. */
export interface Sandbox {
  readonly root: string;
  /** State directory the service creates; it does not exist until the service starts. */
  readonly home: string;
  path(...segments: string[]): string;
  dispose(): void;
}

export function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), `nova-process-${process.pid}-`));
  return {
    root,
    home: join(root, 'home'),
    path: (...segments: string[]) => join(root, ...segments),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Environment for a child: a fake HOME and an explicit NOVA_HOME, never the real ones. */
export function childEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: join(dirname(home), 'owner-home'),
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: 'C',
    NOVA_HOME: home,
    ...extra,
  };
}

export interface CliRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function collect(child: ChildProcess): { stdout(): string; stderr(): string } {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return { stdout: () => stdout, stderr: () => stderr };
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

export interface RunOptions {
  readonly env?: Record<string, string> | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Runs one `nova` invocation to completion. Never reads stdin. */
export async function runNova(home: string, args: readonly string[], options: RunOptions = {}): Promise<CliRun> {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd: options.cwd ?? dirname(home),
    env: childEnv(home, options.env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = collect(child);
  const timeoutMs = options.timeoutMs ?? 20_000;

  const timer = setTimeout(() => {
    child.kill('SIGKILL');
  }, timeoutMs);

  try {
    const exit = await exitOf(child);
    return { ...exit, stdout: output.stdout(), stderr: output.stderr() };
  } finally {
    clearTimeout(timer);
  }
}

export interface LaunchedServe {
  readonly child: ChildProcess;
  /** The exit result once the process ended, otherwise `undefined`. */
  exited(): CliRun | undefined;
  /** Resolves when the process ends. */
  readonly exit: Promise<CliRun>;
  stdout(): string;
  stderr(): string;
}

/** Spawns `nova serve` without waiting for it; the caller decides how to follow it. */
export function launchServe(home: string, options: RunOptions & { args?: readonly string[] } = {}): LaunchedServe {
  // Test services run side by side, so each asks the system for a free UI port instead of
  // competing for the one a real install uses, and none of them shows a desktop notification:
  // what a test service finds is the test's business, not the owner's screen.
  const args = options.args ?? ['--ui-port', '0', '--no-notify'];
  const child = spawn(process.execPath, [CLI_ENTRY, 'serve', ...args], {
    cwd: options.cwd ?? dirname(home),
    env: childEnv(home, options.env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = collect(child);

  const exit = exitOf(child).then((result) => ({ ...result, stdout: output.stdout(), stderr: output.stderr() }));
  let settled: CliRun | undefined;
  void exit.then((result) => {
    settled = result;
  });

  return {
    child,
    exited: () => settled,
    exit,
    stdout: output.stdout,
    stderr: output.stderr,
  };
}

export interface ServiceChild {
  readonly child: ChildProcess;
  /** The exit result once the process ended. */
  run(): Promise<CliRun>;
  stdout(): string;
  stderr(): string;
  /** Sends a signal, or SIGTERM when none is given, and waits for the exit. */
  stop(signal?: NodeJS.Signals): Promise<CliRun>;
}

/** Starts `nova serve` and waits until it answers a status call on the socket. */
export async function startService(
  home: string,
  options: RunOptions & { args?: readonly string[] } = {},
): Promise<ServiceChild> {
  const launched = launchServe(home, options);

  await waitFor(
    async () => {
      const stopped = launched.exited();
      if (stopped !== undefined) {
        throw new Error(`nova serve exited with ${stopped.code}\n${stopped.stderr}`);
      }
      const status = await runNova(home, ['status', '--json'], { env: options.env });
      return status.code === 0;
    },
    options.timeoutMs ?? 20_000,
    'nova serve to answer on its socket',
  );

  return {
    child: launched.child,
    run: async () => {
      const stopped = launched.exited();
      if (stopped !== undefined) return stopped;
      throw new Error('the service is still running');
    },
    stdout: launched.stdout,
    stderr: launched.stderr,
    stop: async (signal: NodeJS.Signals = 'SIGTERM') => {
      if (launched.exited() === undefined) launched.child.kill(signal);
      return launched.exit;
    },
  };
}

/** Polls `predicate` until it is true or the deadline passes. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
