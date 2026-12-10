/**
 * `nova target`: the branches Nova merges into, how far GitHub holds them, and the owner's pause.
 *
 * A target is one of the branches an approved rule names. Reading it asks GitHub — classic
 * protection and rulesets both — and records the answer, so the same answer is in `nova
 * status` afterwards. Nothing here changes a protection setting.
 *
 * Pausing and resuming merges into a target are owner decisions: they print what they are about
 * in the terminal and read the digest back, and a pause keeps verification going while no pull
 * request of that target is merged (O10, FR-611.1).
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import { TARGET_PAUSE_KIND, TARGET_RESUME_KIND } from '../../registry/names.ts';
import type { TargetRow } from '../../registry/targets.ts';
import type { RepoRow } from '../../registry/types.ts';
import { orDash, table, yesNo } from '../format.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** Human rendering of the trust table; the reason column is what an L0 has to explain. */
export function renderTargets(targets: readonly TargetRow[]): string {
  if (targets.length === 0) return 'no merge target: no approved rule names a branch the remote has\n';
  return table(
    ['repo', 'branch', 'trust', 'paused', 'queue', 'reason'],
    targets.map((target) => [
      target.repo,
      target.branch,
      target.trust,
      yesNo(target.paused),
      String(target.queue),
      orDash(target.reason),
    ]),
  );
}

/** A pause reads the digest back in the terminal, so it has no JSON envelope to answer with. */
function assertTerminalDecision(context: CliContext): void {
  if (!context.options.json) return;
  throw decisionRefusedError(
    'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
    `Run "nova ${context.command}" without --json, in your terminal.`,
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

/** The branch a pause or a resume is about: the one positional it takes. */
function branchOf(context: CliContext): string {
  const branch = context.args.positionals[0];
  if (branch === undefined || branch.trim() === '') {
    throw usageError(
      `nova ${context.command} needs the target branch to pause or resume.`,
      'Read the branches with "nova target list", then name one.',
    );
  }
  return branch.trim();
}

export const targetModule: CommandModule = {
  name: 'target',
  summary: 'The branches Nova merges into, their trust level, and the owner pause',
  verbs: [
    {
      verb: 'list',
      command: 'target.list',
      summary: 'Read each merge target protection and show its trust level with the reason',
      usage: 'nova target list',
      positionals: [],
      flags: [],
      examples: ['nova target list', 'nova target list --json'],
      run: async (context) => {
        const targets = await callService<TargetRow[]>('target.list', undefined, {
          env: context.env,
          cwd: context.cwd,
        });
        return { data: targets, human: renderTargets(targets) };
      },
    },
    {
      verb: 'pause',
      command: 'target.pause',
      summary: 'Stop merging into one target, keeping its verification going; an owner decision',
      usage: 'nova target pause <branch>',
      positionals: ['branch'],
      flags: [],
      examples: ['nova target pause main'],
      run: async (context) => {
        assertTerminalDecision(context);
        const branch = branchOf(context);
        const repo = await repoOf(context);
        const committed = await decideInTerminal({
          kind: TARGET_PAUSE_KIND,
          subject: branch,
          input: { repo: repo.id },
          env: context.env,
          cwd: context.cwd,
        });
        return { data: committed, human: `paused merges into ${branch}; verification goes on\n` };
      },
    },
    {
      verb: 'resume',
      command: 'target.resume',
      summary: 'Lift the pause on merges into one target; an owner decision',
      usage: 'nova target resume <branch>',
      positionals: ['branch'],
      flags: [],
      examples: ['nova target resume main'],
      run: async (context) => {
        assertTerminalDecision(context);
        const branch = branchOf(context);
        const repo = await repoOf(context);
        const committed = await decideInTerminal({
          kind: TARGET_RESUME_KIND,
          subject: branch,
          input: { repo: repo.id },
          env: context.env,
          cwd: context.cwd,
        });
        return { data: committed, human: `merges into ${branch} go on in the order they queued\n` };
      },
    },
  ],
};
