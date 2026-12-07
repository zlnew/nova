/**
 * The service operations of tasks.
 *
 * Creating a task is one op, so the command line and any other client go through the same
 * validation and the same event. Listing and showing are reads. Claiming a task, reading its
 * package, adding a note and releasing it are the lease ops: the claim takes no lease, and the
 * other three are refused unless the caller names the one it holds. The one exception is a
 * note: without a lease it is the owner's, which only the terminal may write, because a tool
 * call always carries the lease it holds. Approval and cancellation are owner decisions, so
 * they are not here: they are prepared and committed through the decision machinery, which
 * only an interactive terminal reaches.
 */
import { refusedError, usageError } from '../core/errors.ts';
import { envOf } from '../decisions/ops.ts';
import { lastFailureOf } from '../runner/evidence.ts';
import { layoutOf } from '../service/home.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { createTask } from './create.ts';
import { addNote, claimTask, releaseTask, taskContext } from './leases.ts';
import { listTasks, showTask } from './read.ts';
import { loadTask } from './store.ts';
import { submitTask } from './submit.ts';

/**
 * How long a create an agent asked for may wait on the remote.
 *
 * A tool call has ten seconds in total, and the service owns the write: it stops waiting well
 * before the client does, so a call that ran long is refused and leaves no task behind rather
 * than finishing after the caller gave up.
 */
export const AGENT_REMOTE_TIMEOUT_MS = 3_500;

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
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** A field the op cannot answer without. */
function requiredText(body: Body, name: string, op: string): string {
  const value = text(body, name);
  if (value === undefined) {
    throw usageError(`The ${op} body needs "${name}".`, 'This is a client bug: the command must send the field.');
  }
  return value;
}

/** A list field: an array of strings, or a single string. */
function list(body: Body, name: string, op: string): string[] {
  const value = body[name];
  if (value === undefined || value === null) return [];
  const entries = Array.isArray(value) ? value : [value];
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      throw usageError(`The ${op} body field "${name}" must be a list of strings.`, 'This is a client bug: send strings.');
    }
  }
  return entries as string[];
}

/** Who caused the change, as the event records it. */
function actorOf(request: ServiceRequest): string {
  return request.client === 'mcp' ? 'agent:nova' : 'owner';
}

/** How the change arrived, as the event records it. */
function routeOf(request: ServiceRequest): string {
  return request.client === 'mcp' ? 'mcp' : 'terminal';
}

export const taskOpHandlers: Record<string, ServiceHandler> = {
  'task.create': async (request, context) => {
    const body = bodyOf(request);
    const created = await createTask(context.db, {
      project: text(body, 'project'),
      repo: text(body, 'repo'),
      cwd: text(body, 'cwd') ?? process.cwd(),
      objective: requiredText(body, 'objective', request.op),
      req_ids: list(body, 'req_ids', request.op),
      maintenance_reason: text(body, 'maintenance_reason'),
      source: requiredText(body, 'source', request.op),
      target: requiredText(body, 'target', request.op),
      create_target: body['create_target'] === true,
      // A create that must make the target branch pushes from the service's own bare clone, the
      // one the runs and the publish step work in; the owner's working copy is never pushed to.
      clones: layoutOf(context.info.home).clones,
      depends_on: list(body, 'depends_on', request.op),
      allowed_paths: list(body, 'allowed_paths', request.op),
      actor: actorOf(request),
      route: routeOf(request),
      env: envOf(context),
      git: {
        env: process.env,
        timeoutMs: request.client === 'mcp' ? AGENT_REMOTE_TIMEOUT_MS : undefined,
      },
      deadline: request.deadline,
    });
    return { key: created.key, state: created.state };
  },

  'task.list': (request, context) => {
    const body = bodyOf(request);
    return {
      tasks: listTasks(context.db, {
        state: text(body, 'state'),
        ready: body['ready'] === true,
        project: text(body, 'project'),
        repo: text(body, 'repo'),
        cwd: text(body, 'cwd') ?? process.cwd(),
      }),
    };
  },

  'task.status': (request, context) => {
    const body = bodyOf(request);
    const task = loadTask(context.db, requiredText(body, 'key', request.op));
    const shown = showTask(context.db, task.key);
    return {
      key: task.key,
      state: shown.state,
      pr: shown.pr,
      failures: shown.failures,
      // Read from the stored evidence of the last failed run, never from a package: the
      // summary is the one the service recorded when it judged the commit.
      last_failure: lastFailureOf(context.db, task.id),
    };
  },

  'task.show': (request, context) => {
    const body = bodyOf(request);
    return showTask(context.db, requiredText(body, 'key', request.op));
  },

  'task.claim': (request, context) => {
    const body = bodyOf(request);
    return claimTask(context.db, {
      key: requiredText(body, 'key', request.op),
      agent: text(body, 'agent'),
      fallback_agent: request.client === 'mcp' ? 'nova' : 'cli',
      route: routeOf(request),
      env: envOf(context),
    });
  },

  'task.context': (request, context) => {
    const body = bodyOf(request);
    return taskContext(context.db, {
      key: requiredText(body, 'key', request.op),
      lease_id: requiredText(body, 'lease_id', request.op),
      env: envOf(context),
    });
  },

  'task.note': (request, context) => {
    const body = bodyOf(request);
    const lease = text(body, 'lease_id');
    // A tool call always carries the lease it holds; a note without one is the owner's, and
    // only the owner in a terminal writes one.
    if (lease === undefined && request.client !== 'cli') {
      throw refusedError(
        `A note made through ${request.client} has to name the lease it holds.`,
        'Send the lease id the claim answered with; only the owner in a terminal writes a note without one.',
      );
    }
    return addNote(context.db, {
      key: requiredText(body, 'key', request.op),
      lease_id: lease,
      text: requiredText(body, 'text', request.op),
      env: envOf(context),
    });
  },

  'task.submit': async (request, context) => {
    const body = bodyOf(request);
    const submitted = await submitTask(context.db, {
      key: requiredText(body, 'key', request.op),
      lease_id: requiredText(body, 'lease_id', request.op),
      commit: requiredText(body, 'commit', request.op),
      summary: text(body, 'summary'),
      route: routeOf(request),
      env: envOf(context),
      layout: layoutOf(context.info.home),
      git: {
        env: process.env,
        ...(request.client === 'mcp' ? { timeoutMs: AGENT_REMOTE_TIMEOUT_MS } : {}),
      },
      ...(request.deadline === undefined ? {} : { deadline: request.deadline }),
    });
    // The run is queued and the caller is answered; the worker starts it now rather than at
    // the next idle look at the queue.
    context.runs?.wake();
    return submitted;
  },

  'task.release': (request, context) => {
    const body = bodyOf(request);
    return releaseTask(context.db, {
      key: requiredText(body, 'key', request.op),
      lease_id: requiredText(body, 'lease_id', request.op),
      route: routeOf(request),
      env: envOf(context),
    });
  },
};
