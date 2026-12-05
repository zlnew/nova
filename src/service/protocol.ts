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

/** Largest request body accepted; ops carry identifiers and small documents. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
