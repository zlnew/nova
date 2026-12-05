/**
 * The read operations of a repo's config.
 *
 * Approval is not here: it is an owner decision, prepared and committed through the decision
 * API so it can only be taken in the owner's terminal. These two ops answer what binds now
 * and how the working copy differs from it.
 */
import { join } from 'node:path';
import { usageError } from '../core/errors.ts';
import { resolveRepo } from '../registry/store.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { createBlobStore } from '../store/blobs.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { configDiff, showConfig } from './approved.ts';

type Body = Record<string, unknown>;

function bodyOf(request: ServiceRequest): Body {
  const value = request.body;
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`The ${request.op} body must be a JSON object.`, 'Send one JSON object, or no body.');
  }
  return value as Body;
}

function text(body: Body, name: string): string | undefined {
  const value = body[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The state directory's blob store, where approved bytes live. */
function envOf(context: ServiceContext): DecisionEnv {
  return { blobs: createBlobStore(join(context.info.home, 'blobs')) };
}

/** The repo the command is about: named, or the one containing the folder it ran in. */
function repoIdOf(request: ServiceRequest, context: ServiceContext): string {
  const body = bodyOf(request);
  const resolved = resolveRepo(context.db, { ref: text(body, 'repo'), cwd: text(body, 'cwd') ?? process.cwd() });
  return resolved.repo.id;
}

export const configOpHandlers: Record<string, ServiceHandler> = {
  'config.show': (request, context) => showConfig(context.db, envOf(context), repoIdOf(request, context)),

  'config.diff': (request, context) => configDiff(context.db, envOf(context), repoIdOf(request, context)),
};
