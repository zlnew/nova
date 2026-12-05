/**
 * Start, serve and stop.
 *
 * The order is fixed: permissions, the one-instance claim, the database, then the socket.
 * Nothing is bound before the state directory is proven safe and this process is proven
 * alone, so a refused start leaves the state directory exactly as it found it.
 */
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { refusedError, serviceError, toNovaError } from '../core/errors.ts';
import { BUILT_IN_DECISION_KINDS, createDecisionKinds, type DecisionKind } from '../decisions/kinds.ts';
import { decisionHandlers } from '../decisions/ops.ts';
import { passphraseHandlers } from '../ui/ops.ts';
import { openDatabase } from '../store/db.ts';
import type { ServiceContext, ServiceInfo } from './context.ts';
import { DEFAULT_SETTINGS, type ServiceSettings } from './settings.ts';
import { resolveStateLayout, type StateLayout } from './home.ts';
import { createApiServer } from './http.ts';
import { alreadyRunningError, claimInstance, inspectSocket, type InstanceGuard } from './instance.ts';
import { createServiceLogger, type ServiceLogger } from './log.ts';
import { createOpRegistry, type ServiceHandler } from './ops.ts';
import { ensureStateDirectory, formatMode, secureSocket, SOCKET_MODE } from './permissions.ts';
import { buildStatus } from './status.ts';
import { registryOpHandlers } from '../registry/ops.ts';
import { configOpHandlers } from '../config/ops.ts';

export interface StartServiceOptions {
  /** Defaults to the layout resolved from `env`. */
  readonly layout?: StateLayout;
  /** Version reported by `nova status` and `--version`. */
  readonly version: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly settings?: Partial<ServiceSettings>;
  /**
   * Decision kinds this service serves. Defaults to the ones this build ships; a test passes
   * its own so a kind that only tests need is never reachable from a normal start.
   */
  readonly decisionKinds?: readonly DecisionKind[] | undefined;
  /**
   * Extra operations. A later feature registers its handlers here instead of touching the
   * transport; `service.status` is always present.
   */
  readonly handlers?: Record<string, ServiceHandler>;
}

export interface RunningService {
  readonly layout: StateLayout;
  readonly info: ServiceInfo;
  readonly db: DatabaseSync;
  readonly server: Server;
  readonly log: ServiceLogger;
  /** Stops listening, closes the database, writes the log tail and releases the lock. */
  close(): Promise<void>;
}

export async function startService(options: StartServiceOptions): Promise<RunningService> {
  const layout = options.layout ?? resolveStateLayout({ env: options.env });
  const settings: ServiceSettings = { ...DEFAULT_SETTINGS, ...options.settings };

  ensureStateDirectory(layout.home);
  // Nothing else is written until the socket path is proven replaceable, so a refused start
  // leaves the state directory exactly as it found it.
  await assertSocketReplaceable(layout);

  const log = createServiceLogger(layout.logFile);
  let guard: InstanceGuard | undefined;
  let db: DatabaseSync | undefined;
  let server: Server | undefined;
  let bound = false;

  try {
    guard = claimInstance(layout);
    // Now that this process holds the lock, look at the path once more: another start may
    // have bound a socket in the window between the check above and the lock.
    await assertSocketReplaceable(layout);
    removeStaleSocket(layout.socket);

    db = openDatabase(layout.database);
    const info: ServiceInfo = {
      version: options.version,
      pid: process.pid,
      started_at: new Date().toISOString(),
      home: layout.home,
      socket: layout.socket,
      database: layout.database,
      log: layout.logFile,
      settings,
    };

    const context: ServiceContext = { db, log, info };
    const kinds = createDecisionKinds(options.decisionKinds ?? BUILT_IN_DECISION_KINDS);
    const ops = createOpRegistry({
      'service.status': (_request, ctx) => buildStatus(ctx.db, ctx.info),
      ...decisionHandlers(kinds),
      ...registryOpHandlers,
      ...configOpHandlers,
      ...passphraseHandlers(),
    });
    for (const [op, handler] of Object.entries(options.handlers ?? {})) ops.register(op, handler);

    server = createApiServer({ ops, context });
    await listen(server, layout.socket);
    bound = true;
    secureSocket(layout.socket);

    log.write({
      level: 'info',
      event: 'service.started',
      pid: info.pid,
      version: info.version,
      home: layout.home,
      socket: layout.socket,
    });

    const running = { layout, db, server, log, guard, pid: info.pid };
    let closing: Promise<void> | undefined;

    return {
      layout,
      info,
      db,
      server,
      log,
      close: () => (closing ??= stop(running)),
    };
  } catch (error) {
    if (server !== undefined) await closeServer(server);
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    // Only a socket this process bound may be removed: another service may own the path.
    if (bound) removeStaleSocket(layout.socket);
    log.close();
    guard?.release();
    throw toNovaError(error);
  }
}

/** Starts the service, keeps it in the foreground, and returns the process exit code. */
export async function runService(options: StartServiceOptions & { onStart?: (service: RunningService) => void }): Promise<number> {
  const service = await startService(options);
  options.onStart?.(service);
  const code = await waitForStopSignal();
  await service.close();
  return code;
}

interface ServiceParts {
  readonly layout: StateLayout;
  readonly db: DatabaseSync;
  readonly server: Server;
  readonly log: ServiceLogger;
  readonly guard: InstanceGuard;
  readonly pid: number;
}

async function stop(parts: ServiceParts): Promise<void> {
  if (parts.server.listening) await closeServer(parts.server);

  try {
    parts.db.close();
  } catch {
    // Already closed.
  }

  parts.log.write({ level: 'info', event: 'service.stopped', pid: parts.pid });
  parts.log.close();
  removeStaleSocket(parts.layout.socket);
  parts.guard.release();
}

export function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening);
      if (error.code === 'EADDRINUSE') {
        reject(
          serviceError(
            `The API socket ${socketPath} is in use by another process.`,
            'Stop the other service before starting this one.',
          ),
        );
        return;
      }
      reject(
        refusedError(
          `Cannot bind the API socket ${socketPath}: ${error.message}`,
          'Check that the state directory is writable and that its path is short enough for a socket.',
        ),
      );
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    // The path is bound inside this call. It must be born 0600: another start looking at it
    // before it is tightened would refuse it as a socket other users could have reached.
    const umask = process.umask(0o777 & ~SOCKET_MODE);
    try {
      server.listen({ path: socketPath });
    } finally {
      process.umask(umask);
    }
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/**
 * Refuses a start the socket path itself prohibits.
 *
 * A live listener means another service (exit 5). A path nobody listens on is debris: it is
 * replaceable only when it carries the socket mode, because a looser path may have let
 * another user talk to the service that left it behind.
 */
async function assertSocketReplaceable(layout: StateLayout): Promise<void> {
  const inspection = await inspectSocket(layout.socket);

  switch (inspection.state) {
    case 'absent':
      return;
    case 'live':
      throw alreadyRunningError(layout);
    case 'blocked':
      throw refusedError(
        `The API socket path ${layout.socket} cannot be bound: ${inspection.cause}.`,
        `Remove it and start the service again: rm -rf ${layout.socket}`,
      );
    case 'stale':
      if (inspection.mode !== SOCKET_MODE) {
        throw refusedError(
          `The API socket ${layout.socket} has mode ${formatMode(inspection.mode)} and nobody answers on it; nova needs ${formatMode(SOCKET_MODE)}.`,
          `Run "chmod 600 ${layout.socket}" and start again, or remove it if no service is running: rm -f ${layout.socket}`,
        );
      }
  }
}

/** Clears a socket path nobody listens on; the caller already proved it replaceable. */
function removeStaleSocket(socketPath: string): void {
  try {
    if (existsSync(socketPath)) unlinkSync(socketPath);
  } catch {
    // Already gone, or owned by someone else.
  }
}

function waitForStopSignal(): Promise<number> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
      resolve(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}
