/**
 * One service per machine.
 *
 * The lock is the operating system's, not a pid written to a file: `$NOVA_HOME/nova.lock` is a
 * small SQLite database a write transaction is held on for the life of the service. The
 * kernel releases it when the process ends, however it ends, so a crash never leaves a lock
 * that blocks the next start and a stale file cannot be mistaken for a running service. The
 * file itself stays on disk forever; only the lock lives and dies with the process.
 *
 * Before the lock, a starting service asks the socket whether someone already serves this
 * state directory, so a running service is reported as running rather than as a locked file.
 */
import { statSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { refusedError, serviceError } from '../core/errors.ts';
import type { StateLayout } from './home.ts';

/** What the API socket path holds right now. */
export type SocketInspection =
  | { readonly state: 'absent' }
  /** A process accepts connections on it. */
  | { readonly state: 'live' }
  /** A path nobody listens on, with the mode it carries. */
  | { readonly state: 'stale'; readonly mode: number }
  /** Something that cannot be a socket sits on the path. */
  | { readonly state: 'blocked'; readonly cause: string };

/** What an inspection without a live service looks like. */
export type SocketProbe =
  | { readonly state: 'live' }
  | { readonly state: 'absent' }
  | { readonly state: 'unreachable'; readonly cause: string };

export interface InstanceGuard {
  /** Releases the OS lock; the process must not serve anything after this. */
  release(): void;
}

/** How long a connect may take before the socket counts as live. */
const PROBE_TIMEOUT_MS = 1_000;

const SQLITE_BUSY = 5;
const SQLITE_NOT_A_DATABASE = 26;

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

/** Probes the socket and, when nobody answers, reads what the path is and its mode. */
export async function inspectSocket(socketPath: string): Promise<SocketInspection> {
  const probe = await probeSocket(socketPath);
  if (probe.state === 'live') return { state: 'live' };
  if (probe.state === 'unreachable') return { state: 'blocked', cause: probe.cause };

  let stat;
  try {
    stat = statSync(socketPath);
  } catch {
    return { state: 'absent' };
  }

  if (stat.isDirectory()) return { state: 'blocked', cause: 'it is a directory' };
  return { state: 'stale', mode: stat.mode & 0o7777 };
}

/**
 * Takes the state directory for this process, or refuses with exit code 5.
 *
 * A second start fails immediately: the write lock cannot be taken while another connection
 * holds it, whether that service is serving or still starting.
 */
export function claimInstance(layout: StateLayout): InstanceGuard {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(layout.lock);
      db.exec('PRAGMA busy_timeout = 0;');
      // IMMEDIATE, not EXCLUSIVE: EXCLUSIVE needs no other reader, so two starts that take it
      // at the same moment both fail. The write lock is exclusive among writers and taken at
      // once, and it is held until the connection closes.
      db.exec('BEGIN IMMEDIATE;');
      return guardOf(db);
    } catch (error) {
      try {
        db?.close();
      } catch {
        // Never opened.
      }

      const sqlite = error as { errcode?: number; message?: string };
      if (sqlite.errcode === SQLITE_BUSY) throw alreadyRunningError(layout);
      if (sqlite.errcode === SQLITE_NOT_A_DATABASE && attempt === 0) {
        // Debris, not a lock: nothing can be holding what is not a database.
        removeFile(layout.lock);
        continue;
      }
      throw refusedError(
        `Cannot lock the state directory with ${layout.lock}: ${sqlite.message ?? String(error)}`,
        `Check that ${layout.home} is writable, or remove ${layout.lock} and start again.`,
      );
    }
  }

  throw serviceError(`Cannot lock ${layout.lock}.`, `Check ${layout.home} and start again.`);
}

/** The message a second start sees. */
export function alreadyRunningError(layout: StateLayout): Error {
  return serviceError(
    `The nova service is already running for ${layout.home}.`,
    `Stop it before starting another: one service per machine. Its socket is ${layout.socket}.`,
  );
}

function guardOf(db: DatabaseSync): InstanceGuard {
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction is already gone with the connection.
      }
      try {
        db.close();
      } catch {
        // Already closed.
      }
    },
  };
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
