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
import { closeSync, existsSync, futimesSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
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
      const mine = `${String(process.pid)} ${label}\n`;
      writeSync(handle, mine);
      // Touched while held, so only a lock whose holder is gone ever looks stale.
      const beat = setInterval(() => {
        const now = new Date();
        try {
          futimesSync(handle, now, now);
        } catch {
          // The release closed it between two beats.
        }
      }, 30_000);
      beat.unref();
      return {
        release: () => {
          clearInterval(beat);
          try {
            closeSync(handle);
          } finally {
            try {
              // A lock taken over from us belongs to its new holder and stays.
              if (readFileSync(path, 'utf8') === mine) unlinkSync(path);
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
 * Waits until the machine has nothing else to do, so the bench measures the command.
 *
 * A test run starts as many files at once as the machine has cores, and a bench that measured
 * beside them would report the contention instead of the command. Two readings decide it: the
 * share of the one-second window in which the whole machine was idle, and how much processor the
 * other files of this run took in it. A file waiting on a service takes nothing, so it does not
 * hold the bench up — which is why this asks about load and not about who is still running.
 *
 * The wait is bounded: a run that is busy for longer than the deadline is measured anyway, and
 * what the machine was doing then is reported beside the numbers. Off Linux there is no `/proc`
 * to ask, and the wait is skipped.
 */
export async function waitForIdleMachine(
  label: string,
  options: { readonly maxWaitMs?: number | undefined } = {},
): Promise<string> {
  if (process.platform !== 'linux') return `${label}: the machine was not read (no /proc on this platform)`;
  const deadline = Date.now() + (options.maxWaitMs ?? 5 * 60 * 1000);
  const from = Date.now();
  for (;;) {
    const others = otherFilesOf(process.ppid);
    const before = new Map<number, number>();
    for (const pid of others) {
      const used = cpuSecondsOf(pid);
      if (used !== undefined) before.set(pid, used);
    }
    const machineBefore = machineCpu();
    await sleep(1_000);
    const machineAfter = machineCpu();
    let othersCpu = 0;
    for (const [pid, used] of before) {
      const now = cpuSecondsOf(pid);
      if (now !== undefined) othersCpu += Math.max(0, now - used);
    }
    const total = machineAfter.total - machineBefore.total;
    const idle = total <= 0 ? 1 : (machineAfter.idle - machineBefore.idle) / total;
    const waited = Date.now() - from;
    if (idle >= 0.6 && othersCpu <= 0.05) {
      return `${label}: measured with the machine ${String(Math.round(idle * 100))}% idle (waited ${String(waited)} ms)`;
    }
    if (Date.now() > deadline) {
      return `${label}: measured while the machine was ${String(Math.round(idle * 100))}% idle and other files used ${othersCpu.toFixed(2)} s of it in the second before`;
    }
  }
}

/** The test files of this run that are not benches: those are the ones that measure beside one. */
function otherFilesOf(runner: number): number[] {
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    if (parentOf(pid) !== runner) continue;
    if (isBenchFile(pid)) continue;
    found.push(pid);
  }
  return found;
}

function parentOf(pid: number): number | undefined {
  const stat = readStat(pid);
  if (stat === undefined) return undefined;
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}

/** True for a process of one of the bench files, which wait for the lock rather than work. */
function isBenchFile(pid: number): boolean {
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').includes('test/bench/');
  } catch {
    return false;
  }
}

function readStat(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  } catch {
    return undefined;
  }
}

/** Processor seconds a process and every child it has waited for have used, ever. */
function cpuSecondsOf(pid: number): number | undefined {
  const stat = readStat(pid);
  if (stat === undefined) return undefined;
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks =
    Number(fields[11] ?? 0) + Number(fields[12] ?? 0) + Number(fields[13] ?? 0) + Number(fields[14] ?? 0);
  return ticks / clockTicksPerSecond();
}

/** The machine's processor totals, as `/proc/stat` sums them: busy and idle since boot. */
function machineCpu(): { readonly total: number; readonly idle: number } {
  try {
    const line = readFileSync('/proc/stat', 'utf8').split('\n')[0] ?? '';
    const values = line.trim().split(/\s+/).slice(1).map(Number);
    return {
      total: values.reduce((sum, value) => sum + value, 0),
      idle: (values[3] ?? 0) + (values[4] ?? 0),
    };
  } catch {
    return { total: 0, idle: 0 };
  }
}

let ticksPerSecond: number | undefined;

function clockTicksPerSecond(): number {
  if (ticksPerSecond !== undefined) return ticksPerSecond;
  try {
    const out = execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim();
    const value = Number.parseInt(out, 10);
    ticksPerSecond = Number.isFinite(value) && value > 0 ? value : 100;
  } catch {
    ticksPerSecond = 100;
  }
  return ticksPerSecond;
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
