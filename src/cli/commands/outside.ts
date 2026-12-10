/**
 * `nova outside`: the branches somebody other than Nova moved, and the decision that sees one.
 *
 * `list` is a read of the recorded rows, so a change still waiting is told apart from one the
 * owner has acknowledged. `ack` is an owner decision (O9): it prints the change, its commits and
 * their authors, and reads the digest back, so a JSON envelope refuses it instead of pretending
 * to take it. Acknowledging records that the owner has seen the change; it verifies nothing
 * (FR-802.2).
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import { OUTSIDE_ACK_KIND } from '../../poller/names.ts';
import type { OutsideEntry } from '../../poller/outside.ts';
import { callService } from '../client.ts';
import { shortId, table } from '../format.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** One recorded change as one table row: the branch, what moved it, and what it touched. */
function renderList(entries: readonly OutsideEntry[]): string {
  if (entries.length === 0) return 'no outside work\n';
  return table(
    ['id', 'branch', 'kind', 'commits', 'authors', 'files', 'requirements', 'acknowledged'],
    entries.map((entry) => [
      shortId(entry.id),
      entry.branch,
      entry.kind,
      String(entry.commits.length),
      [...new Set(entry.commits.map((commit) => commit.author))].join(', '),
      entry.files.length === 0 ? '-' : String(entry.files.length),
      entry.touched.length === 0 ? '-' : entry.touched.join(', '),
      entry.ack_decision_id === null ? 'no' : 'yes',
    ]),
  );
}

/** An owner decision has no JSON envelope, so it refuses before reaching the service. */
function assertTerminalDecision(context: CliContext): void {
  if (!context.options.json) return;
  throw decisionRefusedError(
    'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
    `Run "nova ${context.command}" without --json, in your terminal.`,
  );
}

export const outsideModule: CommandModule = {
  name: 'outside',
  summary: 'See the work somebody else did on a watched branch, and acknowledge it; both are reads until you decide',
  verbs: [
    {
      verb: 'list',
      command: 'outside.list',
      summary: 'List the outside changes recorded, or only the ones nobody has acknowledged',
      usage: 'nova outside list [--open]',
      positionals: [],
      flags: [{ name: 'open', kind: 'boolean', description: 'Only the changes still waiting for your acknowledgement' }],
      examples: ['nova outside list', 'nova outside list --open', 'nova outside list --json'],
      run: async (context) => {
        const entries = await callService<OutsideEntry[]>(
          'outside.list',
          { open: context.args.has('open') },
          { env: context.env, cwd: context.cwd },
        );
        return { data: entries, human: renderList(entries) };
      },
    },
    {
      verb: 'ack',
      command: 'outside.ack',
      summary: 'Acknowledge one outside change so it leaves the list; an owner decision',
      usage: 'nova outside ack <id>',
      positionals: ['id'],
      flags: [],
      examples: ['nova outside ack 01J8Z3K4M5N6P7Q8R9S0T1U2V3'],
      run: async (context) => {
        assertTerminalDecision(context);
        const id = context.args.positionals[0];
        if (id === undefined || id.trim() === '') {
          throw usageError('nova outside ack needs the id of the change.', 'Run "nova outside list --open" to see the ids.');
        }
        const committed = await decideInTerminal({ kind: OUTSIDE_ACK_KIND, subject: id.trim(), env: context.env, cwd: context.cwd });
        return {
          data: committed,
          human: `acknowledged ${id.trim()}; nothing becomes verified by it, and the requirements it touched stay not re-verified\n`,
        };
      },
    },
  ],
};
