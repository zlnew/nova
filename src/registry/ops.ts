/**
 * Service operations for workspaces, projects and repos.
 *
 * The CLI holds no database code, so every registration is one of these ops. A handler
 * validates the body, then calls the store, which writes the row and its event together.
 */
import { join } from 'node:path';
import { usageError } from '../core/errors.ts';
import { GitHubAccounts } from '../github/accounts.ts';
import { createBlobStore } from '../store/blobs.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { refreshTargets } from './targets.ts';
import {
  addProject,
  addRepo,
  addWorkspace,
  listProjects,
  listRepos,
  listWorkspaces,
  removeWorkspace,
  resolveRepo,
  setRepoAccount,
  showProject,
} from './store.ts';

type Body = Record<string, unknown>;

function bodyOf(request: ServiceRequest): Body {
  const value = request.body;
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`The ${request.op} body must be a JSON object.`, 'Send one JSON object, or no body.');
  }
  return value as Body;
}

function text(body: Body, name: string, op: string, required: boolean): string | undefined {
  const value = body[name];
  if (value === undefined || value === null) {
    if (required) {
      throw usageError(`The ${op} body needs "${name}".`, 'This is a client bug: the command must send the field.');
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw usageError(`The ${op} body field "${name}" must be a string.`, 'This is a client bug: send a string.');
  }
  return value;
}

function actorOf(request: ServiceRequest): string {
  return request.client === 'mcp' ? 'agent:nova' : 'owner';
}

function routeOf(request: ServiceRequest): string {
  return request.client === 'mcp' ? 'mcp' : 'terminal';
}

function cwdOf(body: Body, request: ServiceRequest): string {
  return text(body, 'cwd', request.op, false) ?? process.cwd();
}

export const registryOpHandlers: Record<string, ServiceHandler> = {
  'workspace.add': (request, context) => {
    const body = bodyOf(request);
    return addWorkspace(context.db, {
      path: text(body, 'path', request.op, true) as string,
      cwd: cwdOf(body, request),
      name: text(body, 'name', request.op, false),
      actor: actorOf(request),
      route: routeOf(request),
    });
  },

  'workspace.list': (_request, context) => listWorkspaces(context.db),

  'workspace.remove': (request, context) => {
    const body = bodyOf(request);
    return removeWorkspace(context.db, {
      name: text(body, 'name', request.op, false),
      cwd: cwdOf(body, request),
      actor: actorOf(request),
      route: routeOf(request),
    });
  },

  'project.add': (request, context) => {
    const body = bodyOf(request);
    return addProject(context.db, {
      slug: text(body, 'slug', request.op, true) as string,
      workspace: text(body, 'workspace', request.op, true) as string,
      title: text(body, 'title', request.op, false),
      prefix: text(body, 'prefix', request.op, false),
      actor: actorOf(request),
      route: routeOf(request),
    });
  },

  'project.list': (request, context) => listProjects(context.db, text(bodyOf(request), 'workspace', request.op, false)),

  'project.show': (request, context) =>
    showProject(context.db, text(bodyOf(request), 'slug', request.op, true) as string),

  'repo.add': (request, context) => {
    const body = bodyOf(request);
    return addRepo(context.db, {
      path: text(body, 'path', request.op, true) as string,
      cwd: cwdOf(body, request),
      project: text(body, 'project', request.op, true) as string,
      account: text(body, 'account', request.op, false),
      env: process.env,
      accounts: new GitHubAccounts({ env: process.env }),
      actor: actorOf(request),
      route: routeOf(request),
    });
  },

  'repo.account': (request, context) => {
    const body = bodyOf(request);
    return setRepoAccount(context.db, {
      ref: text(body, 'id', request.op, true) as string,
      login: text(body, 'login', request.op, true) as string,
      cwd: cwdOf(body, request),
      env: process.env,
      accounts: new GitHubAccounts({ env: process.env }),
      actor: actorOf(request),
      route: routeOf(request),
    });
  },

  'repo.list': (request, context) => listRepos(context.db, text(bodyOf(request), 'project', request.op, false)),

  'repo.show': (request, context) => {
    const body = bodyOf(request);
    return resolveRepo(context.db, { ref: text(body, 'ref', request.op, false), cwd: cwdOf(body, request) });
  },

  // Reading the list reads each target's protection first, so what is shown is what GitHub
  // enforces now: a rule the owner approved into a branch is the moment a target appears.
  'target.list': (_request, context) => {
    const env = process.env;
    return refreshTargets(
      context.db,
      { env, accounts: new GitHubAccounts({ env }), blobs: createBlobStore(join(context.info.home, 'blobs')) },
      {
        actor: 'service',
        route: 'service',
        report: (note) => context.log.write({ level: 'warn', event: note.event, repo: note.repo, cause: note.cause }),
      },
    );
  },
};
