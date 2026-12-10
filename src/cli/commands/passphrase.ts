/**
 * `nova passphrase set` and `nova passphrase reset`.
 *
 * Setting and changing happen only here, in an interactive terminal, and never leave the
 * machine: the two ends of the pipe are the owner's terminal and the service socket. A change
 * asks for the passphrase in force (FR-801.1). A forgotten one is reset by an owner decision
 * made in the same terminal (FR-801.2): the typed digest commits it, then a new passphrase is
 * asked for without the old one. Setting it is what clears the lockout; the decision alone
 * changes nothing and expires.
 *
 * The new passphrase is typed twice, compared here, and sent to the service as the body of one
 * call. It is stored nowhere: the service derives a salted hash and keeps only that.
 */
import { refusedError } from '../../core/errors.ts';
import { callService } from '../client.ts';
import { promptSecret } from '../secret-input.ts';
import { assertInteractiveTerminal, decideInTerminal } from '../terminal-decision.ts';
import type { CommandModule } from '../types.ts';

/** The decision kind and subject a reset commits under. */
const RESET_KIND = 'passphrase.reset';
const RESET_SUBJECT = 'passphrase';

/** What `passphrase.set` answers. */
interface SetPayload {
  readonly via: string;
  readonly created: boolean;
  readonly at: string;
}

/** Both ends must be a terminal before anything is asked for. */
function assertTerminal(): void {
  assertInteractiveTerminal(process.stdin.isTTY === true, process.stdout.isTTY === true);
}

/** Refuses an empty passphrase, or two entries that disagree. */
function assertSameEntry(next: string, again: string): void {
  if (next === '') {
    throw refusedError('A passphrase needs at least one character.', 'Type a passphrase and press enter.');
  }
  if (next !== again) {
    throw refusedError(
      'The two passphrases are not identical.',
      'Run the command again and type the same passphrase twice.',
    );
  }
}

/** Asks for the new passphrase twice and returns it. */
async function askNewPassphrase(): Promise<string> {
  const next = await promptSecret('new passphrase: ');
  const again = await promptSecret('type it again: ');
  assertSameEntry(next, again);
  return next;
}

export const passphraseModule: CommandModule = {
  name: 'passphrase',
  summary: 'Set, change or reset the passphrase that guards decisions made in the web UI',
  verbs: [
    {
      verb: 'set',
      command: 'passphrase.set',
      summary: 'Set the passphrase, or change it by typing the current one first',
      usage: 'nova passphrase set',
      positionals: [],
      flags: [],
      examples: ['nova passphrase set'],
      run: async (context) => {
        assertTerminal();

        const current = await promptSecret('current passphrase (leave empty when none is set): ');
        const next = await askNewPassphrase();
        const result = await callService<SetPayload>(
          'passphrase.set',
          current === '' ? { new: next } : { current, new: next },
          { env: context.env, cwd: context.cwd },
        );

        return {
          data: result,
          human: `passphrase ${result.created ? 'set' : 'changed'} (${result.at})\n`,
        };
      },
    },
    {
      verb: 'reset',
      command: 'passphrase.reset',
      summary: 'Reset a forgotten passphrase: type the digest, then a new passphrase',
      usage: 'nova passphrase reset',
      positionals: [],
      flags: [],
      examples: ['nova passphrase reset'],
      run: async (context) => {
        assertTerminal();

        const decision = await decideInTerminal({
          kind: RESET_KIND,
          subject: RESET_SUBJECT,
          input: { at: new Date().toISOString() },
          env: context.env,
          cwd: context.cwd,
        });
        const next = await askNewPassphrase();
        const result = await callService<SetPayload>(
          'passphrase.set',
          { new: next, reset_decision: decision.decision_id },
          { env: context.env, cwd: context.cwd },
        );

        return {
          data: { ...result, decision_id: decision.decision_id },
          human: `passphrase reset (${result.at}); the UI lockout is cleared\n`,
        };
      },
    },
  ],
};
