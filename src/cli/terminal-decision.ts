/**
 * The terminal route of an owner decision.
 *
 * It refuses unless stdin and stdout are both terminals, prints what the decision is about,
 * and asks for exactly one thing: the digest that was printed with it. The passphrase is
 * never asked for here, because a terminal decision is the owner sitting in front of the
 * machine. Commands that own a decision kind call this and do nothing else themselves.
 */
import { createInterface } from 'node:readline/promises';
import { decisionRefusedError } from '../core/errors.ts';
import type { DecisionRoute, DecisionValues, ShownDecision } from '../decisions/kinds.ts';
import { renderDecision } from '../decisions/render.ts';
import { callService } from './client.ts';

/** The service answer to `decision.prepare`. */
interface PreparedPayload {
  readonly challenge_id: string;
  readonly shown: ShownDecision;
  readonly digest: string;
  readonly expires_at: string;
}

/** The service answer to `decision.commit`. */
export interface DecideResult {
  readonly decision_id: string;
  readonly kind: string;
  readonly subject: string;
  readonly route: DecisionRoute;
  readonly digest: string;
  readonly at: string;
}

export interface OwnerDecisionRequest {
  readonly kind: string;
  readonly subject: string;
  readonly input?: DecisionValues | undefined;
  readonly note?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
}

/** Refuses everything that is not a terminal on both ends. */
export function assertInteractiveTerminal(stdinIsTTY: boolean, stdoutIsTTY: boolean): void {
  if (stdinIsTTY && stdoutIsTTY) return;
  throw decisionRefusedError(
    'An owner decision needs an interactive terminal: stdin and stdout must both be a terminal.',
    'Run the command in your terminal. An agent or a script cannot make an owner decision.',
  );
}

/**
 * Prepares the decision, prints it, reads the one typed line, and commits it.
 * Returns the recorded decision; the caller reports it as it sees fit.
 */
export async function decideInTerminal(request: OwnerDecisionRequest): Promise<DecideResult> {
  assertInteractiveTerminal(process.stdin.isTTY === true, process.stdout.isTTY === true);

  const prepared = await callService<PreparedPayload>(
    'decision.prepare',
    { kind: request.kind, subject: request.subject, input: request.input },
    { env: request.env, cwd: request.cwd },
  );

  process.stdout.write(renderDecision(prepared.shown, prepared.digest, prepared.expires_at));
  const typed = await readOneLine('type the digest: ');

  const committed = await callService<DecideResult>(
    'decision.commit',
    { challenge_id: prepared.challenge_id, route: 'terminal', typed, note: request.note },
    { env: request.env, cwd: request.cwd },
  );

  process.stdout.write(`recorded decision ${committed.decision_id} (${committed.kind} ${committed.subject})\n`);
  return committed;
}

/** Reads exactly one line from the terminal and nothing else. */
async function readOneLine(prompt: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await reader.question(prompt);
  } finally {
    reader.close();
  }
}
