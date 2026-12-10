/**
 * The reads over waivers.
 *
 * A list is not a decision, so it answers any client; nothing here writes a row. Granting and
 * revoking are owner decisions and are not here: they are prepared and committed through the
 * decision machinery, which only an interactive terminal reaches.
 */
import { usageError } from '../core/errors.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { listWaivers } from './live.ts';

/** The one read: every waiver, or only the ones that count now. */
export function waiverOpHandlers(): Record<string, ServiceHandler> {
  return {
    'waiver.list': (request: ServiceRequest, context: ServiceContext) => {
      const body = request.body;
      if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
        throw usageError(`The ${request.op} body must be a JSON object.`, 'Send one JSON object, or no body.');
      }
      const live = (body as Record<string, unknown> | undefined | null)?.['live'] === true;
      return listWaivers(context.db, { live, now: new Date() });
    },
  };
}
