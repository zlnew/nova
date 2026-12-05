/**
 * The read operations of spec files.
 *
 * Approval is not here: it is an owner decision, prepared and committed through the decision
 * API so it can only be taken in the owner's terminal. These ops answer what the spec folder
 * holds, how the working copies differ from what binds, and the approved bytes of any version.
 */
import { join } from 'node:path';
import { usageError } from '../core/errors.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { resolveRepo } from '../registry/store.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { createBlobStore } from '../store/blobs.ts';
import { showSpec, specDiff, specList } from './approved.ts';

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

/** A field the op cannot answer without. */
function requiredText(body: Body, name: string, op: string): string {
  const value = text(body, name);
  if (value === undefined) {
    throw usageError(`${op} needs "${name}".`, `Pass "${name}" as text.`);
  }
  return value;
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

export const specOpHandlers: Record<string, ServiceHandler> = {
  'spec.list': (request, context) => {
    const body = bodyOf(request);
    return specList(context.db, envOf(context), repoIdOf(request, context), text(body, 'path'));
  },

  'spec.show': (request, context) => {
    const body = bodyOf(request);
    return showSpec(
      context.db,
      envOf(context),
      repoIdOf(request, context),
      requiredText(body, 'path', request.op),
      text(body, 'digest'),
    );
  },

  'spec.diff': (request, context) => {
    const body = bodyOf(request);
    return specDiff(context.db, envOf(context), repoIdOf(request, context), text(body, 'path'));
  },
};
