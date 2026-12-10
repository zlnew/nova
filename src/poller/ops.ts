/**
 * The read over outside work.
 *
 * A list is not a decision, so it answers any client; acknowledging a change is an owner
 * decision and is not here — it is prepared and committed through the decision machinery, which
 * only an interactive terminal reaches.
 */
import { usageError } from '../core/errors.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { listOutsideWork } from './outside.ts';

/** The one read: every recorded change, or only the ones nobody has acknowledged. */
export const outsideOpHandlers: Record<string, ServiceHandler> = {
  'outside.list': (request: ServiceRequest, context: ServiceContext) => {
    const body = request.body;
    if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
      throw usageError(`The ${request.op} body must be a JSON object.`, 'Send one JSON object, or no body.');
    }
    const open = (body as Record<string, unknown> | undefined | null)?.['open'] === true;
    return listOutsideWork(context.db, { open });
  },
};
