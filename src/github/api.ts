/**
 * The one GitHub REST read the access check makes.
 *
 * `GET /repos/{owner}/{name}` answers whether a token can read the repository and what the
 * account may do there (`permissions.admin`, `permissions.push`). The base URL is
 * `https://api.github.com` except in a test build, where `NOVA_GITHUB_API` must name a
 * loopback server: a test can then never reach GitHub itself.
 */
import { firstLine } from '../process/command.ts';

/** How a request treats a redirect: a test build never follows one. */
export type RedirectMode = 'follow' | 'error' | 'manual';

/** Where API calls go, or why this build may not make one. */
export interface ApiEndpoint {
  readonly base: string | null;
  readonly cause: string | null;
  /** A test build never follows a redirect, so it cannot be led off loopback. */
  readonly redirect: RedirectMode;
}

/** What GitHub says about one account's rights on one repository. */
export interface RepoRights {
  readonly admin: boolean;
  readonly push: boolean;
}

/** The answer to one `GET /repos/{owner}/{name}`; `status` 0 means the call never landed. */
export interface RepoLookup {
  readonly status: number;
  readonly rights: RepoRights | null;
  readonly message: string | null;
}

const PUBLIC_API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

/** The API base this process may use; a test build must stay on loopback. */
export function apiEndpoint(env: NodeJS.ProcessEnv): ApiEndpoint {
  if (env.NOVA_TEST !== '1') return { base: PUBLIC_API, cause: null, redirect: 'follow' };

  const redirect: RedirectMode = 'manual';
  const given = (env.NOVA_GITHUB_API ?? '').trim();
  if (given === '') {
    return {
      base: null,
      cause: 'NOVA_GITHUB_API is not set, and a test build does not call GitHub',
      redirect,
    };
  }
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return { base: null, cause: `NOVA_GITHUB_API is not a URL: ${JSON.stringify(given)}`, redirect };
  }
  if (!LOOPBACK.has(url.hostname)) {
    return { base: null, cause: `NOVA_GITHUB_API must name a loopback server, not ${url.hostname}`, redirect };
  }
  return { base: given.replace(/\/+$/, ''), cause: null, redirect };
}

/** Reads one repository with one token. The token is sent, never echoed anywhere. */
export async function readRepo(
  endpoint: { readonly base: string; readonly redirect: RedirectMode },
  token: string,
  owner: string,
  name: string,
  signal?: AbortSignal | undefined,
): Promise<RepoLookup> {
  const url = `${endpoint.base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: endpoint.redirect,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'nova',
        authorization: `Bearer ${token}`,
      },
      signal:
        signal === undefined
          ? AbortSignal.timeout(TIMEOUT_MS)
          : AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]),
    });
  } catch (error) {
    const cause = error instanceof Error ? firstLine(error.message) : 'the request failed';
    return { status: 0, rights: null, message: cause };
  }

  if (response.status !== 200) {
    return { status: response.status, rights: null, message: await messageOf(response) };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: response.status, rights: null, message: 'the answer was not JSON' };
  }
  return { status: 200, rights: rightsOf(body), message: null };
}

/** `permissions.admin` and `permissions.push` from a repository body; both false when absent. */
function rightsOf(body: unknown): RepoRights {
  if (typeof body !== 'object' || body === null) return { admin: false, push: false };
  const permissions = (body as Record<string, unknown>)['permissions'];
  if (typeof permissions !== 'object' || permissions === null) return { admin: false, push: false };
  const fields = permissions as Record<string, unknown>;
  return { admin: fields['admin'] === true, push: fields['push'] === true };
}

/** GitHub's own message for a refused call, kept to one line. */
async function messageOf(response: Response): Promise<string> {
  try {
    const body = await response.json();
    if (typeof body === 'object' && body !== null) {
      const message = (body as Record<string, unknown>)['message'];
      if (typeof message === 'string' && message.trim() !== '') return firstLine(message);
    }
  } catch {
    // The body was empty or was not JSON; the status alone is the message.
  }
  return '';
}
