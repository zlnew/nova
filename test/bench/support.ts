/**
 * What every bench file needs: the gate, the machine a number was measured on, the spread around
 * it, and the one-at-a-time rule that keeps two benches from sharing a CPU.
 *
 * A bench measures a real process on a real machine. Reading one number twice is not evidence, so
 * every result here is reported with its budget, its sample count and the spread, and the machine
 * is recorded beside it: a result from another machine is informative only.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { openSync, closeSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { cpus, freemem, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

/**
 * Refuses to measure a build when the sources are what the criterion is about.
 *
 * `bin/nova.js` runs `dist/` when a checkout has one, and a build left behind by an earlier step
 * is code nobody is verifying any more. Every bench deletes it before it starts, so the number is
 * about the sources the same run linted, type checked and tested.
 */
export function assertSourcesEntry(): void {
  const built = new URL('../../dist/cli/index.js', import.meta.url);
  if (existsSync(built)) {
    throw new Error(
      `the build at ${built.pathname} exists: delete dist/ so the bench measures the sources the rest of the suite runs`,
    );
  }
}

/**
 * The bench tier runs only when it is asked for.
 *
 * A file that registers no test at all without the variable keeps `npm test` as fast as it was,
 * and a skipped test that cites a criterion would read as "not run" instead.
 */
export function benchEnabled(): boolean {
  return process.env['NOVA_BENCH'] === '1';
}

/** The machine a result belongs to, as the verification plan records it. */
export interface MachineRecord {
  readonly cpu: string;
  readonly cores: number;
  readonly memory_gib: number;
  readonly node: string;
  readonly git: string;
  readonly platform: string;
}

function gitVersion(): string {
  try {
    return execFileSync('git', ['--version'], { encoding: 'utf8' }).trim().replace(/^git version\s*/, '');
  } catch {
    return 'unknown';
  }
}

/** The machine this run is on, read once. */
export function machine(): MachineRecord {
  const info = cpus()[0];
  return {
    cpu: info?.model ?? 'unknown',
    cores: cpus().length,
    memory_gib: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    node: process.versions.node,
    git: gitVersion(),
    platform: `${process.platform} ${process.arch}`,
  };
}

/** How far apart the samples were: enough to see a budget met on every one of them or not. */
export interface Spread {
  readonly samples: number;
  readonly min: number;
  readonly median: number;
  readonly p95: number;
  readonly max: number;
  readonly mean: number;
}

/** Nearest-rank percentile, so p95 is a number that was really observed. */
function percentile(sorted: readonly number[], fraction: number): number {
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1] as number;
}

export function spreadOf(samples: readonly number[]): Spread {
  if (samples.length === 0) throw new Error('a spread needs at least one sample');
  const sorted = [...samples].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    samples: sorted.length,
    min: sorted[0] as number,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1] as number,
    mean: Math.round((total / sorted.length) * 10) / 10,
  };
}

/** One measured thing: what it was, what it may take, and what it did. */
export interface Measured {
  readonly name: string;
  readonly budget: number;
  readonly unit: 'ms' | 'MB' | 'percent';
  readonly spread: Spread;
}

/** One line a reader can check against the criterion, with the spread beside it. */
export function line(result: Measured): string {
  const { spread } = result;
  const unit = result.unit === 'ms' ? ' ms' : result.unit === 'MB' ? ' MB' : '%';
  const value = result.unit === 'ms' ? `${round(spread.p95)}${unit}` : `${spread.p95}${unit}`;
  return [
    `${result.name}: p95 ${value} (budget ${result.budget}${unit}), `,
    `min ${spread.min}${unit}, median ${spread.median}${unit}, max ${spread.max}${unit}, `,
    `mean ${spread.mean}${unit}, n=${spread.samples}`,
  ].join('');
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** The machine, printed once per bench file so a later reader knows where the numbers come from. */
export function machineLine(record: MachineRecord): string {
  return [
    `machine: ${record.cpu} (${record.cores} threads), ${record.memory_gib} GiB RAM, `,
    `${record.platform}, Node ${record.node}, git ${record.git}`,
  ].join('');
}

/** A lock this process holds, and the only way to give it back. */
export interface BenchGate {
  release(): void;
}

/**
 * Takes the bench lock, waiting for whoever holds it, and answers the handle that frees it.
 *
 * `node --test` runs the files of a run side by side, which is exactly what a timing bench cannot
 * afford: a second service, a second clone and a second set of samples on the same cores would
 * land in every number here. The lock is a file created exclusively in the system temporary
 * directory and removed when the measurement is over; a lock older than the longest bench was
 * left behind by a killed run and is taken over.
 */
export async function acquireBenchLock(label: string): Promise<BenchGate> {
  const path = join(tmpdir(), `nova-bench-${safeName(label)}.lock`);
  // Every bench file takes the same lock: the point is that no two of them measure at once.
  // Longer than the longest bench (ten minutes of idle footprint) and shorter than anyone's
  // patience: a killed run must not lock the next one out for an hour.
  const staleMs = 20 * 60 * 1000;
  for (;;) {
    try {
      const handle = openSync(path, 'wx');
      writeSync(handle, `${String(process.pid)} ${label}\n`);
      return {
        release: () => {
          try {
            closeSync(handle);
          } finally {
            try {
              unlinkSync(path);
            } catch {
              // Already gone: a takeover of a lock thought stale freed it.
            }
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (isStale(path, staleMs)) {
        try {
          unlinkSync(path);
        } catch {
          // Another bench took it over; wait for it as usual.
        }
        continue;
      }
      await sleep(250);
    }
  }
}

/**
 * Waits until the other files of this test run are done, so the machine belongs to the bench.
 *
 * `node --test` starts as many files at once as the machine has cores, and a bench that measured
 * beside twelve of them would report the contention, not the command. Each test file is a child
 * of the runner, so the files still running are the runner's other children; the ones that are
 * only waiting for the bench lock are left out, because they are doing nothing.
 *
 * Off Linux there is no `/proc` to ask, and the wait is skipped: the numbers then carry whatever
 * else the machine was doing.
 */
export async function waitForQuiet(label: string, timeoutMs = 45 * 60 * 1000): Promise<void> {
  if (process.platform !== 'linux') return;
  const runner = process.ppid;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const busy = siblingsOf(runner).filter((pid) => !isWaitingPid(pid));
    if (busy.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`${label}: ${String(busy.length)} other test files were still running after ${String(timeoutMs)} ms`);
    }
    await sleep(200);
  }
}

/** The other files of this run: the children of the runner that are not this process. */
function siblingsOf(runner: number): number[] {
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    if (parentOf(pid) === runner) found.push(pid);
  }
  return found;
}

function parentOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[1]);
  } catch {
    return undefined;
  }
}

/** True for a process that is only waiting for the bench lock, and so is not using the machine. */
function isWaitingPid(pid: number): boolean {
  try {
    const cmdline = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8');
    return cmdline.includes('/test/bench/') || cmdline.includes('test/bench/');
  } catch {
    return false;
  }
}

function isStale(path: string, staleMs: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function safeName(label: string): string {
  return label.replaceAll(/[^A-Za-z0-9_.-]/g, '-');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** One CLI invocation, timed from the spawn to the exit the caller asked for. */
export interface TimedCli {
  readonly ms: number;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs the installed executable, the way a person and an agent reach the service.
 *
 * `bin/nova.js` is the entry point an install puts on `PATH`: it imports the sources when the
 * checkout has no build, so a number from it includes what every other call pays — starting a
 * Node process, resolving the state directory, and one call over the socket.
 */
export function runCliTimed(
  home: string,
  entry: string,
  args: readonly string[],
  options: { readonly env?: Record<string, string> | undefined; readonly cwd?: string | undefined } = {},
): Promise<TimedCli> {
  const started = process.hrtime.bigint();
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: options.cwd ?? home,
    env: {
      PATH: process.env['PATH'],
      HOME: join(home, '..', 'owner-home'),
      TMPDIR: process.env['TMPDIR'] ?? tmpdir(),
      LANG: 'C',
      NOVA_HOME: home,
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      resolve({ ms, code, stdout, stderr });
    });
  });
}

/** A service started as a child process, with the web UI bound and its port read from its output. */
export interface BenchService {
  readonly child: ChildProcess;
  readonly port: number;
  readonly socket: string;
  stdout(): string;
  stderr(): string;
  /** One millisecond-timed HTTP GET against the UI listener. */
  get(path: string): Promise<{ readonly status: number; readonly bytes: number; readonly ms: number }>;
  /** Stops the service and answers its exit code. */
  stop(): Promise<number | null>;
}

/** The line `nova serve` prints once the UI listener is bound. */
const UI_LINE = /the web UI is at http:\/\/127\.0\.0\.1:(\d+)\//;

/**
 * Starts `nova serve` on a free UI port and answers once both listeners are up.
 *
 * Notifications are always off: a bench never rings a desktop.
 */
export function startBenchService(
  home: string,
  entry: string,
  options: {
    readonly env?: Record<string, string> | undefined;
    readonly args?: readonly string[] | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<BenchService> {
  const args = options.args ?? [];
  const child = spawn(
    process.execPath,
    [entry, 'serve', '--ui-port', '0', '--no-notify', ...args],
    {
      cwd: home,
      env: {
        PATH: process.env['PATH'],
        HOME: join(home, '..', 'owner-home'),
        TMPDIR: process.env['TMPDIR'] ?? tmpdir(),
        LANG: 'C',
        NOVA_HOME: home,
        ...options.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', (code) => resolve(code));
  });
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  return new Promise((resolve, reject) => {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    const timer = setInterval(() => {
      const match = UI_LINE.exec(stdout);
      if (match !== null) {
        clearInterval(timer);
        const port = Number(match[1]);
        resolve({
          child,
          port,
          socket: join(home, 'nova.sock'),
          stdout: () => stdout,
          stderr: () => stderr,
          get: (path) => timedGet(port, path),
          stop: async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            return exited;
          },
        });
        return;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        clearInterval(timer);
        reject(new Error(`nova serve exited before the UI was up\n${stderr}`));
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        child.kill('SIGKILL');
        reject(new Error(`nova serve did not bind the UI within the deadline\nstdout: ${stdout}\nstderr: ${stderr}`));
      }
    }, 25);
  });
}

function timedGet(port: number, path: string): Promise<{ status: number; bytes: number; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const call = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', agent: false, headers: { host: `127.0.0.1:${port}` } },
      (response) => {
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        response.on('end', () => {
          const ms = Number(process.hrtime.bigint() - started) / 1e6;
          resolve({ status: response.statusCode ?? 0, bytes, ms });
        });
      },
    );
    call.on('error', reject);
    call.end();
  });
}

/**
 * The state directory a service will accept: created 0700, before anything opens a file in it.
 *
 * The service refuses a state directory another account could read, and a database opened in a
 * directory that does not exist yet would create it with the umask's mode.
 */
export function stateHome(root: string): string {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

/** Free memory, so a footprint number can say what the machine had left. */
export function freeGiB(): number {
  return Math.round((freemem() / 1024 ** 3) * 10) / 10;
}
