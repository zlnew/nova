/**
 * `nova waiver`: the gates an owner has let fail, and the two decisions that grant or end one.
 *
 * `grant` and `revoke` are owner decisions, so they print what they decide in the terminal and
 * read the digest back; a JSON envelope has no way to carry that, so `--json` refuses the
 * decision instead of pretending to take it. `list` is a read of the rows, live or all of them,
 * so a waived gate and an expired one are told apart. Waiving only ever names one gate: the key
 * that waived the config gate says nothing about the weakened test beside it (FR-409).
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import type { RepoRow } from '../../registry/types.ts';
import { shortId, table } from '../format.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';
import { WAIVER_GRANT_KIND, WAIVER_REVOKE_KIND } from '../../waivers/names.ts';
import type { WaiverView } from '../../waivers/live.ts';

/** One waiver as one table row: the gate it names, what it is about, and whether it counts. */
function renderList(waivers: readonly WaiverView[]): string {
  if (waivers.length === 0) return 'no waiver\n';
  return table(
    ['id', 'gate', 'task', 'pr', 'state', 'expires', 'rationale', 'risk'],
    waivers.map((waiver) => [
      shortId(waiver.id),
      waiver.gate,
      waiver.task ?? '-',
      waiver.pr === null ? '-' : `#${String(waiver.pr)}`,
      waiver.state,
      waiver.expires_at,
      waiver.rationale,
      waiver.risk,
    ]),
  );
}

/** The repo the command is about, resolved the way `nova repo show` resolves it. */
async function repoOf(context: CliContext): Promise<RepoRow> {
  const shown = await callService<{ repo: RepoRow }>(
    'repo.show',
    { ref: context.options.repo, cwd: context.cwd },
    { env: context.env, cwd: context.cwd },
  );
  return shown.repo;
}

/** An int flag the command requires, with its range checked by the parser. */
function requiredInt(context: CliContext, name: string): number {
  const raw = context.args.get(name);
  if (raw === undefined || raw.trim() === '') {
    throw usageError(`nova ${context.command} needs --${name}.`, `Pass --${name} with a whole number.`);
  }
  return Number(raw);
}

/** An owner decision has no JSON envelope, so it refuses before reaching the service. */
function assertTerminalDecision(context: CliContext): void {
  if (!context.options.json) return;
  throw decisionRefusedError(
    'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
    `Run "nova ${context.command}" without --json, in your terminal.`,
  );
}

export const waiverModule: CommandModule = {
  name: 'waiver',
  summary: 'List the waivers there are, and grant or revoke one; both are owner decisions',
  verbs: [
    {
      verb: 'grant',
      command: 'waiver.grant',
      summary: 'Let one gate fail for one task or pull request; an owner decision',
      usage:
        'nova waiver grant (--task <key> | --pr <n>) --gate <gate> --rationale <text> --risk <text> [--days <n>]',
      positionals: [],
      flags: [
        { name: 'task', kind: 'string', placeholder: '<key>', description: 'The task this waiver is about' },
        { name: 'pr', kind: 'int', min: 1, placeholder: '<n>', description: 'The pull request this waiver is about' },
        { name: 'gate', kind: 'string', placeholder: '<gate>', description: 'The gate to waive: config-change or test-integrity' },
        { name: 'rationale', kind: 'string', placeholder: '<text>', description: 'Why this gate may fail for this change' },
        { name: 'risk', kind: 'string', placeholder: '<text>', description: 'What accepting that failure risks' },
        { name: 'days', kind: 'int', min: 1, max: 90, placeholder: '<n>', description: 'How long it lasts; the config\'s waiver_days by default' },
      ],
      examples: [
        'nova waiver grant --task APP-12 --gate test-integrity --rationale "the fixture value was wrong" --risk "one assertion is weaker until it is restored"',
        'nova waiver grant --pr 34 --gate config-change --rationale "the timeout must rise" --risk "a slower check" --days 3',
      ],
      run: async (context) => {
        assertTerminalDecision(context);
        const task = context.args.get('task');
        const pr = context.args.get('pr');
        if (task !== undefined && pr !== undefined) {
          throw usageError(
            'A waiver is about one task or one pull request, not both.',
            'Pass --task <key> or --pr <n>.',
          );
        }
        if (task === undefined && pr === undefined) {
          throw usageError(
            'A waiver needs the task or the pull request it is about.',
            'Pass --task <key> or --pr <n>.',
          );
        }
        const gate = context.args.get('gate');
        if (gate === undefined || gate.trim() === '') {
          throw usageError('A waiver needs --gate.', 'Name the gate to waive, such as test-integrity.');
        }
        const rationale = context.args.get('rationale');
        if (rationale === undefined || rationale.trim() === '') {
          throw usageError('A waiver needs --rationale.', 'Say why this gate may fail for this change.');
        }
        const risk = context.args.get('risk');
        if (risk === undefined || risk.trim() === '') {
          throw usageError('A waiver needs --risk.', 'Say what accepting that failure risks.');
        }

        // A pull request that is not a task is named with its repo, the way a config approval is.
        const input: Record<string, unknown> =
          task !== undefined
            ? { task, gate, rationale, risk }
            : { pr: Number(pr), gate, rationale, risk, repo: (await repoOf(context)).id };
        if (context.args.has('days')) input['days'] = requiredInt(context, 'days');
        const subject = task !== undefined ? task : `pr:${String(pr)}`;
        const committed = await decideInTerminal({ kind: WAIVER_GRANT_KIND, subject, input, env: context.env, cwd: context.cwd });
        return {
          data: committed,
          human: `granted a ${gate} waiver on ${subject}; it counts until it expires or is revoked\n`,
        };
      },
    },
    {
      verb: 'revoke',
      command: 'waiver.revoke',
      summary: 'End a waiver before it expires, so its gate fails again; an owner decision',
      usage: 'nova waiver revoke <id>',
      positionals: ['id'],
      flags: [],
      examples: ['nova waiver revoke 01J8Z3K4M5N6P7Q8R9S0T1U2V3'],
      run: async (context) => {
        assertTerminalDecision(context);
        const id = context.args.positionals[0];
        if (id === undefined || id.trim() === '') {
          throw usageError('nova waiver revoke needs the waiver id.', 'Run "nova waiver list" to see the ids.');
        }
        const committed = await decideInTerminal({ kind: WAIVER_REVOKE_KIND, subject: id, env: context.env, cwd: context.cwd });
        return { data: committed, human: `revoked waiver ${id}; its gate fails again\n` };
      },
    },
    {
      verb: 'list',
      command: 'waiver.list',
      summary: 'List waivers, or only the ones that still count',
      usage: 'nova waiver list [--live]',
      positionals: [],
      flags: [{ name: 'live', kind: 'boolean', description: 'Only the waivers that count now' }],
      examples: ['nova waiver list', 'nova waiver list --live'],
      run: async (context) => {
        const waivers = await callService<WaiverView[]>(
          'waiver.list',
          { live: context.args.has('live') },
          { env: context.env, cwd: context.cwd },
        );
        return { data: waivers, human: renderList(waivers) };
      },
    },
  ],
};
