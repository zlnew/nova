/**
 * The two replies a tool call can produce.
 *
 * Both carry exactly one text block holding the service envelope, so an agent parses one shape
 * on the way in and out. A refusal is a result with `isError`, never a dead stream: the agent
 * reads why and corrects itself.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toNovaError } from '../core/errors.ts';

/** The `data` half of a successful call. */
export function successResult(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: true, data: data ?? null }) }],
  };
}

/** The `error` half of a refused call. */
export function errorResult(error: unknown): CallToolResult {
  const failure = toNovaError(error);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: { code: failure.code, message: failure.message, hint: failure.hint ?? '' },
        }),
      },
    ],
  };
}
