/**
 * The service operations of the passphrase.
 *
 * `passphrase.set` is the only way the stored secret is written, and it carries the new
 * passphrase in its body — over the owner-only socket, straight into a salted hash. Nothing
 * here writes the value anywhere else: not to an event, not to the log, not to the challenge
 * table. The command that has a terminal is the caller; a request marked as an agent's is
 * refused and the attempt is recorded.
 */
import { decisionRefusedError, usageError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import { withTx } from '../store/db.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { PASSPHRASE_SUBJECT, setPassphrase, type SetPassphraseResult } from './passphrase.ts';

function bodyOf(request: ServiceRequest): Record<string, unknown> {
  const body = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw usageError(
      `${request.op} expects one JSON object.`,
      'Send {"new": "…"} with the current passphrase or a reset decision when one is needed.',
    );
  }
  return body as Record<string, unknown>;
}

function text(body: Record<string, unknown>, field: string, op: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value === '') {
    throw usageError(`${op} needs a non-empty "${field}".`, `Send "${field}" as a string.`);
  }
  return value;
}

function optionalText(body: Record<string, unknown>, field: string, op: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw usageError(`${op} expects "${field}" to be a string.`, `Send "${field}" as text.`);
  }
  return value === '' ? undefined : value;
}

/** Records an attempt to reach an owner-only op from an agent, then lets the caller refuse. */
function recordAgentAttempt(request: ServiceRequest, context: ServiceContext): void {
  withTx(context.db, (tx) => {
    appendEvent(tx, {
      actor: `agent:${request.client}`,
      route: request.client,
      type: 'passphrase.refused',
      subject: PASSPHRASE_SUBJECT,
      data: { op: request.op, client: request.client },
    });
  });
  context.log.write({ level: 'warn', event: 'passphrase.refused', op: request.op, client: request.client });
}

export function passphraseHandlers(): Record<string, ServiceHandler> {
  return {
    'passphrase.set': (request, context): SetPassphraseResult => {
      if (request.client !== 'cli') {
        recordAgentAttempt(request, context);
        throw decisionRefusedError(
          `The passphrase cannot be set through ${request.client}.`,
          'Set it in your terminal: "nova passphrase set".',
        );
      }

      const body = bodyOf(request);
      const result = setPassphrase(context.db, {
        next: text(body, 'new', request.op),
        current: optionalText(body, 'current', request.op),
        resetDecision: optionalText(body, 'reset_decision', request.op),
        now: new Date(),
      });

      context.log.write({
        level: 'info',
        event: 'passphrase.set',
        via: result.via,
        created: result.created,
      });
      return result;
    },
  };
}
