import { request } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKind, type DecisionKinds, type DecisionValues } from '../../src/decisions/kinds.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import { openDatabase } from '../../src/store/db.ts';
import { startUiListener, type UiListener } from '../../src/ui/listener.ts';
import { PASSPHRASE_SUBJECT, passphraseResetKind, setPassphrase } from '../../src/ui/passphrase.ts';
import { probeKind } from '../decisions/probe.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';

/** The passphrase every sandbox is set up with. */
export const PASSPHRASE = 'correct horse battery staple';

/** One HTTP answer from the UI listener, as a test reads it. */
export interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
}

/** Headers a browser sends for a form post from the UI's own page. */
export function sameOrigin(port: number, overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    host: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
  };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete headers[name];
    else headers[name] = value;
  }
  return headers;
}

/** Sends one request to a loopback port, or to another local address, to see who answers. */
export function send(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host: options.host ?? '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        agent: false,
        headers: options.headers ?? {},
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    call.on('error', reject);
    call.end(options.body ?? '');
  });
}

export interface UiSandbox {
  readonly db: DatabaseSync;
  readonly kinds: DecisionKinds;
  readonly context: ServiceContext;
  readonly listener: UiListener;
  readonly port: number;
  /** The clock the listener reads; tests move it. */
  now(): Date;
  advance(ms: number): void;
  /** Issues a challenge against the same database the listener serves. */
  prepare(kind: string, subject: string, input?: DecisionValues): PreparedChallenge;
  get(path: string, headers?: Record<string, string | undefined>): Promise<Answer>;
  post(path: string, form: Record<string, string>, headers?: Record<string, string | undefined>): Promise<Answer>;
  dispose(): Promise<void>;
}

export interface SandboxOptions {
  /** Extra decision kinds this sandbox serves; the passphrase reset is always served. */
  readonly kinds?: readonly DecisionKind[];
  /**
   * The state directory the pages read approved bytes from. A test that seeds reports and
   * approved configs passes a temporary one; the default is the placeholder path tests use.
   */
  readonly home?: string | undefined;
  /** The clock the sandbox starts at. */
  readonly now?: Date | undefined;
  /** An existing service context, when the pages must read a store another fixture wrote. */
  readonly context?: ServiceContext | undefined;
  /** Origins allowed besides the UI's own, as `--allow-origin` gives them (FR-804.5). */
  readonly allowedOrigins?: readonly string[] | undefined;
}

/**
 * A UI listener on an ephemeral loopback port, an in-memory database, and a clock a test
 * moves. Nothing here touches the real state directory.
 */
export async function uiSandbox(options: SandboxOptions = {}): Promise<UiSandbox> {
  const db = options.context?.db ?? openDatabase(':memory:');
  const kinds = createDecisionKinds([probeKind(), passphraseResetKind, ...(options.kinds ?? [])]);
  const clock = { now: options.now ?? new Date('2026-12-05T09:00:00.000Z') };
  const context: ServiceContext = options.context ?? {
    db,
    log: memoryLogger(),
    info: serviceInfo(options.home === undefined ? {} : { home: options.home }),
  };

  // A caller that supplies a context owns its passphrase and its store; its disposer closes both.
  if (options.context === undefined) setPassphrase(db, { next: PASSPHRASE, now: clock.now });

  const listener = await startUiListener({ context, kinds, port: 0, now: () => clock.now, allowedOrigins: options.allowedOrigins });

  return {
    db,
    kinds,
    context,
    listener,
    port: listener.port,
    now: () => clock.now,
    advance: (ms) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    prepare: (kind, subject, input) =>
      prepareDecision(kinds, db, { kind, subject, input, now: clock.now }),
    get: (path, headers) => send(listener.port, path, { headers: sameOrigin(listener.port, headers) }),
    post: (path, form, headers) =>
      send(listener.port, path, {
        method: 'POST',
        headers: {
          ...sameOrigin(listener.port, headers),
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(form).toString(),
      }),
    dispose: async () => {
      await listener.close();
      if (options.context === undefined) db.close();
    },
  };
}

/** The passphrase subject a reset decision is prepared for. */
export const RESET_SUBJECT = PASSPHRASE_SUBJECT;

/** Counts rows of one table in the sandbox's database. */
export function countRows(db: DatabaseSync, table: 'decisions' | 'challenges' | 'owner_secret'): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}

/** A non-loopback IPv4 address of this host, or undefined when it has none. */
export function nonLoopbackAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family !== 'IPv4' && String(entry.family) !== '4') continue;
      if (entry.address.startsWith('127.')) continue;
      return entry.address;
    }
  }
  return undefined;
}
