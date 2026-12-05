/**
 * The UI's own address, and the headers that prove a request came from it.
 *
 * A decision posted to the listener changes state, so it is accepted only when the browser
 * says the request came from the page the UI itself served: the `Host` header names this
 * listener, the `Origin` header names the same scheme, host and port, and `Sec-Fetch-Site`,
 * when the browser sends one, says `same-origin` (NFR-03.3). A page rendered by someone else,
 * a DNS-rebinding host, or a form on another site therefore cannot commit a decision.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { refusedError } from '../core/errors.ts';

/** The one address the UI ever binds. */
export const UI_HOST = '127.0.0.1';

/** The `Host` header value this listener answers to. */
export function uiHost(port: number): string {
  return `${UI_HOST}:${port}`;
}

/** The `Origin` header value of a page this listener served. */
export function uiOrigin(port: number): string {
  return `http://${uiHost(port)}`;
}

function headerOf(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

/** Refuses a request whose `Host` is not this listener. */
export function assertOwnHost(headers: IncomingHttpHeaders, port: number): void {
  const host = headerOf(headers, 'host');
  if (host === uiHost(port)) return;
  throw refusedError(
    `This request names ${host ?? 'no host'}, not the UI's own address ${uiHost(port)}.`,
    `Open the UI at http://${uiHost(port)}/ and decide from there.`,
  );
}

/**
 * Refuses a decision request that a browser did not send from the UI's own page: `Origin`
 * must name this listener, and `Sec-Fetch-Site` must be absent or `same-origin`.
 */
export function assertSameOriginDecision(headers: IncomingHttpHeaders, port: number): void {
  assertOwnHost(headers, port);

  const origin = headerOf(headers, 'origin');
  if (origin !== uiOrigin(port)) {
    throw refusedError(
      `This decision came from ${origin ?? 'no origin'}, not from ${uiOrigin(port)}.`,
      'Decide from the decision page the UI served; a request from another origin is refused.',
    );
  }

  const site = headerOf(headers, 'sec-fetch-site');
  if (site !== undefined && site !== 'same-origin') {
    throw refusedError(
      `This decision is marked "${site}", which is not a same-origin request.`,
      'Decide from the decision page the UI served.',
    );
  }
}
