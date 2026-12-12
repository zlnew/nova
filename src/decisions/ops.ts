/**
 * The service operations of an owner decision.
 *
 * `decision.prepare` and `decision.commit` are the only way an owner decision is reached, and
 * they answer one client: the command-line tool on an interactive terminal. A request marked
 * as coming from an agent, or a commit that claims a route other than the terminal, is
 * refused and the attempt is written to the event chain, so an attempt to decide by another
 * route is visible afterwards. A name that is no decision this service answers is refused
 * without a record, because nothing was attempted.
 */
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { decisionRefusedError, usageError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import { withTx } from '../store/db.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { challengeTarget, commitDecision, openChallenge, prepareDecision, type Challenge, type CommitRequest, type PrepareRequest } from './challenge.ts';
import type { DecisionEnv, DecisionKinds, DecisionRoute, DecisionValues } from './kinds.ts';
import { DECISION_COMMIT, DECISION_OPS, DECISION_PREPARE, normalizeOperationName } from './names.ts';
import { needsDecisions } from './needs.ts';
import { createBlobStore } from '../store/blobs.ts';
import { judgePassphrase, PASSPHRASE_RESET_KIND, type PassphraseRefusal, type PassphraseVerdict } from '../ui/passphrase.ts';

/** What a kind may reach beside the database: the state directory's blob store. */
export function envOf(context: ServiceContext): DecisionEnv {
  return { blobs: createBlobStore(join(context.info.home, 'blobs')) };
}

/** The one route this API serves; the UI posts on its own listener. */
const API_ROUTE: DecisionRoute = 'terminal';

function bodyOf(request: ServiceRequest): Record<string, unknown> {
  const body = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw usageError(
      `${request.op} expects one JSON object.`,
      `Send ${request.op === DECISION_PREPARE ? '{"kind": …, "subject": …, "input": {…}}' : '{"challenge_id": …, "route": "terminal", "typed": …}'}.`,
    );
  }
  return body as Record<string, unknown>;
}

function text(body: Record<string, unknown>, field: string, op: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError(`${op} needs a non-empty "${field}".`, `Send "${field}" as a string.`);
  }
  return value.trim();
}

function optionalText(body: Record<string, unknown>, field: string, op: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw usageError(`${op} expects "${field}" to be a string.`, `Send "${field}" as text.`);
  }
  return value;
}

function optionalObject(body: Record<string, unknown>, field: string, op: string): DecisionValues | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`${op} expects "${field}" to be a JSON object.`, `Send "${field}" as {"…": …}.`);
  }
  return value as DecisionValues;
}

function routeOf(body: Record<string, unknown>, op: string): DecisionRoute {
  const value = body['route'];
  if (value === 'terminal' || value === 'ui') return value;
  throw usageError(`${op} expects "route" to be "ui" or "terminal".`, 'Send "route": "terminal" from an interactive terminal.');
}

interface Attempt {
  readonly kind: string;
  readonly subject: string;
  readonly route: string;
}

/** What was attempted, as far as the request says, for the refusal record. */
function attempted(request: ServiceRequest, context: ServiceContext): Attempt {
  const body = typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {};
  const field = (name: string): string => (typeof body[name] === 'string' ? (body[name] as string) : '');
  const challengeId = field('challenge_id');
  const target = challengeId === '' ? undefined : challengeTarget(context.db, challengeId);
  // A kind the request spelled as a tool name is recorded under its canonical spelling.
  const rawKind = target?.kind ?? field('kind');
  return {
    kind: rawKind === '' ? '' : (normalizeOperationName(rawKind) ?? rawKind),
    subject: target?.subject ?? field('subject'),
    route: request.client === 'mcp' ? 'mcp' : field('route') === 'ui' ? 'ui' : 'cli',
  };
}

/** True when a name is one of the decisions this service answers: a kind it serves, or an operation. */
function isOwnerOperation(kinds: DecisionKinds, name: string): boolean {
  return kinds.get(name) !== undefined || DECISION_OPS.includes(name);
}

/** Writes the refusal to the chain, then refuses. The record survives the error. */
function refuse(request: ServiceRequest, context: ServiceContext, message: string, hint: string): never {
  const attempt = attempted(request, context);
  withTx(context.db, (tx) => {
    appendEvent(tx, {
      actor: `agent:${request.client}`,
      route: attempt.route,
      type: 'decision.refused',
      subject: attempt.subject,
      data: { op: request.op, kind: attempt.kind, client: request.client },
    });
  });
  context.log.write({
    level: 'warn',
    event: 'decision.refused',
    op: request.op,
    client: request.client,
    kind: attempt.kind,
    subject: attempt.subject,
  });
  throw decisionRefusedError(message, hint);
}

/** A verdict that refused: the only kind that leaves a record. */
type RefusedVerdict = Extract<PassphraseVerdict, { accepted: false }>;

/**
 * The passphrase behind every terminal owner decision (FR-803.2).
 *
 * The check is the service's, in `decision.commit`, so a client that reaches the socket
 * without the command cannot commit. It reads the challenge first, in the order the commit
 * reads it, so a challenge that can no longer be used refuses as itself rather than as a
 * passphrase typed against it. The reset is the one exception: it is the way back from a
 * forgotten passphrase (FR-801.2), so it never asks for the one in force.
 *
 * Nothing here records what was typed. The event and the log carry the fact of the attempt
 * and its reason, which is what the lockout counts (NFR-02.4, NFR-03.4). A wrong passphrase
 * writes its attempt and that event in one transaction, so a stop between them cannot leave a
 * strike the chain never recorded.
 */
function assertTerminalPassphrase(
  context: ServiceContext,
  challengeId: string,
  body: Record<string, unknown>,
  op: string,
): void {
  const now = new Date();
  const challenge = openChallenge(context.db, challengeId, now);
  if (challenge.kind === PASSPHRASE_RESET_KIND) return;

  const typed = body['passphrase'];
  if (typeof typed !== 'string') {
    throw decisionRefusedError(
      `${op} needs the passphrase typed after the digest.`,
      'Run the command in your terminal: it asks for the digest, then for the passphrase.',
    );
  }

  const verdict = judgePassphrase(context.db, typed, now, (tx, attempt) => {
    appendPassphraseRefusal(tx, challenge, 'wrong', attempt.recent, now);
  });
  if (verdict.accepted) return;

  // An unset or a locked passphrase wrote nothing to the lockout, so its event stands alone.
  if (verdict.reason !== 'wrong') {
    withTx(context.db, (tx) => {
      appendPassphraseRefusal(tx, challenge, verdict.reason, verdict.recorded, now);
    });
  }

  context.log.write({
    level: 'warn',
    event: 'terminal.passphrase.rejected',
    reason: verdict.reason,
    kind: challenge.kind,
    subject: challenge.subject,
    challenge_id: challenge.id,
    recorded: verdict.recorded,
  });
  throw passphraseRefusal(verdict);
}

/**
 * Appends one refusal event: the fact, never the typed text (NFR-02.4).
 *
 * It takes the caller's transaction, so a wrong passphrase's event and the attempt it explains
 * are written together (NFR-03.4).
 */
function appendPassphraseRefusal(
  tx: DatabaseSync,
  challenge: Challenge,
  reason: PassphraseRefusal,
  recorded: number,
  now: Date,
): void {
  appendEvent(tx, {
    actor: 'owner',
    route: 'terminal',
    type: 'terminal.passphrase.rejected',
    subject: challenge.subject,
    data: { reason, kind: challenge.kind, challenge_id: challenge.id, recorded },
    at: now.toISOString(),
    now,
  });
}

/** The refusal a verdict leaves, each naming what to do next (NFR-13.3). */
function passphraseRefusal(verdict: RefusedVerdict): Error {
  if (verdict.reason === 'unset') {
    return decisionRefusedError(
      'No passphrase is set, so no owner decision can be recorded.',
      'Set one in an interactive terminal: "nova passphrase set".',
    );
  }
  if (verdict.reason === 'locked') {
    return decisionRefusedError(
      `Terminal decisions are locked until ${String(verdict.until)} after ${verdict.recorded} wrong passphrases.`,
      'Wait for the lockout to end, or reset the passphrase in your terminal: "nova passphrase reset".',
    );
  }
  return decisionRefusedError(
    'That is not the passphrase that was set.',
    'Type the passphrase from the terminal where it was set; a forgotten one is reset there with "nova passphrase reset".',
  );
}

/**
 * The two decision operations. A service serves the kinds it is started with; a kind that
 * only a test registers therefore cannot be prepared by any real start.
 */
export function decisionHandlers(kinds: DecisionKinds): Record<string, ServiceHandler> {
  return {
    [DECISION_PREPARE]: (request, context) => {
      if (request.client !== 'cli') {
        // An agent may spell an owner decision as a tool. The attempt is recorded once the
        // name is one this service decides; a name that is none is refused without a record,
        // because no decision was asked for.
        const requested = bodyOf(request)['kind'];
        const kind = typeof requested === 'string' ? normalizeOperationName(requested) : undefined;
        if (kind === undefined || !isOwnerOperation(kinds, kind)) {
          throw usageError(
            `${request.op} through ${request.client} names no owner decision of this service.`,
            'An agent makes the agent operations; an owner decision is made in the owner\'s terminal.',
          );
        }
        refuse(
          request,
          context,
          `An owner decision cannot be prepared through ${request.client}.`,
          'Make the decision in your terminal, where nova prints what it changes and asks for the digest.',
        );
      }
      const body = bodyOf(request);
      const prepare: PrepareRequest = {
        kind: text(body, 'kind', request.op),
        subject: text(body, 'subject', request.op),
        input: optionalObject(body, 'input', request.op),
      };
      return prepareDecision(kinds, context.db, prepare, envOf(context));
    },

    [DECISION_COMMIT]: (request, context) => {
      if (request.client !== 'cli') {
        refuse(
          request,
          context,
          `An owner decision cannot be committed through ${request.client}.`,
          'Make the decision in your terminal, where nova asks for the digest.',
        );
      }
      const body = bodyOf(request);
      const route = routeOf(body, request.op);
      if (route !== API_ROUTE) {
        refuse(
          request,
          context,
          `A "${route}" decision is not committed through the API.`,
          'The UI commits on its own listener; the API carries the terminal route only.',
        );
      }
      const challengeId = text(body, 'challenge_id', request.op);
      assertTerminalPassphrase(context, challengeId, body, request.op);
      const commit: CommitRequest = {
        challenge_id: challengeId,
        route,
        typed: optionalText(body, 'typed', request.op),
        note: optionalText(body, 'note', request.op),
      };
      return commitDecision(kinds, context.db, commit, envOf(context));
    },
  };
}

/**
 * The reads over owner decisions: what is waiting, in one list.
 *
 * A list is not a decision, so it answers any client; nothing here changes a row.
 */
export function decisionListHandlers(): Record<string, ServiceHandler> {
  return {
    'decisions.list': (_request, context) => needsDecisions(context.db, envOf(context)),
  };
}
