/**
 * The GitHub REST calls Nova makes on a pull request, and what a failed one means.
 *
 * Every call is one request at a time per repository, made with the repo's named account
 * (NFR-02.1: the token is read through `gh`, held in memory and never written), and every
 * content-creating call takes a slot from the process's limiter and reports the end of that turn,
 * so the second between two writes counts from the end of the first (NFR-09.2). A refusal is
 * classified rather than thrown, because the caller decides more than "it failed": a token
 * GitHub refused sends the repo down the access path, a rate limit is waited out, a 5xx or an
 * unreachable host is tried again on git's kind of schedule, and a 404 or a 422 is something the
 * owner has to see.
 *
 * Nothing here decides anything about a task. A call that fails leaves the run's verdict alone
 * and is tried again on the next cycle.
 */
import type { MergeMethod } from '../config/model.ts';
import { firstLine } from '../process/command.ts';
import { maskBytes } from '../runner/mask.ts';
import type { GitHubAccounts } from '../github/accounts.ts';
import { apiEndpoint } from '../github/api.ts';
import { createLimiter, systemClock, type GitHubLimiter, type LimiterClock } from './limiter.ts';

/** How many attempts one call makes before it is reported as failed. */
export const MAX_ATTEMPTS = 6;

/** The waits between attempts for a 5xx or an unreachable host: 2, 4, 8 … seconds. */
export const RETRY_WAITS_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000];

/** The longest one call may take; the service stops long before a person gives up on it. */
const TIMEOUT_MS = 10_000;

export interface RepoRef {
  readonly owner: string;
  readonly name: string;
}

export interface PullPayload {
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly body: string;
  readonly merged: boolean;
  readonly merge_commit_sha: string | null;
  /**
   * The branch the pull request comes from. `repo` is the repository GitHub says it is in, which
   * is another one for a pull request opened from a fork, and null when that branch is gone.
   */
  readonly head: { readonly ref: string; readonly sha: string; readonly repo?: { readonly full_name: string } | null };
  readonly base: { readonly ref: string; readonly sha: string };
}

export interface StatusPayload {
  readonly id: number;
  readonly state: string;
  readonly context: string;
  readonly description: string;
  /** The login that posted it, when GitHub names one: who a foreign status came from. */
  readonly creator?: string | undefined;
  /** When GitHub dated it, which is what a recorded restore point is compared with. */
  readonly created_at?: string | undefined;
}

/** What GitHub answers when it merges a pull request: the commit it made. */
export interface MergeResultPayload {
  readonly sha: string;
  readonly merged: boolean;
  readonly message: string;
}

/** One merge: the head it must still hold, and the method the rule names. */
export interface MergePullInput {
  readonly sha: string;
  readonly merge_method: MergeMethod;
}

/** Why a call did not land, in the words the caller acts on. */
export type GitHubFailureKind =
  /** The token could not be read or was refused twice: the repo's GitHub actions pause. */
  | 'unauthenticated'
  /** GitHub asked for a pause that was longer than the call was allowed to wait. */
  | 'rate-limited'
  /** Nothing answered, or the service stopped waiting: try again next cycle. */
  | 'unreachable'
  /** GitHub answered 404: the thing is not there. */
  | 'not-found'
  /** GitHub refused the request itself: a 422, or any other answer that retrying will not fix. */
  | 'refused';

export interface GitHubFailure {
  readonly ok: false;
  readonly kind: GitHubFailureKind;
  /** The HTTP status, or 0 when nothing answered. */
  readonly status: number;
  readonly cause: string;
}

export type GitHubAnswer<T> =
  | {
      readonly ok: true;
      readonly notModified: false;
      readonly status: number;
      readonly body: T;
      readonly etag: string | null;
      /** The page after this one, from GitHub's `Link` header, when it named one. */
      readonly next?: string | null;
    }
  /** A conditional read whose answer had not changed: it costs no rate budget. */
  | { readonly ok: true; readonly notModified: true; readonly status: 304; readonly etag: string | null }
  | GitHubFailure;

export interface GitHubApiOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  /** The repo's account, as `repos.account` holds it. */
  readonly account: string;
  readonly repo: RepoRef;
  readonly limiter?: GitHubLimiter | undefined;
  readonly clock?: LimiterClock | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * The instant, on the same clock, this call may not wait past: a step that would spend longer
   * than this waiting gives up instead, and the caller decides whether the call is late or lost.
   */
  readonly deadlineAt?: number | undefined;
  readonly maxAttempts?: number | undefined;
}

export interface OpenPullInput {
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
}

export interface PatchPullInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: 'open' | 'closed' | undefined;
}

export interface PostStatusInput {
  readonly state: 'pending' | 'success' | 'failure' | 'error';
  readonly context: string;
  readonly description: string;
}

export interface GitHubApi {
  readonly account: string;
  listPulls(input: { readonly head: string; readonly base: string }): Promise<GitHubAnswer<PullPayload[]>>;
  createPull(input: OpenPullInput): Promise<GitHubAnswer<PullPayload>>;
  getPull(number: number, etag?: string | undefined): Promise<GitHubAnswer<PullPayload>>;
  patchPull(number: number, input: PatchPullInput): Promise<GitHubAnswer<PullPayload>>;
  postStatus(sha: string, input: PostStatusInput): Promise<GitHubAnswer<StatusPayload>>;
  listStatuses(sha: string, etag?: string | undefined): Promise<GitHubAnswer<StatusPayload[]>>;
  /**
   * Every status on one commit, following GitHub's pages to the end.
   *
   * One answer holds one page — 30 entries unless the caller asks for more — and the oldest
   * posting on a long-lived head falls outside the first one. A reader that decides something
   * about the whole history of a head therefore has to ask for all of it, and an answer it
   * cannot complete is a failure rather than a shorter list.
   */
  listAllStatuses(sha: string): Promise<GitHubAnswer<StatusPayload[]>>;
  /**
   * Merges a pull request, naming the head it must still hold.
   *
   * A `sha` GitHub no longer holds the head of is refused with 409, so a head that moved under
   * the merge is never merged: the answer is a refusal the caller records, not a merge of
   * something nobody verified.
   */
  mergePull(number: number, input: MergePullInput): Promise<GitHubAnswer<MergeResultPayload>>;
}

/**
 * One request at a time per repository, across every client of this process.
 *
 * GitHub counts a repository's writes against one budget and refuses concurrent writes of the
 * same content, so the calls that decide a pull request's state are made one after another.
 */
const repoChains = new Map<string, Promise<unknown>>();

export async function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = repoChains.get(key) ?? Promise.resolve();
  const started = previous.then(work, work);
  // The chain keeps only the ordering, never a result or a cause: a failed call does not block
  // the one behind it, it only keeps it from overlapping.
  repoChains.set(
    key,
    started.then(
      () => undefined,
      () => undefined,
    ),
  );
  return started;
}

/**
 * The text with every given value replaced by `***`, as a check's output is masked before it is
 * stored. GitHub does not echo a credential, but the gateway or proxy in front of it may, and the
 * message ends up in a cause, which ends up in the log.
 */
function masked(text: string, secrets: readonly string[]): string {
  return maskBytes(Buffer.from(text, 'utf8'), secrets).toString('utf8');
}

/** A cause with the token never in it: only GitHub's own message, kept to one line. */
function messageOf(text: string): string {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>)['message'] === 'string') {
      return firstLine(String((body as Record<string, unknown>)['message']));
    }
  } catch {
    // Not JSON: the status alone is the message.
  }
  return '';
}

function refusal(kind: GitHubFailureKind, status: number, what: string, text: string, secrets: readonly string[]): GitHubFailure {
  const message = messageOf(text);
  const detail = message === '' ? '' : `: ${message}`;
  return { ok: false, kind, status, cause: masked(`GitHub answered ${String(status)} for ${what}${detail}`, secrets) };
}

/** The statuses one answer names, or a refusal when it is not a payload this build reads. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refOf(value: unknown, withRepo: boolean): { readonly ref: string; readonly sha: string; readonly repo?: { readonly full_name: string } | null } {
  const ref = isObject(value) ? value : {};
  const repo = isObject(ref['repo']) ? ref['repo'] : null;
  return {
    ref: typeof ref['ref'] === 'string' ? ref['ref'] : '',
    sha: typeof ref['sha'] === 'string' ? ref['sha'] : '',
    ...(withRepo ? { repo: repo !== null && typeof repo['full_name'] === 'string' ? { full_name: repo['full_name'] } : null } : {}),
  };
}

function pullOf(value: unknown): PullPayload | null {
  if (!isObject(value) || typeof value['number'] !== 'number') return null;
  return {
    number: value['number'],
    state: typeof value['state'] === 'string' ? value['state'] : '',
    title: typeof value['title'] === 'string' ? value['title'] : '',
    body: typeof value['body'] === 'string' ? value['body'] : '',
    merged: value['merged'] === true,
    merge_commit_sha: typeof value['merge_commit_sha'] === 'string' ? value['merge_commit_sha'] : null,
    head: refOf(value['head'], true),
    base: refOf(value['base'], false),
  };
}

function mergeResultOf(value: unknown): MergeResultPayload | null {
  if (!isObject(value) || typeof value['sha'] !== 'string' || value['sha'] === '') return null;
  return {
    sha: value['sha'],
    merged: value['merged'] === true,
    message: typeof value['message'] === 'string' ? value['message'] : '',
  };
}

function statusOf(value: unknown): StatusPayload | null {
  if (!isObject(value) || typeof value['id'] !== 'number') return null;
  const creator: unknown = value['creator'];
  return {
    id: value['id'],
    state: typeof value['state'] === 'string' ? value['state'] : '',
    context: typeof value['context'] === 'string' ? value['context'] : '',
    description: typeof value['description'] === 'string' ? value['description'] : '',
    creator: isObject(creator) && typeof creator['login'] === 'string' ? creator['login'] : '',
    created_at: typeof value['created_at'] === 'string' ? value['created_at'] : '',
  };
}

interface Call {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  readonly path: string;
  readonly body?: unknown;
  readonly etag?: string | undefined;
  /** True for the calls that create content and so take a slot from the limiter. */
  readonly creates: boolean;
  /**
   * True for a call whose answer being lost is decided by reading back what GitHub holds, never
   * by sending it again: GitHub keeps a status posted twice with the same text, and the copy is a
   * line a person reads twice.
   */
  readonly resolvedByRead?: boolean;
  /**
   * False for a call a second send could repeat: a 5xx then does not say whether GitHub took it,
   * so it is reported as unanswered and the caller reads the result back instead of asking again.
   * A status is safe to post twice (the text is the same and the newest counts), so it repeats.
   */
  readonly safeToRepeat?: boolean;
  readonly what: string;
}

/** The URL one `Link` header names as the next page, or null when it names none. */
function relNext(link: string | null): string | null {
  if (link === null) return null;
  const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(link);
  return match?.[1] ?? null;
}

/**
 * The path and query of a page GitHub named, relative to the repository prefix this client
 * sends, or null when the URL leads somewhere this client will not follow.
 */
function nextPagePath(url: string, prefix: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith(prefix)) return null;
    return `${parsed.pathname.slice(prefix.length)}${parsed.search}`;
  } catch {
    return null;
  }
}

/** How many pages one list read may follow before it is reported as unfinished. */
export const MAX_LIST_PAGES = 50;

export function createGitHubApi(options: GitHubApiOptions): GitHubApi {
  const clock = options.clock ?? systemClock;
  const limiter = options.limiter ?? createLimiter(clock);
  const signal = options.signal;
  const deadlineAt = options.deadlineAt;
  const key = `${options.repo.owner}/${options.repo.name}`;
  const prefix = `/repos/${encodeURIComponent(options.repo.owner)}/${encodeURIComponent(options.repo.name)}`;
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_ATTEMPTS);

  /**
   * Waits inside one call, and answers whether the call may go on.
   *
   * A wait that would outlast the deadline the step has, or one the service or the run stopped,
   * is not spent: the call gives up now and the step it belongs to is over, so a shutdown never
   * sits out a pause and a run is never held by one.
   */
  async function waitInside(ms: number): Promise<boolean> {
    if (signal?.aborted === true) return false;
    if (deadlineAt !== undefined && clock.now() + ms > deadlineAt) return false;
    if (ms > 0) await clock.sleep(ms, signal);
    return true;
  }

  /** What a call answers when it stopped waiting rather than waiting out its turn. */
  function gaveUp(call: Call, what: string): GitHubFailure {
    return signal?.aborted === true
      ? { ok: false, kind: 'unreachable', status: 0, cause: `the wait for ${what} was stopped: ${call.what} was not read` }
      : { ok: false, kind: 'rate-limited', status: 0, cause: `${what} would outlast the time this step has, so ${call.what} was not read` };
  }

  /**
   * The end of a write's turn, whether it landed or not: the next write counts its second from
   * here, so a request that was slow to reach GitHub does not shorten the gap GitHub sees.
   */
  function finishedWrite(call: Call): void {
    if (call.creates) limiter.noteCreated();
  }

  async function request<T>(call: Call, read: (body: unknown) => T | null): Promise<GitHubAnswer<T>> {
    const endpoint = apiEndpoint(options.env);
    if (endpoint.base === null) {
      return { ok: false, kind: 'unreachable', status: 0, cause: endpoint.cause ?? 'this build makes no GitHub call' };
    }
    if (options.account.trim() === '') {
      return { ok: false, kind: 'unauthenticated', status: 0, cause: 'no GitHub account is named for this repo' };
    }

    return serialize(key, async () => {
      let refetched = false;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (signal?.aborted === true) return gaveUp(call, 'the call');
        const token = await options.accounts.token(options.account);
        if (!token.ok) return { ok: false, kind: 'unauthenticated', status: 0, cause: token.cause };

        if (call.creates && !(await limiter.beforeCreate(signal, deadlineAt))) return gaveUp(call, 'the turn of a write');

        const timeout = AbortSignal.timeout(TIMEOUT_MS);
        let response: Response;
        try {
          response = await fetch(`${endpoint.base}${prefix}${call.path}`, {
            method: call.method,
            redirect: endpoint.redirect,
            headers: {
              accept: 'application/vnd.github+json',
              'x-github-api-version': '2022-11-28',
              'user-agent': 'nova',
              authorization: `Bearer ${token.token}`,
              ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
              ...(call.etag === undefined ? {} : { 'if-none-match': call.etag }),
            },
            ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
            signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
          });
        } catch (error) {
          const cause = error instanceof Error ? firstLine(error.message) : 'the request failed';
          limiter.noteResponse(0, null);
          finishedWrite(call);
          // Nothing answered, and nothing says the request was not taken: the caller reads back
          // what GitHub holds instead of risking a second copy of the same write.
          if (call.resolvedByRead === true) {
            return { ok: false, kind: 'unreachable', status: 0, cause: `nothing answered for ${call.what}: ${cause}` };
          }
          if (attempt + 1 >= maxAttempts) {
            return { ok: false, kind: 'unreachable', status: 0, cause: `the GitHub API could not be reached: ${cause}` };
          }
          const backoff = RETRY_WAITS_MS[Math.min(attempt, RETRY_WAITS_MS.length - 1)] as number;
          if (!(await waitInside(backoff))) return gaveUp(call, cause);
          continue;
        }

        const text = await response.text().catch(() => '');
        finishedWrite(call);
        const pause = limiter.noteResponse(response.status, response.headers.get('retry-after'));

        if (response.status === 304) {
          // GitHub answers 304 for a conditional read that changed nothing; it costs nothing.
          return { ok: true, notModified: true, status: 304, etag: response.headers.get('etag') };
        }

        if (response.status === 401) {
          // A token can be rotated in `gh` at any time; ask for it once more before refusing.
          options.accounts.forget(options.account);
          if (refetched) {
            return { ok: false, kind: 'unauthenticated', status: 401, cause: refusal('unauthenticated', 401, call.what, text, [token.token]).cause };
          }
          refetched = true;
          continue;
        }

        if (response.status === 403 || response.status === 429) {
          if (attempt + 1 >= maxAttempts) {
            return { ok: false, kind: 'rate-limited', status: response.status, cause: refusal('rate-limited', response.status, call.what, text, [token.token]).cause };
          }
          if (pause > 0 && !(await waitInside(pause))) return gaveUp(call, 'the pause GitHub asked for');
          continue;
        }

        if (response.status >= 500) {
          // A 5xx does not say whether GitHub took the request before it failed. For a call a
          // second send could repeat, asking again may make a second commit, so this is reported
          // as unanswered and the caller reads what GitHub holds instead.
          if (call.safeToRepeat === false) {
            return {
              ok: false,
              kind: 'unreachable',
              status: response.status,
              cause: refusal('unreachable', response.status, call.what, text, [token.token]).cause,
            };
          }
          if (attempt + 1 >= maxAttempts) {
            return { ok: false, kind: 'unreachable', status: response.status, cause: refusal('unreachable', response.status, call.what, text, [token.token]).cause };
          }
          const backoff = RETRY_WAITS_MS[Math.min(attempt, RETRY_WAITS_MS.length - 1)] as number;
          if (!(await waitInside(backoff))) return gaveUp(call, 'the wait before the retry');
          continue;
        }

        if (response.status === 404) return refusal('not-found', 404, call.what, text, [token.token]);
        if (!response.ok) return refusal('refused', response.status, call.what, text, [token.token]);

        let parsed: unknown = null;
        if (text.trim() !== '') {
          try {
            parsed = JSON.parse(text);
          } catch {
            return { ok: false, kind: 'refused', status: response.status, cause: `GitHub answered ${String(response.status)} for ${call.what} with a body that is not JSON` };
          }
        }
        const read_ = read(parsed);
        if (read_ === null) {
          return { ok: false, kind: 'refused', status: response.status, cause: `GitHub answered ${String(response.status)} for ${call.what} in a shape this build does not read` };
        }
        return {
          ok: true,
          notModified: false,
          status: response.status,
          body: read_,
          etag: response.headers.get('etag'),
          next: relNext(response.headers.get('link')),
        };
      }
      return { ok: false, kind: 'unreachable', status: 0, cause: `the call for ${call.what} gave up after ${String(maxAttempts)} attempts` };
    });
  }

  const pulls = (value: unknown): PullPayload[] | null => {
    if (!Array.isArray(value)) return null;
    const read: PullPayload[] = [];
    for (const entry of value) {
      const pull = pullOf(entry);
      if (pull === null) return null;
      read.push(pull);
    }
    return read;
  };

  return {
    account: options.account,
    listPulls: (input) => {
      const head = `${options.repo.owner}:${input.head}`;
      const query = `?head=${encodeURIComponent(head)}&base=${encodeURIComponent(input.base)}&state=open`;
      return request({ method: 'GET', path: `/pulls${query}`, creates: false, what: 'the open pull requests' }, pulls);
    },
    createPull: (input) =>
      request(
        {
          method: 'POST',
          path: '/pulls',
          body: { title: input.title, body: input.body, head: input.head, base: input.base },
          creates: true,
          what: 'a new pull request',
        },
        pullOf,
      ),
    getPull: (number, etag) =>
      request({ method: 'GET', path: `/pulls/${String(number)}`, ...(etag === undefined ? {} : { etag }), creates: false, what: `pull request ${String(number)}` }, pullOf),
    patchPull: (number, input) =>
      request(
        {
          method: 'PATCH',
          path: `/pulls/${String(number)}`,
          body: {
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.state === undefined ? {} : { state: input.state }),
          },
          creates: true,
          what: `pull request ${String(number)}`,
        },
        pullOf,
      ),
    mergePull: (number, input) =>
      request(
        {
          method: 'PUT',
          path: `/pulls/${String(number)}/merge`,
          body: { sha: input.sha, merge_method: input.merge_method },
          creates: true,
          // A merge whose answer was lost is decided by reading the pull request back, never by
          // sending it again: a second merge of the same head is a second commit on the target.
          resolvedByRead: true,
          safeToRepeat: false,
          what: `the merge of pull request ${String(number)}`,
        },
        mergeResultOf,
      ),
    postStatus: (sha, input) =>
      request(
        {
          method: 'POST',
          path: `/statuses/${encodeURIComponent(sha)}`,
          body: { state: input.state, context: input.context, description: input.description },
          creates: true,
          resolvedByRead: true,
          what: `the status of ${sha}`,
        },
        statusOf,
      ),
    listStatuses: (sha, etag) =>
      request(
        {
          method: 'GET',
          path: `/commits/${encodeURIComponent(sha)}/statuses`,
          ...(etag === undefined ? {} : { etag }),
          creates: false,
          what: `the statuses of ${sha}`,
        },
        (value) => {
          if (!Array.isArray(value)) return null;
          const read: StatusPayload[] = [];
          for (const entry of value) {
            const status = statusOf(entry);
            if (status === null) return null;
            read.push(status);
          }
          return read;
        },
      ),

    listAllStatuses: async (sha) => {
      const statuses: StatusPayload[] = [];
      let path = `/commits/${encodeURIComponent(sha)}/statuses?per_page=100`;
      for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
        const answer = await request(
          { method: 'GET', path, creates: false, what: `the statuses of ${sha}` },
          (value) => {
            if (!Array.isArray(value)) return null;
            const read: StatusPayload[] = [];
            for (const entry of value) {
              const status = statusOf(entry);
              if (status === null) return null;
              read.push(status);
            }
            return read;
          },
        );
        if (!answer.ok) return answer;
        if (answer.notModified) {
          return { ok: false, kind: 'refused', status: 304, cause: `GitHub answered that the statuses of ${sha} had not changed, and this read asked for no version of them` };
        }
        statuses.push(...answer.body);
        const next = answer.next ?? null;
        if (next === null) return { ok: true, notModified: false, status: answer.status, body: statuses, etag: null };
        const following = nextPagePath(next, prefix);
        if (following === null) {
          return { ok: false, kind: 'refused', status: answer.status, cause: `GitHub named a page of the statuses of ${sha} this build does not follow: ${next}` };
        }
        path = following;
      }
      return {
        ok: false,
        kind: 'refused',
        status: 0,
        cause: `the statuses of ${sha} did not end after ${String(MAX_LIST_PAGES)} pages`,
      };
    },
  };
}
