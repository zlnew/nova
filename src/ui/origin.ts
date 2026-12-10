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
import { refusedError, usageError } from '../core/errors.ts';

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

/**
 * The origins the owner allowed besides the UI's own address (FR-804.5).
 *
 * The listener still binds 127.0.0.1 only. An allowed origin is how a reverse proxy on the same
 * machine, such as `tailscale serve`, shows up in the `Host` and `Origin` headers; it names the
 * page the owner reaches the UI by and nothing else.
 */
export interface UiAllowance {
  /** `http(s)://host[:port]`, as a browser sends it in `Origin`. */
  readonly origins: ReadonlySet<string>;
  /** The `host[:port]` of each origin, as a browser sends it in `Host`. */
  readonly hosts: ReadonlySet<string>;
}

/** No origin beyond the UI's own. */
export const NO_ALLOWANCE: UiAllowance = { origins: new Set(), hosts: new Set() };

/**
 * Turns the values of `--allow-origin` into an allowance, or refuses the first that is not a
 * bare `http` or `https` origin: a path, a query, a fragment, a user name, a wildcard or `null`.
 */
export function parseAllowedOrigins(values: readonly string[]): UiAllowance {
  const origins = new Set<string>();
  const hosts = new Set<string>();
  for (const value of values) {
    const bad = (why: string): never => {
      throw usageError(
        `--allow-origin ${JSON.stringify(value)} is not an origin: ${why}.`,
        'Pass a bare origin such as https://nova.example.ts.net:7477, with its scheme and no path.',
      );
    };
    if (value.includes('*') || value.includes('%')) bad('a wildcard or an encoded character is not allowed');
    if (/[?#@]/.test(value)) bad('it must not carry a user name, a query or a fragment');
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return bad('it cannot be read as a URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') bad('the scheme must be http or https');
    if (url.username !== '' || url.password !== '') bad('it must not carry a user name');
    if (url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) bad('it must not carry a path, a query or a fragment');
    if (url.hostname === '') bad('it has no host');
    origins.add(url.origin);
    hosts.add(url.host);
  }
  return { origins, hosts };
}

function headerOf(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

/** Refuses a request whose `Host` is neither this listener nor a host the owner allowed. */
export function assertOwnHost(headers: IncomingHttpHeaders, port: number, allowed: UiAllowance = NO_ALLOWANCE): void {
  const host = headerOf(headers, 'host')?.toLowerCase();
  if (host === uiHost(port) || (host !== undefined && allowed.hosts.has(host))) return;
  throw refusedError(
    `This request names ${host ?? 'no host'}, not the UI's own address ${uiHost(port)}.`,
    `Open the UI at http://${uiHost(port)}/ and decide from there, or start nova with --allow-origin for the address you use.`,
  );
}

/**
 * Refuses a decision request that a browser did not send from the UI's own page: `Origin`
 * must name this listener, and `Sec-Fetch-Site` must be absent or `same-origin`.
 */
export function assertSameOriginDecision(headers: IncomingHttpHeaders, port: number, allowed: UiAllowance = NO_ALLOWANCE): void {
  assertOwnHost(headers, port, allowed);

  const origin = headerOf(headers, 'origin')?.toLowerCase();
  const host = headerOf(headers, 'host')?.toLowerCase();
  // The origin must be the page the request was made from: the UI's own, or an allowed one whose
  // host is the very `Host` the request names, so an allowed origin cannot vouch for another host.
  const ownPage = origin === uiOrigin(port) && host === uiHost(port);
  const allowedPage = origin !== undefined && allowed.origins.has(origin) && host !== undefined && new URL(origin).host === host;
  if (!ownPage && !allowedPage) {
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
