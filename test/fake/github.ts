/**
 * An in-memory GitHub REST server, on loopback, for tests.
 *
 * It answers the calls the service makes: repository rights, statuses with their conditional
 * reads, pull requests, merges with their refusals, branch protection, rules and rulesets. It
 * keeps the branch tips commits move and the statuses commits carry, so a merge here and a
 * push recorded through `state` describe the same repository.
 *
 * Nothing leaves the machine: the listener is on 127.0.0.1 and every answer comes from the
 * state the test set up.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  DESCRIPTION_LIMIT,
  MESSAGES,
  RATE_LIMIT,
  branchBody,
  combinedBody,
  errorBody,
  mergedBody,
  protectionBody,
  pullBody,
  refusalMessage,
  repoBody,
  rulesBody,
  rulesetBody,
  statusBody,
  statusListBody,
  type MergeBody,
  type ValidationError,
} from './fixtures.ts';
import {
  MERGE_METHODS,
  STATUS_STATES,
  createState,
  headSha,
  isAncestor,
  isUpToDate,
  mergeRefusal,
  type Access,
  type FakeRepo,
  type FakeState,
  type MergeMethod,
  type PullRequest,
  type StatusState,
} from './state.ts';
import type { MergeInRemoteInput, MergedInRemote } from './git-bridge.ts';

export interface FakeGitHubOptions {
  /** The clock every recorded time comes from. */
  clock?: () => Date;
  /**
   * Runs before each request is answered, for a test that keeps this fake's branches and commits
   * in step with a git remote the service pushes to (see `git-bridge.ts`).
   */
  bridge?: (() => void | Promise<void>) | undefined;
  /**
   * Writes the commit a merge makes into a git remote, and answers it.
   *
   * A fake without one names a merge commit of its own, which no clone can read; a test that
   * compares the tree that landed with the tree a run judged supplies this (see
   * `mergeInRemote`), so the branch GitHub reports moved really holds that commit.
   */
  merge?: ((input: MergeInRemoteInput) => MergedInRemote | null | Promise<MergedInRemote | null>) | undefined;
}

/** One request that reached the server: the method and the path with its query. */
export interface FakeRequest {
  readonly method: string;
  readonly path: string;
}

/**
 * A forced answer for the requests whose path contains `match`.
 *
 * A test uses one to show what a read that cannot be completed decides: a status GitHub also
 * sends (403, 404, 5xx), a body that is not JSON, a list that points at a next page, or
 * `status: 0` for a connection that drops, as an unreachable host does.
 */
export interface FakeFault {
  /** Part of the request path and query, as `path.includes(match)` compares it. */
  readonly match: string;
  /** The status to answer with; `0` drops the connection instead of answering. */
  readonly status: number;
  /** The JSON payload to answer with. */
  readonly body?: unknown;
  /** A body sent as it is, for an answer that is not JSON. */
  readonly raw?: string;
  readonly headers?: Record<string, string>;
  /** How many matching requests it answers; without it, every one of them. */
  readonly times?: number;
}

export interface FakeGitHub {
  /** The base URL to hand to the service, as `http://127.0.0.1:<port>`. */
  readonly url: string;
  readonly state: FakeState;
  /** Every request that reached the server, in order. */
  readonly requests: FakeRequest[];
  /** Answers later matching requests with this reply instead of the real route. */
  fail(fault: FakeFault): void;
  /** Answers every later request only after this long, so a test can stop mid-call. */
  slow(milliseconds: number): void;
  close(): Promise<void>;
}

interface PendingFault {
  readonly fault: FakeFault;
  left: number;
}

/** How much of the request body is read; a GitHub payload is far smaller. */
const MAX_BODY_BYTES = 1_000_000;

interface Usage {
  used: number;
}

/** A body that is not a JSON object. */
class MalformedBody extends Error {
  constructor() {
    super(MESSAGES.invalidJson);
    this.name = 'MalformedBody';
  }
}

export async function startFakeGitHub(options: FakeGitHubOptions = {}): Promise<FakeGitHub> {
  const state = createState(options);
  const usage: Usage = { used: 0 };
  const requests: FakeRequest[] = [];
  const faults: PendingFault[] = [];
  let delayMs = 0;
  let closed = false;
  const server: Server = createServer((request, response) => {
    const delay = delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();
    const bridged = delay.then(() => options.bridge?.());
    void bridged
      .catch(() => undefined)
      .then(() => handle(state, usage, requests, faults, request, response, options));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server did not take a port');

  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    requests,
    fail: (fault: FakeFault) => {
      faults.push({ fault, left: fault.times ?? Number.POSITIVE_INFINITY });
    },
    slow: (milliseconds: number) => {
      delayMs = milliseconds;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    },
  };
}

async function handle(
  state: FakeState,
  usage: Usage,
  requests: FakeRequest[],
  faults: PendingFault[],
  request: IncomingMessage,
  response: ServerResponse,
  options: FakeGitHubOptions,
): Promise<void> {
  const send = (status: number, payload?: unknown, extra?: Record<string, string>): void => {
    if (status !== 304) usage.used += 1;
    response.writeHead(status, {
      ...rateHeaders(usage.used, state.now()),
      'content-type': 'application/json; charset=utf-8',
      ...extra,
    });
    response.end(payload === undefined ? '' : JSON.stringify(payload));
  };
  const fail = (status: number, message: string, errors?: ValidationError[]): void => {
    send(status, errorBody(message, errors));
  };
  const sendResource = (payload: unknown): void => {
    const body = JSON.stringify(payload);
    const tag = etagOf(body);
    const asked = request.headers['if-none-match'];
    if (typeof asked === 'string' && asked.split(',').some((value) => value.trim() === tag || value.trim() === '*')) {
      send(304, undefined, { etag: tag });
      return;
    }
    send(200, payload, { etag: tag });
  };

  try {
    const origin = `http://${request.headers.host ?? '127.0.0.1'}`;
    const url = new URL(request.url ?? '/', origin);
    const seen = `${url.pathname}${url.search}`;
    requests.push({ method: request.method ?? 'GET', path: seen });

    const fault = takeFault(faults, seen);
    if (fault !== undefined) {
      answerFault(response, fault, usage.used, state.now());
      return;
    }

    const login = accountOf(state, request);
    if (login === undefined) {
      fail(401, MESSAGES.badCredentials);
      return;
    }

    const parts = url.pathname
      .split('/')
      .filter((part) => part !== '')
      .map((part) => decodeURIComponent(part));
    const method = request.method ?? 'GET';

    if (parts[0] !== 'repos' || parts[1] === undefined || parts[2] === undefined) {
      fail(404, MESSAGES.notFound);
      return;
    }
    const repo = state.repos.get(`${parts[1]}/${parts[2]}`);
    const caller = repo === undefined ? null : visible(repo, login);
    if (repo === undefined || caller === null) {
      fail(404, MESSAGES.notFound);
      return;
    }

    const rest = parts.slice(3);
    const root = `${origin}/repos/${repo.full_name}`;

    if (rest.length === 0) {
      if (method !== 'GET') {
        fail(404, MESSAGES.notFound);
        return;
      }
      send(200, repoBody(repo, caller));
      return;
    }

    if (rest[0] === 'statuses' && rest[1] !== undefined && rest.length === 2) {
      await postStatus(repo, caller, login, rest[1], request, send, fail, root);
      return;
    }

    if (rest[0] === 'commits' && rest[1] !== undefined && rest.length === 3) {
      if (method !== 'GET') {
        fail(404, MESSAGES.notFound);
        return;
      }
      if (rest[2] === 'statuses') {
        // A read that names a page size is answered one page at a time, as GitHub answers it:
        // newest first, with a Link header naming the page after this one.
        if (url.searchParams.has('per_page') || url.searchParams.has('page')) {
          sendPage(send, url, `${root}/commits/${rest[1]}/statuses`, statusListBody(repo, rest[1], root));
          return;
        }
        sendResource(statusListBody(repo, rest[1], root));
        return;
      }
      if (rest[2] === 'status') {
        sendResource(combinedBody(repo, rest[1], root));
        return;
      }
      fail(404, MESSAGES.notFound);
      return;
    }

    if (rest[0] === 'pulls') {
      await routePulls(state, repo, caller, rest, method, url, request, send, fail, sendResource, root, options.merge);
      return;
    }

    if (rest[0] === 'branches' && rest[1] !== undefined) {
      const ref = rest[1];
      if (rest.length === 2) {
        if (!repo.branches.has(ref)) {
          fail(404, MESSAGES.notFound);
          return;
        }
        send(200, branchBody(repo, ref, root));
        return;
      }
      if (rest.length === 3 && rest[2] === 'protection') {
        const classic = repo.protection.get(ref);
        if (classic === undefined || !caller.admin) {
          fail(404, MESSAGES.branchNotProtected);
          return;
        }
        send(200, protectionBody(ref, classic, root));
        return;
      }
    }

    if (rest[0] === 'rules' && rest[1] === 'branches' && rest[2] !== undefined && rest.length === 3) {
      send(200, rulesBody(repo, rest[2]));
      return;
    }

    if (rest[0] === 'rulesets' && rest[1] !== undefined && rest.length === 2) {
      const set = repo.rulesets.find((entry) => String(entry.id) === rest[1]);
      if (set === undefined) {
        fail(404, MESSAGES.notFound);
        return;
      }
      send(200, rulesetBody(repo, set));
      return;
    }

    fail(404, MESSAGES.notFound);
  } catch (error) {
    if (error instanceof MalformedBody) {
      fail(400, MESSAGES.invalidJson);
      return;
    }
    fail(500, error instanceof Error ? error.message : 'the fake failed');
  }
}

type Send = (status: number, payload?: unknown, extra?: Record<string, string>) => void;

/** How many entries one page holds when the request names no size, as GitHub's default. */
const DEFAULT_PAGE = 30;

/** The most entries one page holds, whatever the request asks for, as GitHub's ceiling. */
const MAX_PAGE = 100;

/**
 * One page of a list, and the header that names the page after it.
 *
 * GitHub answers a list with a page at a time and puts the URL of the next one in a `Link`
 * header, relative to the request's own path. A read that wants everything has to follow it, so
 * the fake answers a request that names `per_page` or `page` the same way.
 */
function sendPage<T>(send: Send, url: URL, address: string, items: readonly T[]): void {
  const askedPerPage = Number(url.searchParams.get('per_page'));
  const perPage = Number.isFinite(askedPerPage) && askedPerPage > 0 ? Math.min(MAX_PAGE, Math.floor(askedPerPage)) : DEFAULT_PAGE;
  const askedPage = Number(url.searchParams.get('page'));
  const page = Number.isFinite(askedPage) && askedPage > 0 ? Math.floor(askedPage) : 1;
  const start = (page - 1) * perPage;
  const slice = items.slice(start, start + perPage);
  const more = start + perPage < items.length;
  const next = `<${address}?per_page=${String(perPage)}&page=${String(page + 1)}>; rel="next"`;
  send(200, slice, more ? { link: next } : {});
}
type Fail = (status: number, message: string, errors?: ValidationError[]) => void;

/** The next forced answer for this path, if a test left one. */
function takeFault(faults: PendingFault[], path: string): FakeFault | undefined {
  const index = faults.findIndex((entry) => entry.left > 0 && path.includes(entry.fault.match));
  const entry = index === -1 ? undefined : faults[index];
  if (entry === undefined) return undefined;
  entry.left -= 1;
  return entry.fault;
}

/** A forced answer: a status GitHub also sends, a body that is not JSON, or a dropped call. */
function answerFault(response: ServerResponse, fault: FakeFault, used: number, now: string): void {
  if (fault.status === 0) {
    response.destroy();
    return;
  }
  response.writeHead(fault.status, {
    ...rateHeaders(used, now),
    'content-type': 'application/json; charset=utf-8',
    ...fault.headers,
  });
  response.end(fault.raw ?? (fault.body === undefined ? '' : JSON.stringify(fault.body)));
}

async function postStatus(
  repo: FakeRepo,
  caller: Access,
  login: string,
  sha: string,
  request: IncomingMessage,
  send: Send,
  fail: Fail,
  root: string,
): Promise<void> {
  if (request.method !== 'POST') {
    fail(404, MESSAGES.notFound);
    return;
  }
  if (!caller.push) {
    fail(403, MESSAGES.missingPushAccess);
    return;
  }
  if (!repo.commits.has(sha)) {
    fail(422, MESSAGES.validationFailed, [
      { resource: 'Status', code: 'custom', field: 'sha', message: `No commit found for SHA: ${sha}` },
    ]);
    return;
  }

  const body = await readBody(request);

  const stateValue = body['state'];
  if (typeof stateValue !== 'string' || !isStatusState(stateValue)) {
    fail(422, MESSAGES.validationFailed, [
      {
        resource: 'Status',
        code: 'invalid',
        field: 'state',
        message: `${String(stateValue)} is not a valid state`,
      },
    ]);
    return;
  }

  const context = body['context'];
  if (typeof context !== 'string' || context === '') {
    fail(422, MESSAGES.validationFailed, [
      { resource: 'Status', code: 'missing_field', field: 'context', message: 'context is missing' },
    ]);
    return;
  }

  const description = typeof body['description'] === 'string' ? body['description'] : '';
  if (description.length > DESCRIPTION_LIMIT) {
    fail(422, MESSAGES.validationFailed, [
      { resource: 'Status', code: 'custom', field: 'description', message: MESSAGES.descriptionTooLong },
    ]);
    return;
  }

  const target = body['target_url'];
  const record = repo.status({
    sha,
    state: stateValue,
    context,
    description,
    target_url: typeof target === 'string' ? target : null,
    creator: login,
  });
  send(201, statusBody(sha, record, root));
}

async function routePulls(
  state: FakeState,
  repo: FakeRepo,
  caller: Access,
  rest: string[],
  method: string,
  url: URL,
  request: IncomingMessage,
  send: Send,
  fail: Fail,
  sendResource: (payload: unknown) => void,
  root: string,
  merge: FakeGitHubOptions['merge'],
): Promise<void> {
  const numberPart = rest[1];
  const action = rest[2];

  if (rest.length === 1) {
    if (method === 'GET') {
      const headRef = normalizeHead(url.searchParams.get('head'));
      const baseRef = url.searchParams.get('base');
      const wanted = url.searchParams.get('state') ?? 'open';
      const listed = repo.pulls.filter((pull) => {
        if (headRef !== null && pull.head_ref !== headRef) return false;
        if (baseRef !== null && pull.base_ref !== baseRef) return false;
        return wanted === 'all' || pull.state === wanted;
      });
      send(200, listed.map((pull) => pullBody(repo, pull)));
      return;
    }
    if (method === 'POST') {
      if (!caller.push) {
        fail(403, MESSAGES.missingPushAccess);
        return;
      }
      const body = await readBody(request);
      const title = typeof body['title'] === 'string' ? body['title'] : '';
      if (title === '') {
        fail(422, MESSAGES.validationFailed, [
          { resource: 'PullRequest', code: 'missing_field', field: 'title', message: 'title is missing' },
        ]);
        return;
      }
      const headRef = normalizeHead(typeof body['head'] === 'string' ? body['head'] : null);
      const headTip = headRef === null ? undefined : repo.branches.get(headRef);
      if (headRef === null || headTip === undefined) {
        fail(422, MESSAGES.validationFailed, [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'head',
            message: `Unknown head branch: ${headRef ?? ''}`,
          },
        ]);
        return;
      }
      const given = typeof body['base'] === 'string' ? body['base'] : '';
      if (given === '') {
        fail(422, MESSAGES.validationFailed, [{ resource: 'PullRequest', code: 'missing_field', field: 'base', message: 'base is required' }]);
        return;
      }
      const baseTip = repo.branches.get(given);
      if (baseTip === undefined) {
        fail(422, MESSAGES.validationFailed, [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'base',
            message: `Unknown base branch: ${given}`,
          },
        ]);
        return;
      }
      if (headTip === baseTip || isAncestor(repo, headTip, baseTip)) {
        fail(422, MESSAGES.validationFailed, [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'head',
            message: `No commits between ${given} and ${headRef}`,
          },
        ]);
        return;
      }
      const open = repo.pulls.find(
        (entry) => entry.state === 'open' && !entry.merged && entry.head_ref === headRef && entry.base_ref === given,
      );
      if (open !== undefined) {
        fail(422, MESSAGES.validationFailed, [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'head',
            message: `A pull request already exists for ${repo.owner}:${headRef}.`,
          },
        ]);
        return;
      }
      const pull = repo.pull({
        head: headRef,
        base: given,
        title,
        body: typeof body['body'] === 'string' ? body['body'] : '',
      });
      send(201, pullBody(repo, pull));
      return;
    }
  }

  if (rest.length === 2 && numberPart !== undefined) {
    const pull = repo.pulls.find((entry) => String(entry.number) === numberPart);
    if (pull === undefined) {
      fail(404, MESSAGES.notFound);
      return;
    }
    if (method === 'GET') {
      sendResource(pullBody(repo, pull));
      return;
    }
    if (method === 'PATCH') {
      await patchPull(state, repo, caller, pull, request, send, fail);
      return;
    }
  }

  if (rest.length === 3 && numberPart !== undefined && action !== undefined) {
    const pull = repo.pulls.find((entry) => String(entry.number) === numberPart);
    if (pull === undefined) {
      fail(404, MESSAGES.notFound);
      return;
    }
    if (action === 'merge' && (method === 'PUT' || method === 'POST')) {
      await mergePull(repo, caller, pull, request, send, fail, merge);
      return;
    }
    if (action === 'update-branch' && (method === 'PUT' || method === 'POST')) {
      if (!caller.push) {
        fail(403, MESSAGES.missingPushAccess);
        return;
      }
      const body = await readBody(request);
      const expected = body['expected_head_sha'];
      const head = headSha(repo, pull);
      if (expected !== undefined && (typeof expected !== 'string' || expected !== head)) {
        fail(422, MESSAGES.validationFailed, [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'expected_head_sha',
            message: 'expected_head_sha does not name the head',
          },
        ]);
        return;
      }
      if (isUpToDate(repo, pull)) {
        fail(422, MESSAGES.validationFailed, [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'head',
            message: 'The pull request is already up to date',
          },
        ]);
        return;
      }
      const commit = repo.updateBranch(pull);
      send(202, { message: MESSAGES.updatingBranch, url: `${root}/pulls/${pull.number}`, sha: commit.sha });
      return;
    }
  }

  fail(404, MESSAGES.notFound);
}

async function patchPull(
  state: FakeState,
  repo: FakeRepo,
  caller: Access,
  pull: PullRequest,
  request: IncomingMessage,
  send: Send,
  fail: Fail,
): Promise<void> {
  if (!caller.push) {
    fail(403, MESSAGES.missingPushAccess);
    return;
  }
  const body = await readBody(request);
  const title = body['title'];
  if (typeof title === 'string') pull.title = title;
  const text = body['body'];
  if (typeof text === 'string') pull.body = text;
  const wanted = body['state'];
  if (wanted === 'open' || wanted === 'closed') pull.state = wanted;
  pull.updated_at = state.now();
  send(200, pullBody(repo, pull));
}

async function mergePull(
  repo: FakeRepo,
  caller: Access,
  pull: PullRequest,
  request: IncomingMessage,
  send: Send,
  fail: Fail,
  merge: FakeGitHubOptions['merge'],
): Promise<void> {
  if (!caller.push) {
    fail(403, MESSAGES.missingPushAccess);
    return;
  }
  const body = await readBody(request);

  const sha = body['sha'];
  if (sha !== undefined && typeof sha !== 'string') {
    fail(422, MESSAGES.validationFailed, [
      { resource: 'PullRequest', code: 'invalid', field: 'sha', message: 'sha is not a string' },
    ]);
    return;
  }

  const wanted = body['merge_method'] ?? 'merge';
  if (typeof wanted !== 'string' || !isMergeMethod(wanted)) {
    fail(422, MESSAGES.validationFailed, [
      { resource: 'PullRequest', code: 'invalid', field: 'merge_method', message: 'merge_method is not valid' },
    ]);
    return;
  }

  const refusal = mergeRefusal(repo, pull, { sha, caller });
  if (refusal !== null) {
    fail(refusal.status, refusalMessage(refusal));
    return;
  }

  const commit = repo.merge(pull, wanted, (await merge?.({ repo, base: pull.base_ref, head: pull.head_ref, method: wanted })) ?? undefined);
  const merged: MergeBody = mergedBody(commit.sha);
  send(200, merged);
}

function accountOf(state: FakeState, request: IncomingMessage): string | undefined {
  const header = request.headers['authorization'];
  if (typeof header !== 'string') return undefined;
  const match = /^(?:Bearer|token)\s+(\S+)$/i.exec(header);
  if (match === null || match[1] === undefined) return undefined;
  return state.accounts.get(match[1]);
}

function visible(repo: FakeRepo, login: string): Access | null {
  const granted = repo.access.get(login);
  if (granted !== undefined) return granted;
  return repo.visibility === 'public' ? { admin: false, push: false } : null;
}

/** `acme:feature/one` and `feature/one` name the same branch. */
function normalizeHead(value: string | null): string | null {
  if (value === null) return null;
  const separator = value.indexOf(':');
  return separator === -1 ? value : value.slice(separator + 1);
}

function isStatusState(value: string): value is StatusState {
  return (STATUS_STATES as readonly string[]).includes(value);
}

function isMergeMethod(value: string): value is MergeMethod {
  return (MERGE_METHODS as readonly string[]).includes(value);
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new MalformedBody();
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MalformedBody();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MalformedBody();
  return parsed as Record<string, unknown>;
}

function rateHeaders(used: number, now: string): Record<string, string> {
  const reset = Math.floor(Date.parse(now) / 1000) + 3600;
  return {
    'x-ratelimit-limit': String(RATE_LIMIT),
    'x-ratelimit-used': String(used),
    'x-ratelimit-remaining': String(Math.max(0, RATE_LIMIT - used)),
    'x-ratelimit-reset': String(reset),
    'x-ratelimit-resource': 'core',
  };
}

function etagOf(body: string): string {
  return `W/"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
}
