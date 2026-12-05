/**
 * The UI listener: plain HTTP on the loopback address, server-rendered pages, no frontend.
 *
 * It binds `127.0.0.1` and nothing else, so no other machine and no other local address can
 * reach it (FR-804.1, NFR-01.1). Every request carries the `Host` of this listener; a decision
 * posted to it is checked for a same-origin `Origin` (NFR-03.3), the per-page token, and the
 * passphrase (FR-804.3) before anything is written.
 *
 * Only the decision form exists so far: `/decide/<challenge>`. The views that lead to it are
 * built on top of this listener, not inside it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { decisionRefusedError, refusedError, toNovaError, usageError, type NovaError } from '../core/errors.ts';
import { readChallenge } from '../decisions/challenge.ts';
import type { DecisionKinds } from '../decisions/kinds.ts';
import { envOf } from '../decisions/ops.ts';
import type { ServiceContext } from '../service/context.ts';
import { submitUiDecision } from './decide.ts';
import { assertOwnHost, assertSameOriginDecision, UI_HOST, uiOrigin } from './origin.ts';
import { decisionPage, donePage, noticePage } from './pages.ts';

/** Largest form the listener reads; a decision form is a token, a passphrase and a note. */
export const MAX_FORM_BYTES = 8 * 1024;

/** The one page this listener serves: the form of one challenge. */
const DECIDE_PATH = /^\/decide\/([A-Za-z0-9_-]{1,64})$/;

const HTML_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export interface UiListenerOptions {
  readonly context: ServiceContext;
  readonly kinds: DecisionKinds;
  /** Port to ask for; 0 asks the system for a free one. */
  readonly port: number;
  /** Clock; defaults to now. Tests pass a controllable one. */
  readonly now?: (() => Date) | undefined;
}

export interface UiListener {
  readonly server: Server;
  /** The port actually bound. */
  readonly port: number;
  /** `http://127.0.0.1:<port>`, the only origin its decisions come from. */
  readonly origin: string;
  close(): Promise<void>;
}

/**
 * Binds the listener and returns it. Nothing is served before the bind succeeds, so a refused
 * port leaves no half-open UI behind.
 */
export async function startUiListener(options: UiListenerOptions): Promise<UiListener> {
  const readClock = options.now ?? ((): Date => new Date());
  let port = options.port;

  const server = createServer((request, response) => {
    void handle(options, readClock, port, request, response);
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  // The port is read inside the listening callback, so no request can arrive while it is
  // still the one that was asked for.
  await listen(server, port, (bound) => {
    port = bound;
  });

  return {
    server,
    port,
    origin: uiOrigin(port),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function listen(server: Server, asked: number, onBound: (port: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening);
      reject(
        refusedError(
          error.code === 'EADDRINUSE'
            ? `The UI port ${asked} is already in use.`
            : `Cannot bind the UI on ${UI_HOST}:${asked}: ${error.message}`,
          'Stop whatever holds that port, or start nova with another --ui-port.',
        ),
      );
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(refusedError(`The UI listener bound ${String(address)} instead of a TCP port.`, 'Check how the service was started.'));
        return;
      }
      onBound(address.port);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    // The host argument is the whole point: the wildcard would answer on every interface.
    server.listen({ host: UI_HOST, port: asked });
  });
}

async function handle(
  options: UiListenerOptions,
  readClock: () => Date,
  port: number,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    assertOwnHost(request.headers, port);

    const path = pathOf(request);
    const match = DECIDE_PATH.exec(path);
    if (match === null) {
      sendHtml(response, 404, noticePage({ title: 'Not found', message: `${path} is not a page this UI serves.` }));
      return;
    }
    const token = match[1] as string;

    if (request.method === 'GET' || request.method === 'HEAD') {
      const challenge = readChallenge(options.context.db, token);
      if (challenge === undefined) {
        sendHtml(
          response,
          404,
          noticePage({
            title: 'No such decision',
            message: `No challenge ${token} was issued.`,
            hint: 'Open the decision from the "needs your decision" list; a challenge id is issued there.',
          }),
        );
        return;
      }
      const now = readClock();
      const spent = challenge.used_at !== null
        ? 'This decision was already recorded.'
        : Date.parse(challenge.expires_at) < now.getTime()
          ? `This challenge expired at ${challenge.expires_at}.`
          : undefined;
      if (spent !== undefined) {
        sendHtml(response, 410, noticePage({ title: 'This decision is closed', message: spent, hint: 'Prepare the decision again to get a new challenge.' }));
        return;
      }
      sendHtml(
        response,
        200,
        decisionPage({ shown: challenge.shown, digest: challenge.digest, expiresAt: challenge.expires_at, token }),
      );
      return;
    }

    if (request.method === 'POST') {
      assertSameOriginDecision(request.headers, port);
      const form = await readForm(request);
      const posted = form.get('challenge_id') ?? '';
      if (posted !== token) {
        throw decisionRefusedError(
          posted === '' ? 'This form carries no decision token.' : 'This form carries the token of another decision.',
          'Decide from the page the UI served; the token is the challenge it was rendered for.',
        );
      }

      const now = readClock();
      const note = (form.get('note') ?? '').trim();
      const committed = submitUiDecision(
        { db: options.context.db, kinds: options.kinds, log: options.context.log, env: envOf(options.context) },
        { token, passphrase: form.get('passphrase') ?? '', note: note === '' ? undefined : note, now },
      );
      options.context.log.write({
        level: 'info',
        event: 'ui.decision',
        kind: committed.kind,
        subject: committed.subject,
        digest: committed.digest,
      });
      sendHtml(
        response,
        200,
        donePage({ kind: committed.kind, subject: committed.subject, digest: committed.digest, at: committed.at }),
      );
      return;
    }

    sendHtml(response, 405, noticePage({ title: 'Method not allowed', message: `${request.method ?? 'That method'} is not served here.` }));
  } catch (error) {
    fail(options, response, error);
  }
}

/** The path of the request, without its query. */
function pathOf(request: IncomingMessage): string {
  const url = request.url ?? '/';
  const question = url.indexOf('?');
  return question === -1 ? url : url.slice(0, question);
}

/** The form of a decision post, refusing anything that is not one. */
async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  const type = request.headers['content-type'] ?? '';
  if (!String(type).startsWith('application/x-www-form-urlencoded')) {
    throw usageError('A decision is posted as an HTML form.', 'Send the form with content-type application/x-www-form-urlencoded.');
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_FORM_BYTES) {
      throw usageError(`The decision form is larger than ${MAX_FORM_BYTES} bytes.`, 'Send a shorter note.');
    }
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** Answers with the page a failure deserves, and records what was refused. */
function fail(options: UiListenerOptions, response: ServerResponse, error: unknown): void {
  const failure: NovaError = toNovaError(error);
  const status = statusOf(failure);
  options.context.log.write({
    level: status >= 500 ? 'error' : 'warn',
    event: 'ui.refused',
    code: failure.code,
    message: failure.message,
  });
  sendHtml(
    response,
    status,
    noticePage({
      title: titleOf(status),
      message: failure.message,
      hint: failure.hint,
    }),
  );
}

function statusOf(failure: NovaError): number {
  switch (failure.code) {
    case 'USAGE':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'REFUSED':
    case 'CONFLICT':
    case 'DECISION_REFUSED':
      return 403;
    case 'SERVICE':
      return 503;
    default:
      return 500;
  }
}

function titleOf(status: number): string {
  if (status === 400) return 'That request could not be read';
  if (status === 404) return 'Not found';
  if (status === 403) return 'Refused';
  if (status === 405) return 'Method not allowed';
  if (status === 503) return 'The service is not ready';
  return 'Something went wrong';
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  if (response.writableEnded) return;
  const body = Buffer.from(html, 'utf8');
  response.writeHead(status, {
    ...HTML_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
  });
  response.end(body);
}
