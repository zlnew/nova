/**
 * The wire constants both halves of the API share.
 *
 * Only names and limits live here, so the CLI can import the protocol without pulling in the
 * server, and the server without pulling in the client.
 */

/** Every op lives under this prefix: `POST /v1/<op>`. */
export const API_PREFIX = '/v1/';

/** Header naming the caller: `cli` or `mcp`. */
export const CLIENT_HEADER = 'x-nova-client';

/** Header naming the calling binary's version. */
export const VERSION_HEADER = 'x-nova-version';

/**
 * Header naming the epoch millisecond after which the caller has given up.
 *
 * A write that lands after its caller was told the call failed is a write nobody asked for,
 * so the service stops before it commits once this has passed.
 */
export const DEADLINE_HEADER = 'x-nova-deadline';

/** Largest request body accepted; ops carry identifiers and small documents. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
