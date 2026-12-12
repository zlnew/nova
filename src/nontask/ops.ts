/**
 * The two operations that manage a pull request belonging to no task (FR-602.2).
 *
 * `pr.open` opens a pull request between two branches that already exist; `pr.adopt` takes over
 * one that is already open. Both answer one shape: what the pull request is now, or what the owner
 * still has to decide. When the matching rule names Nova, asking is an owner decision — the row is
 * not written until the decision is committed — and the answer then names the kind, subject and
 * input the command line has to decide. When the rule names the owner, any caller may ask.
 *
 * The branch a pull request comes from is never written to. Opening one is a GitHub call between
 * branches the remote already has, and adopting one is a read: there is no submission here, so
 * there is nothing to push.
 */
import { join } from 'node:path';
import {
  adoptSubject,
  apiFor,
  approvedFor,
  existingBranches,
  fromFork,
  insertManagedRow,
  liveRowForNumber,
  materializeNonTask,
  needsDecision,
  openSubject,
  readPull,
  repoNameOf,
  repoOrRefuse,
  ruleFor,
} from './manage.ts';
import { PR_ADOPT_OP, PR_OPEN_KIND, PR_OPEN_OP } from './names.ts';
import { GitHubAccounts } from '../github/accounts.ts';
import { refusedError, usageError } from '../core/errors.ts';
import type { GitHubApi, PullPayload } from '../publish/client.ts';
import { createLimiter } from '../publish/limiter.ts';
import type { PublishDeps } from '../publish/publish.ts';
import { findManagedPr } from '../runner/queue.ts';
import { resolveRepo } from '../registry/store.ts';
import type { ServiceContext } from '../service/context.ts';
import { layoutOf } from '../service/home.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { createBlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import type { DecisionRequired, PrSummary } from './manage.ts';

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
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function required(body: Body, name: string): string {
  const value = text(body, name);
  if (value === undefined) {
    throw usageError(
      `nova pr open needs --${name}.`,
      name === 'source' ? 'Pass --source <branch> and --target <branch>.' : 'Pass --target <branch>.',
    );
  }
  return value;
}

/** The pull request number an adoption is about. */
function numberArg(body: Body): number {
  const value = body['number'];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw usageError('nova pr adopt needs the pull request number.', 'Pass the number GitHub gives the pull request.');
  }
  return value;
}

/**
 * What a step reaching GitHub and the state directory reads.
 *
 * The service hands its own deps over, so the process has one limiter and one token store; a
 * context without them is one a test built itself, and gets a set of its own.
 */
function depsOf(context: ServiceContext): PublishDeps {
  if (context.publish !== undefined) return context.publish;
  const env = process.env;
  return {
    db: context.db,
    layout: layoutOf(context.info.home),
    env,
    accounts: new GitHubAccounts({ env }),
    limiter: createLimiter(),
    blobs: createBlobStore(join(context.info.home, 'blobs')),
    log: context.log,
  };
}

/**
 * The pull request a decision may adopt, with the branches GitHub reports for it.
 *
 * The terminal route and the page that starts the same decision both reach this read, so their
 * refusals cannot drift: a merged or closed pull request, or one from a fork, is not one Nova can
 * manage. The branches are what GitHub says, never what a form typed.
 */
export async function adoptablePull(
  context: ServiceContext,
  repoId: string,
  number: number,
): Promise<{ readonly pull: PullPayload; readonly source: string; readonly target: string }> {
  const deps = depsOf(context);
  const repo = repoOrRefuse(deps.db, repoId);
  const api = apiOrRefuse(deps, repoId);
  const pull = await readPull(api, number);

  if (pull.merged) {
    throw refusedError(
      `Pull request #${String(number)} is merged, so there is nothing left to manage.`,
      'Nova recognises a landing from the pull request it already has; a new one is a new ask.',
    );
  }
  if (pull.state !== 'open') {
    throw refusedError(
      `Pull request #${String(number)} is closed on GitHub.`,
      'Reopen it on GitHub first, or open a new pull request between the branches.',
    );
  }
  if (fromFork(pull, repo)) {
    throw refusedError(
      `Pull request #${String(number)} comes from a fork, not from a branch of ${repoNameOf(repo)}.`,
      'Nova verifies the commits of its own repository; a branch it does not hold is not one it can manage.',
    );
  }
  const source = pull.head.ref;
  const target = pull.base.ref;
  if (source === '' || target === '') {
    throw usageError(
      `GitHub names no branches for pull request #${String(number)}.`,
      'Check the pull request on GitHub, then try again.',
    );
  }
  return { pull, source, target };
}

/**
 * The branches a page may open between, checked the way `pr.open` checks them.
 *
 * Both entry points call `existingBranches`, so a start cannot prepare a decision for a branch the
 * repository does not have.
 */
export async function openBranchesFor(
  context: ServiceContext,
  repoId: string,
  source: string,
  target: string,
): Promise<{ readonly source: string; readonly target: string }> {
  const deps = depsOf(context);
  const repo = repoOrRefuse(deps.db, repoId);
  return existingBranches(repo, source, target, deps);
}

/** The service's account for one repo, with the pause named rather than called. */
function apiOrRefuse(deps: PublishDeps, repoId: string): GitHubApi {
  const repo = repoOrRefuse(deps.db, repoId);
  const ready = apiFor(deps, repo);
  if ('paused' in ready) {
    throw refusedError(
      `${repoNameOf(repo)} cannot reach GitHub right now: ${ready.paused}.`,
      'Nothing was written; Nova retries the repo\'s GitHub actions when the access check passes.',
    );
  }
  return ready.api;
}

/** One committed decision, or a refusal that it is not the one this ask is about. */
function assertDecision(context: ServiceContext, decisionId: string, subject: string): void {
  const row = context.db.prepare('SELECT kind, subject FROM decisions WHERE id = ?').get(decisionId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) {
    throw refusedError(
      'No decision has been made for this pull request yet.',
      'Make it in your terminal, where Nova prints what it decides and asks for the digest.',
    );
  }
  if (String(row['kind']) !== PR_OPEN_KIND || String(row['subject']) !== subject) {
    throw refusedError(
      'That decision is about something else.',
      'Prepare the decision again for this pull request.',
    );
  }
}

/** What one ask answered: what the pull request is now, or what the owner still has to decide. */
export type PrAnswer = { readonly decision_required: DecisionRequired } | PrSummary;

/** The row a decision asked for, or a refusal when the effect did not leave one. */
function decidedRowId(context: ServiceContext, decisionId: string, subject: string): string {
  assertDecision(context, decisionId, subject);
  const row = context.db
    .prepare('SELECT id FROM managed_prs WHERE decision_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(decisionId) as Record<string, unknown> | undefined;
  if (row === undefined) {
    throw refusedError(
      'That decision is recorded, but the pull request it decides is not written yet.',
      'Call again; the decision stands and nothing is recorded twice.',
    );
  }
  return String(row['id']);
}

async function open(request: ServiceRequest, context: ServiceContext): Promise<PrAnswer> {
  const body = bodyOf(request);
  const repoId = resolveRepo(context.db, {
    ref: text(body, 'repo'),
    cwd: text(body, 'cwd') ?? process.cwd(),
  }).repo.id;
  const source = required(body, 'source');
  const target = required(body, 'target');
  const deps = depsOf(context);
  const approved = approvedFor(deps, repoId);
  const rule = ruleFor(approved.config, source, target);
  const repo = repoOrRefuse(context.db, repoId);
  const branches = await existingBranches(repo, source, target, deps);
  const now = deps.now?.() ?? new Date();
  const decisionId = text(body, 'decision_id');
  const title = text(body, 'title');

  if (decisionId === undefined) {
    // A pull request already managed for these branches is the row the owner is looking for, not
    // a second one: nothing is opened over it.
    const live = context.db
      .prepare("SELECT 1 AS found FROM managed_prs WHERE repo_id = ? AND source = ? AND target = ? AND state NOT IN ('closed', 'merged')")
      .get(repoId, branches.source, branches.target);
    if (live !== undefined) {
      throw refusedError(
        `${repoNameOf(repo)} already has a managed pull request for "${branches.source}" -> "${branches.target}".`,
        'Read it with "nova pr show", or wait for it to land before asking for another one.',
      );
    }
    if (needsDecision(rule)) {
      return {
        decision_required: {
          kind: PR_OPEN_KIND,
          subject: openSubject(branches.source, branches.target),
          input: { repo: repoId, source: branches.source, target: branches.target },
        },
      };
    }
    const pr = withTx(context.db, (tx) =>
      insertManagedRow(tx, {
        repo_id: repoId,
        number: null,
        source: branches.source,
        target: branches.target,
        rule,
        adopted: false,
        decision_id: null,
        head: null,
        actor: 'service',
        route: 'cli',
        now,
      }),
    );
    const summary = await materializeNonTask(deps, pr.id, { ...(title === undefined ? {} : { title }), now });
    context.runs?.wake();
    return summary;
  }

  const prId = decidedRowId(context, decisionId, openSubject(branches.source, branches.target));
  const summary = await materializeNonTask(deps, prId, { ...(title === undefined ? {} : { title }), now });
  context.runs?.wake();
  return summary;
}

async function adopt(request: ServiceRequest, context: ServiceContext): Promise<PrAnswer> {
  const body = bodyOf(request);
  const repoId = resolveRepo(context.db, {
    ref: text(body, 'repo'),
    cwd: text(body, 'cwd') ?? process.cwd(),
  }).repo.id;
  const number = numberArg(body);
  const deps = depsOf(context);
  const { pull, source, target } = await adoptablePull(context, repoId, number);
  const approved = approvedFor(deps, repoId);
  const rule = ruleFor(approved.config, source, target);
  const now = deps.now?.() ?? new Date();
  const decisionId = text(body, 'decision_id');

  if (decisionId === undefined) {
    const live = liveRowForNumber(context.db, repoId, number);
    if (live !== undefined) {
      // A row nobody decided, on the branches GitHub now reports, may be decided again: that is
      // how a pull request retargeted onto another target the rule lets Nova merge gets the new
      // decision it needs. Every other row is already managed.
      const attachable =
        live.task_id === null && live.decision_id === null && live.source === source && live.target === target;
      if (!attachable || !needsDecision(rule)) {
        throw refusedError(
          `Pull request #${String(number)} is already managed${live.task_id === null ? '' : ' by a task'}.`,
          'Nova keeps one row for one pull request; nothing was changed.',
        );
      }
      return {
        decision_required: {
          kind: PR_OPEN_KIND,
          subject: adoptSubject(number),
          input: { repo: repoId, number, source, target },
        },
      };
    }
    if (needsDecision(rule)) {
      return {
        decision_required: {
          kind: PR_OPEN_KIND,
          subject: adoptSubject(number),
          input: { repo: repoId, number, source, target },
        },
      };
    }
    const pr = withTx(context.db, (tx) =>
      insertManagedRow(tx, {
        repo_id: repoId,
        number,
        source,
        target,
        rule,
        adopted: true,
        decision_id: null,
        head: pull.head.sha === '' ? null : pull.head.sha,
        actor: 'service',
        route: 'cli',
        now,
      }),
    );
    const summary = await materializeNonTask(deps, pr.id, { head: pull.head.sha, now });
    context.runs?.wake();
    return summary;
  }

  const prId = decidedRowId(context, decisionId, adoptSubject(number));
  const decided = findManagedPr(context.db, prId);
  if (decided === undefined) {
    throw refusedError(
      'That decision is recorded, but the pull request it decides is not written.',
      'Call again; nothing is recorded twice.',
    );
  }
  // The owner decided one pair of branches. GitHub may have been retargeted since, and the row
  // the decision wrote is about what they saw: materialising a different pair would manage a pull
  // request nobody decided.
  if (decided.source !== source || decided.target !== target) {
    throw refusedError(
      `The pull request changed on GitHub since the decision: it now joins "${source}" -> "${target}", not "${decided.source}" -> "${decided.target}".`,
      'Nothing was opened or recorded for it. Decide the pull request as it stands now.',
    );
  }
  const summary = await materializeNonTask(deps, prId, { head: pull.head.sha, now });
  context.runs?.wake();
  return summary;
}

export function nonTaskOpHandlers(): Record<string, ServiceHandler> {
  return {
    [PR_OPEN_OP]: (request, context) => open(request, context),
    [PR_ADOPT_OP]: (request, context) => adopt(request, context),
  };
}
