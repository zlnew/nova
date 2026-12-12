/**
 * The UI listener: plain HTTP on the loopback address, server-rendered pages, no frontend.
 *
 * It binds `127.0.0.1` and nothing else, so no other machine and no other local address can
 * reach it (FR-804.1, NFR-01.1). Every request carries the `Host` of this listener; a decision
 * posted to it is checked for a same-origin `Origin` (NFR-03.3), the per-page token, and the
 * passphrase (FR-804.3) before anything is written.
 *
 * Only the pages of the five views exist, plus the decision form: `/decisions`, `/workspaces`,
 * `/projects/<slug>`, `/tasks`, `/tasks/<key>`, `/reports`, `/reports/<id>` and `/decide/<token>`.
 * The root path is the way in: it answers with a redirect to `/decisions`.
 * Each view reads the store through the same reads the command line uses; the one route that
 * changes anything is the decision form, and it is the only one that takes a post.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { decisionRefusedError, refusedError, toNovaError, usageError, type NovaError } from '../core/errors.ts';
import { prepareDecision, readChallenge } from '../decisions/challenge.ts';
import { startableKindOf } from '../decisions/forms.ts';
import type { DecisionKinds, DecisionValues } from '../decisions/kinds.ts';
import { envOf } from '../decisions/ops.ts';
import { adoptSubject, openSubject } from '../nontask/manage.ts';
import { adoptablePull, openBranchesFor } from '../nontask/ops.ts';
import type { ServiceContext } from '../service/context.ts';
import { submitUiDecision } from './decide.ts';
import { iconAt, manifestJson, MANIFEST_PATH } from './pwa.ts';
import { assertOwnHost, assertSameOriginDecision, NO_ALLOWANCE, parseAllowedOrigins, UI_HOST, uiOrigin, type UiAllowance } from './origin.ts';
import { decisionPage, donePage, noticePage } from './pages.ts';
import { decisionsPage, projectPage, reportPage, reportsPage, taskPage, tasksPage, workspacesPage } from './views.ts';

/** Largest form the listener reads; a decision form is a token, a passphrase and a note. */
export const MAX_FORM_BYTES = 8 * 1024;

/** The one page that changes something: the form of one challenge. */
const DECIDE_PATH = /^\/decide\/([A-Za-z0-9_-]{1,64})$/;

/** The route that starts a decision: it only prepares a challenge, it decides nothing. */
const DECIDE_START_PATH = '/decide/start';

/** The views, each one a path this listener renders from the store. */
const VIEW_PATHS: ReadonlyArray<{ readonly pattern: RegExp; readonly name: string }> = [
  { pattern: /^\/decisions$/, name: 'decisions' },
  { pattern: /^\/workspaces$/, name: 'workspaces' },
  { pattern: /^\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/, name: 'project' },
  { pattern: /^\/tasks$/, name: 'tasks' },
  { pattern: /^\/tasks\/([A-Za-z0-9]{1,16}-[0-9]{1,9})$/, name: 'task' },
  { pattern: /^\/reports$/, name: 'reports' },
  { pattern: /^\/reports\/([0-9A-Za-z]{1,26})$/, name: 'report' },
];

/** The path a reader asks for when they ask for the UI at all. */
const HOME_PATH = '/';

/** The view the root path sends a reader to: what waits for the owner. */
const HOME_TARGET = '/decisions';

/** The views a reader is told about when a path is not one of them. */
const KNOWN_PATHS = '/decisions, /workspaces, /projects/<id>, /tasks, /reports';

const HTML_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; manifest-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export interface UiListenerOptions {
  readonly context: ServiceContext;
  readonly kinds: DecisionKinds;
  /** Port to ask for; 0 asks the system for a free one. */
  readonly port: number;
  /** Origins the owner allowed besides the UI's own (`--allow-origin`, FR-804.5). */
  readonly allowedOrigins?: readonly string[] | undefined;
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
  const allowed = options.allowedOrigins === undefined ? NO_ALLOWANCE : parseAllowedOrigins(options.allowedOrigins);

  const server = createServer((request, response) => {
    void handle(options, readClock, port, allowed, request, response);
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
  allowed: UiAllowance,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    assertOwnHost(request.headers, port, allowed);

    const path = pathOf(request);
    if (path === DECIDE_START_PATH) {
      await startDecision(options, readClock, port, allowed, request, response);
      return;
    }
    const match = DECIDE_PATH.exec(path);
    if (match === null) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendHtml(response, 405, noticePage({ title: 'Method not allowed', message: `${request.method ?? 'That method'} is not served here.` }));
        return;
      }
      // The manifest and its icons carry no state, so they are the one thing served without a view.
      if (path === MANIFEST_PATH) {
        sendAsset(response, Buffer.from(manifestJson(), 'utf8'), 'application/manifest+json; charset=utf-8');
        return;
      }
      const icon = iconAt(path);
      if (icon !== undefined) {
        sendAsset(response, icon, 'image/png');
        return;
      }
      if (path === HOME_PATH) {
        sendHtml(
          response,
          302,
          noticePage({
            title: 'This UI starts here',
            message: `What waits for your decision is on ${HOME_TARGET}.`,
          }),
          { location: HOME_TARGET },
        );
        return;
      }
      const view = viewOf(options, readClock, request, path);
      if (view === undefined) {
        sendHtml(
          response,
          404,
          noticePage({
            title: 'Not found',
            message: `${path} is not a page this UI serves.`,
            hint: `The UI serves ${KNOWN_PATHS}, and the decision form of a challenge.`,
          }),
        );
        return;
      }
      sendHtml(response, 200, view);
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
      assertSameOriginDecision(request.headers, port, allowed);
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

/**
 * Starts a decision from the form of the page that shows the item.
 *
 * The checks are the ones every decision carries: its own host, then a same-origin request.
 * The form names one of the kinds in the data-only table and the fields of that kind. Its hidden
 * subject is only what the page rendered: a pull request or a waiver names its own record from
 * the posted input, so a form cannot start a decision about something it does not hold. Only then
 * is a challenge prepared — the passphrase on the page that comes back is what commits the
 * decision, never this request.
 */
async function startDecision(
  options: UiListenerOptions,
  readClock: () => Date,
  port: number,
  allowed: UiAllowance,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== 'POST') {
    sendHtml(response, 405, noticePage({ title: 'Method not allowed', message: `${request.method ?? 'That method'} is not served here.` }));
    return;
  }
  assertSameOriginDecision(request.headers, port, allowed);

  const form = await readForm(request);
  const kind = (form.get('kind') ?? '').trim();
  // A hidden subject is only what the page rendered. Some kinds name their record from the
  // posted input instead, so a form cannot start a decision about something it does not hold.
  let subject = (form.get('subject') ?? '').trim();
  const entry = startableKindOf(kind);
  if (entry === undefined) {
    throw usageError(
      `No decision kind "${kind}" can be started from a page.`,
      'Open the page that shows the item; its form names one of the startable decisions.',
    );
  }

  // A posted field is input only when the form declares it: the visible field names and the
  // hidden fixed names. Anything else a client posts is neither stored in the challenge nor
  // refused — it is simply not part of the decision (NFR-02.4).
  const declared = new Set<string>([...entry.fields.map((field) => field.name), ...entry.fixed]);
  // A waiver names its target from the page that shows it: a task's key or a pull request's
  // number and repo. Those three are part of the kind's own subject derivation, so they stay
  // input even though the page renders only the task as a fixed field.
  if (kind === 'waiver.grant') {
    declared.add('pr');
    declared.add('repo');
  }
  const numbers = new Set(entry.fields.filter((field) => field.type === 'number').map((field) => field.name));
  const input: DecisionValues = {};
  for (const [name, value] of form) {
    if (!declared.has(name)) continue;
    if (numbers.has(name)) {
      const trimmed = value.trim();
      if (trimmed === '') continue;
      if (!/^[0-9]+$/.test(trimmed)) {
        throw usageError(
          `The ${name} of a ${kind} decision must be a whole number, not "${trimmed}".`,
          'Fill the form again with a number, or leave it empty to use the default.',
        );
      }
      input[name] = Number(trimmed);
    } else {
      input[name] = value;
    }
  }

  if (kind === 'pr.open') {
    const number = input['number'];
    if (typeof number === 'number') {
      const repoId = typeof input['repo'] === 'string' ? input['repo'].trim() : '';
      if (repoId === '') {
        throw usageError('An adopting decision needs the repo the pull request is on.', 'Open the project page that shows this pull request.');
      }
      const { source, target } = await adoptablePull(options.context, repoId, number);
      input['source'] = source;
      input['target'] = target;
      subject = adoptSubject(number);
    } else {
      const source = typeof input['source'] === 'string' ? input['source'].trim() : '';
      const target = typeof input['target'] === 'string' ? input['target'].trim() : '';
      if (source === '' || target === '') {
        throw usageError(
          'An opening decision needs the source and the target branch.',
          'Name both branches, or give the number of a pull request to adopt.',
        );
      }
      const repoId = typeof input['repo'] === 'string' ? input['repo'].trim() : '';
      if (repoId === '') {
        throw usageError('An opening decision needs the repo whose branches are being joined.', 'Open the project page that shows this pull request.');
      }
      await openBranchesFor(options.context, repoId, source, target);
      input['source'] = source;
      input['target'] = target;
      subject = openSubject(source, target);
    }
  } else if (kind === 'waiver.grant') {
    const task = typeof input['task'] === 'string' ? input['task'].trim() : '';
    const typedPr = input['pr'];
    const pr = typeof typedPr === 'string' && typedPr.trim() !== '' ? typedPr.trim() : undefined;
    if (task !== '' && pr !== undefined) {
      throw usageError('A waiver is about one task or one pull request, not both.', 'Name one of them on the form.');
    }
    if (task === '' && pr === undefined) {
      throw usageError(
        'A waiver needs the task or the pull request it is about.',
        'Grant it from the page that shows the task or the pull request.',
      );
    }
    subject = task === '' ? `pr:${String(pr)}` : task;
  }

  const prepared = prepareDecision(
    options.kinds,
    options.context.db,
    { kind, subject, input, now: readClock() },
    envOf(options.context),
  );
  options.context.log.write({
    level: 'info',
    event: 'ui.decision.started',
    kind,
    subject,
    challenge_id: prepared.challenge_id,
  });
  sendHtml(
    response,
    200,
    decisionPage({
      shown: prepared.shown,
      digest: prepared.digest,
      expiresAt: prepared.expires_at,
      token: prepared.challenge_id,
    }),
  );
}

/** The path of the request, without its query. */
function pathOf(request: IncomingMessage): string {
  const url = request.url ?? '/';
  const question = url.indexOf('?');
  return question === -1 ? url : url.slice(0, question);
}

/** The query of the request, as the filter a task list takes. */
function filterOf(request: IncomingMessage): { readonly state?: string | undefined; readonly project?: string | undefined } {
  const url = request.url ?? '/';
  const question = url.indexOf('?');
  const query = new URLSearchParams(question === -1 ? '' : url.slice(question + 1));
  const state = (query.get('state') ?? '').trim();
  const project = (query.get('project') ?? '').trim();
  return {
    ...(state === '' ? {} : { state }),
    ...(project === '' ? {} : { project }),
  };
}

/**
 * The page one view path answers, or undefined when no view serves it.
 *
 * Only a read is reached from here: nothing a view renders writes a row, a blob or an event.
 */
function viewOf(options: UiListenerOptions, readClock: () => Date, request: IncomingMessage, path: string): string | undefined {
  const input = { db: options.context.db, env: envOf(options.context), info: options.context.info, now: readClock() };
  for (const view of VIEW_PATHS) {
    const match = view.pattern.exec(path);
    if (match === null) continue;
    const id = match[1] ?? '';
    switch (view.name) {
      case 'decisions':
        return decisionsPage(input);
      case 'workspaces':
        return workspacesPage(input);
      case 'project':
        return projectPage(input, id);
      case 'tasks':
        return tasksPage(input, filterOf(request));
      case 'task':
        return taskPage(input, id);
      case 'reports':
        return reportsPage(input);
      case 'report':
        return reportPage(input, id);
      default:
        return undefined;
    }
  }
  return undefined;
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

/** A file that never changes between releases: the manifest or an icon. */
function sendAsset(response: ServerResponse, body: Buffer, type: string): void {
  if (response.writableEnded) return;
  response.writeHead(200, {
    'cache-control': 'public, max-age=3600',
    'x-content-type-options': 'nosniff',
    'content-type': type,
    'content-length': body.length,
  });
  response.end(body);
}

function sendHtml(response: ServerResponse, status: number, html: string, extra: Readonly<Record<string, string>> = {}): void {
  if (response.writableEnded) return;
  const body = Buffer.from(html, 'utf8');
  response.writeHead(status, {
    ...HTML_HEADERS,
    ...extra,
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
  });
  response.end(body);
}
