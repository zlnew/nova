import type { FakeGitHub } from './github.ts';

export interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
}

export interface CallOptions {
  method?: string;
  /** The token the request is made with; without one the request is unauthenticated. */
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * One request to the fake over loopback.
 *
 * `GET` unless a body is given, so a read and a write each look like what the service
 * sends. The answer keeps the raw text as well as the parsed body: a `304` has none.
 */
export async function call(fake: FakeGitHub, path: string, options: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    ...options.headers,
  };
  if (options.token !== undefined) headers['authorization'] = `Bearer ${options.token}`;

  const init: RequestInit = { method: options.method ?? (options.body === undefined ? 'GET' : 'POST'), headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }

  const response = await fetch(`${fake.url}${path}`, init);
  const text = await response.text();
  let json: unknown;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}
