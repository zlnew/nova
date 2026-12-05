import { request, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceContext, ServiceInfo } from '../../src/service/context.ts';
import type { ServiceLogEntry, ServiceLogger } from '../../src/service/log.ts';
import { openDatabase } from '../../src/store/db.ts';

/** A service identity for tests: real paths are not needed by the transport. */
export function serviceInfo(overrides: Partial<ServiceInfo> = {}): ServiceInfo {
  return {
    version: '9.9.9',
    pid: process.pid,
    started_at: '2026-12-05T00:00:00.000Z',
    home: '/state/nova',
    socket: '/state/nova/nova.sock',
    database: '/state/nova/nova.db',
    log: '/state/nova/log/service.log',
    settings: { ui_port: 7477, parallel: 2, notify: true },
    ...overrides,
  };
}

/** Logger that keeps every entry in memory instead of touching the disk. */
export interface MemoryLogger extends ServiceLogger {
  readonly entries: ServiceLogEntry[];
}

export function memoryLogger(): MemoryLogger {
  const entries: ServiceLogEntry[] = [];
  return {
    path: '/state/nova/log/service.log',
    entries,
    write: (entry) => {
      entries.push(entry);
    },
    close: () => {},
  };
}

export interface TestContext {
  context: ServiceContext;
  close(): void;
}

/** Minimal context for transport tests: an in-memory database and an in-memory log. */
export function testContext(): TestContext {
  const db = openDatabase(':memory:');
  return {
    context: { db, log: memoryLogger(), info: serviceInfo() },
    close: () => db.close(),
  };
}

/** Listens on a Unix socket inside a fresh temporary directory. */
export async function listenOnSocket(server: Server): Promise<{ socket: string; dispose(): void }> {
  const dir = mkdtempSync(join(tmpdir(), 'nova-api-'));
  const socket = join(dir, 'api.sock');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: socket }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return {
    socket,
    dispose: () => {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  raw: string;
  json: unknown;
}

/** Sends one raw HTTP request over a Unix socket, without the CLI in between. */
export function rawRequest(
  socket: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: socket, path, method: options.method ?? 'POST', headers: options.headers ?? {}, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(raw);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, json });
        });
      },
    );
    req.on('error', reject);
    req.end(options.body ?? '');
  });
}

export const CLIENT_HEADERS = {
  'x-nova-client': 'cli',
  'x-nova-version': '9.9.9',
  'content-type': 'application/json',
};
