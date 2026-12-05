/**
 * One service per machine.
 *
 * Before anything else is opened, a starting service asks the socket whether someone is
 * already serving this state directory. A live answer is a refusal; a socket file nobody
 * listens on is debris from a crash and is removed by the start. The lock file closes the
 * short window in which two starts could both see an absent socket, and a lock left by a
 * dead process is taken over.
 */
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { connect } from 'node:net';
import { serviceError, toNovaError } from '../core/errors.ts';
import type { StateLayout } from './home.ts';
import { STATE_FILE_MODE } from './permissions.ts';

export type SocketProbe =
  | { readonly state: 'live' }
  | { readonly state: 'absent' }
  | { readonly state: 'unreachable'; readonly cause: string };

export interface InstanceGuard {
  readonly pid: number;
  release(): void;
}

/** How long a connect may take before the socket counts as live. */
const PROBE_TIMEOUT_MS = 1_000;
/** Attempts to win the lock while another start is in flight. */
const LOCK_ATTEMPTS = 20;
const LOCK_RETRY_MS = 50;

/**
 * Asks the socket whether a service listens on it.
 *
 * An accepted connection means live. A missing file, or a file nobody listens on, means the
 * previous process is gone and the file is stale.
 */
export function probeSocket(socketPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<SocketProbe> {
  return new Promise((resolve) => {
    const socket = connect({ path: socketPath });
    let settled = false;

    const finish = (result: SocketProbe): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs, () => {
      // A listener that accepts but does not answer is still a running service.
      finish({ state: 'live' });
    });
    socket.once('connect', () => finish({ state: 'live' }));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const code = error.code ?? 'unknown';
      if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK' || code === 'EISDIR') {
        finish({ state: 'absent' });
        return;
      }
      finish({ state: 'unreachable', cause: `${code}: ${error.message}` });
    });
  });
}

/** Claims the state directory for this process, or refuses with exit code 5. */
export async function claimInstance(layout: StateLayout): Promise<InstanceGuard> {
  let holder: number | undefined;

  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    const probe = await probeSocket(layout.socket);
    if (probe.state === 'live') throw alreadyRunning(layout, holder);
    if (probe.state === 'unreachable') {
      throw serviceError(
        `The API socket ${layout.socket} exists but cannot be reached (${probe.cause}).`,
        `Remove it if no service is running: rm -f ${layout.socket}`,
      );
    }

    try {
      writeLock(layout.lock);
      return guardOf(layout);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw toNovaError(error);
    }

    holder = readLockPid(layout.lock);
    if (holder === undefined || !isAlive(holder)) {
      removeFile(layout.lock);
      continue;
    }
    if (holder === process.pid) throw alreadyRunning(layout, holder);
    await delay(LOCK_RETRY_MS);
  }

  throw alreadyRunning(layout, holder);
}

/** Message a second start sees; it names the running process when the lock does. */
function alreadyRunning(layout: StateLayout, holder: number | undefined): Error {
  const who = holder === undefined ? '' : ` (process ${holder})`;
  return serviceError(
    `The nova service is already running for ${layout.home}${who}.`,
    `It answers on ${layout.socket}. Stop it before starting another: one service per machine.`,
  );
}

function writeLock(lockPath: string): void {
  const fd = openSync(lockPath, 'wx', STATE_FILE_MODE);
  try {
    writeSync(fd, `${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
}

function readLockPid(lockPath: string): number | undefined {
  try {
    const text = readFileSync(lockPath, 'utf8').trim();
    if (!/^\d+$/.test(text)) return undefined;
    const pid = Number(text);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function guardOf(layout: StateLayout): InstanceGuard {
  let released = false;
  return {
    pid: process.pid,
    release: () => {
      if (released) return;
      released = true;
      if (readLockPid(layout.lock) === process.pid) removeFile(layout.lock);
    },
  };
}
