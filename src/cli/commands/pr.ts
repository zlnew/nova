/**
 * `nova pr`: the pull requests that belong to no task.
 *
 * `open` asks for one between two branches the remote already has; `adopt` takes over one that is
 * already open. Both manage the pull request like a task's: it is verified with the profile of the
 * rule that matches, its head carries `nova/verify`, and it is merged only when that rule names
 * Nova. When the rule does name Nova, asking is an owner decision (O11): the service answers what
 * has to be decided, this command prints it in the terminal and reads the digest back, and the
 * pull request is written only once that decision is recorded.
 *
 * Neither verb writes to a branch. Opening one is a GitHub call between branches that exist, and
 * adopting one is a read, so a pull request that is only adopted is never pushed to.
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import type { ManagedPrList, ManagedPrRead } from '../../nontask/reads.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** What one managed pull request is, as the service answers it. */
interface PrSummary {
  readonly id: string;
  readonly number: number | null;
  readonly source: string;
  readonly target: string;
  readonly repo: string;
  readonly rule_index: number;
  readonly merger: string;
  readonly profile: string;
  readonly method: string | null;
  readonly adopted: boolean;
  readonly state: string;
  readonly head: string | null;
  readonly decision_id: string | null;
  readonly url: string | null;
}

/** What the service answers when the rule names Nova and the owner has to decide first. */
interface DecisionRequired {
  readonly kind: string;
  readonly subject: string;
  readonly input: Record<string, unknown>;
}

/** Both answers of one ask. */
type PrAnswer = { readonly decision_required: DecisionRequired } | PrSummary;

/** True when the answer is a decision to make rather than a pull request. */
function isDecisionRequired(answer: PrAnswer): answer is { readonly decision_required: DecisionRequired } {
  return 'decision_required' in answer;
}

/** An owner decision has no JSON envelope, so it refuses before reaching the service. */
function assertTerminalDecision(context: CliContext): void {
  if (!context.options.json) return;
  throw decisionRefusedError(
    'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
    `Run "nova ${context.command}" without --json, in your terminal.`,
  );
}

/** One managed pull request as the terminal reads it. */
function render(answer: PrSummary, action: string): string {
  const number = answer.number === null ? '(no number yet)' : `#${String(answer.number)}`;
  const method = answer.method === null ? '' : `, method ${answer.method}`;
  const merger = answer.merger === 'nova' ? 'Nova merges it when the rule says so' : 'the owner merges';
  return `${action} pull request ${number} ${answer.source} -> ${answer.target} in ${answer.repo}\n  profile ${answer.profile}${method}; ${merger}; state ${answer.state}\n`;
}

/** One managed pull request as a read prints it, with the task that owns it. */
function renderRead(answer: ManagedPrRead): string {
  const number = answer.number === null ? '(no number yet)' : `#${String(answer.number)}`;
  const method = answer.method === null ? '' : `, method ${answer.method}`;
  const owner = answer.task === null ? 'no task' : `task ${answer.task}`;
  const head = answer.head === null ? '' : `, head ${answer.head.slice(0, 8)}`;
  return `${number} ${answer.source} -> ${answer.target} in ${answer.repo}\n  state ${answer.state}; ${owner}; profile ${answer.profile}${method}${head}\n`;
}

/** The source and target flags `open` needs. */
function branchFlags(context: CliContext): { readonly source: string; readonly target: string } {
  const source = context.args.get('source');
  const target = context.args.get('target');
  if (source === undefined || source.trim() === '') {
    throw usageError('nova pr open needs --source.', 'Pass the branch the pull request comes from, then --target.');
  }
  if (target === undefined || target.trim() === '') {
    throw usageError('nova pr open needs --target.', 'Pass the branch the pull request merges into.');
  }
  return { source: source.trim(), target: target.trim() };
}

/** The pull request number `adopt` takes as its one positional. */
function numberArg(context: CliContext): number {
  const raw = context.args.positionals[0];
  if (raw === undefined || raw.trim() === '') {
    throw usageError('nova pr adopt needs the pull request number.', 'Pass the number GitHub gives it.');
  }
  const number = Number(raw);
  if (!Number.isInteger(number) || number < 1) {
    throw usageError(`"${raw}" is not a pull request number.`, 'Pass the number GitHub gives it, such as 34.');
  }
  return number;
}

/**
 * Asks the service for one managed pull request, deciding first when it says the owner must.
 *
 * The decision is prepared and committed through the same machinery every other owner decision
 * uses, and the ask is sent again with the recorded decision: the service then materialises the
 * pull request the decision wrote, and answers what it is.
 */
async function ask(context: CliContext, command: string, body: Record<string, unknown>): Promise<{ readonly answer: PrSummary; readonly verb: string }> {
  const first = await callService<PrAnswer>(command, body, { env: context.env, cwd: context.cwd });
  if (!isDecisionRequired(first)) return { answer: first, verb: command === 'pr.open' ? 'opened' : 'adopted' };

  assertTerminalDecision(context);
  const decided = first.decision_required;
  const committed = await decideInTerminal({
    kind: decided.kind,
    subject: decided.subject,
    input: decided.input,
    env: context.env,
    cwd: context.cwd,
  });
  const answer = await callService<PrSummary>(
    command,
    { ...body, decision_id: committed.decision_id },
    { env: context.env, cwd: context.cwd },
  );
  return { answer, verb: command === 'pr.open' ? 'opened' : 'adopted' };
}

export const prModule: CommandModule = {
  name: 'pr',
  summary: 'Open, adopt or read the pull requests Nova manages',
  verbs: [
    {
      verb: 'open',
      command: 'pr.open',
      summary: 'Open a pull request between two existing branches and manage it like a task pull request',
      usage: 'nova pr open --source <branch> --target <branch> [--title <text>]',
      positionals: [],
      flags: [
        { name: 'source', kind: 'string', placeholder: '<branch>', description: 'The branch the pull request comes from' },
        { name: 'target', kind: 'string', placeholder: '<branch>', description: 'The branch it merges into' },
        { name: 'title', kind: 'string', placeholder: '<text>', description: 'The title; the branches name it by default' },
      ],
      examples: [
        'nova pr open --source dev/trial --target develop',
        'nova pr open --source release/2 --target main --title "release 2"',
      ],
      run: async (context) => {
        const branches = branchFlags(context);
        const title = context.args.get('title');
        const { answer, verb } = await ask(context, 'pr.open', {
          repo: context.options.repo,
          cwd: context.cwd,
          source: branches.source,
          target: branches.target,
          ...(title === undefined ? {} : { title }),
        });
        return { data: answer, human: render(answer, verb) };
      },
    },
    {
      verb: 'list',
      command: 'pr.list',
      summary: 'List the pull requests Nova manages in this repo, newest first, or one state of them',
      usage: 'nova pr list [--state <S>]',
      positionals: [],
      flags: [{ name: 'state', kind: 'string', placeholder: '<S>', description: 'One state, such as verifying' }],
      examples: ['nova pr list', 'nova pr list --state review', 'nova pr list --state verified --json'],
      run: async (context) => {
        const listed = await callService<ManagedPrList>(
          'pr.list',
          { repo: context.options.repo, cwd: context.cwd, state: context.args.get('state') },
          { env: context.env, cwd: context.cwd },
        );
        const human =
          listed.pull_requests.length === 0
            ? `no managed pull request in ${listed.repo}\n`
            : listed.pull_requests.map(renderRead).join('');
        return { data: listed, human };
      },
    },
    {
      verb: 'show',
      command: 'pr.show',
      summary: 'Show one managed pull request by the number GitHub gave it',
      usage: 'nova pr show <number>',
      positionals: ['number'],
      flags: [],
      examples: ['nova pr show 34', 'nova pr show 34 --json'],
      run: async (context) => {
        const raw = context.args.positionals[0];
        if (raw === undefined || raw.trim() === '') {
          throw usageError(
            'nova pr show needs the pull request number.',
            'Pass the number GitHub gives it; "nova pr list" shows the ones Nova manages.',
          );
        }
        const number = Number(raw);
        if (!Number.isInteger(number) || number < 1) {
          throw usageError(
            `"${raw}" is not a pull request number.`,
            'Pass the number GitHub gives it, such as 34; "nova pr list" shows the ones Nova manages.',
          );
        }
        const shown = await callService<ManagedPrRead>(
          'pr.show',
          { repo: context.options.repo, cwd: context.cwd, number },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: renderRead(shown) };
      },
    },
    {
      verb: 'adopt',
      command: 'pr.adopt',
      summary: 'Take over an open pull request and manage it like a task pull request',
      usage: 'nova pr adopt <number>',
      positionals: ['number'],
      flags: [],
      examples: ['nova pr adopt 34'],
      run: async (context) => {
        const number = numberArg(context);
        const { answer, verb } = await ask(context, 'pr.adopt', {
          repo: context.options.repo,
          cwd: context.cwd,
          number,
        });
        return { data: answer, human: render(answer, verb) };
      },
    },
  ],
};
