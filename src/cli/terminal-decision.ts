/**
 * The terminal route of an owner decision.
 *
 * It refuses unless stdin and stdout are both terminals, prints what the decision is about,
 * and asks for two things and no more (NFR-13.1): the digest printed with it, then the
 * passphrase, typed with no echo (FR-803.1, FR-803.2). The service checks the passphrase
 * itself, so a client that skipped this command cannot commit either; asking here is what
 * lets the owner's own attempt be the one that counts. A passphrase reset is the exception:
 * it is the way back from a forgotten passphrase, so it never asks for the one in force
 * (FR-801.2). Commands that own a decision kind call this and do nothing else themselves.
 */
import { createInterface } from 'node:readline/promises';
import { decisionRefusedError } from '../core/errors.ts';
import type { DecisionRoute, DecisionValues, ShownDecision } from '../decisions/kinds.ts';
import { PASSPHRASE_RESET_KIND } from '../decisions/names.ts';
import { renderDecision } from '../decisions/render.ts';
import { callService } from './client.ts';
import { promptSecret } from './secret-input.ts';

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
 * Prepares the decision, prints it, reads the digest and then the passphrase, and commits it.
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
  // The reset is the one kind that never asks for the passphrase in force (FR-801.2).
  const passphrase = request.kind === PASSPHRASE_RESET_KIND ? undefined : await promptSecret('passphrase: ');

  const committed = await callService<DecideResult>(
    'decision.commit',
    { challenge_id: prepared.challenge_id, route: 'terminal', typed, passphrase, note: request.note },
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
