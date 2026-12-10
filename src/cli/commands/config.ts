/**
 * `nova config`: the repo's `nova.yaml`.
 *
 * `show` and `diff` answer what binds and what the owner has changed since; `approve` is an
 * owner decision, so it prints what it approves in the terminal and reads the digest back.
 * A JSON envelope has no way to carry that, so `--json` refuses the decision instead of
 * pretending to take it.
 */
import type { ConfigDifference, ConfigShow } from '../../config/approved.ts';
import { CONFIG_APPROVE_KIND } from '../../config/names.ts';
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import type { RepoRow } from '../../registry/types.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** The repo the command is about, resolved the way `nova repo show` resolves it. */
async function repoOf(context: CliContext): Promise<RepoRow> {
  const shown = await callService<{ repo: RepoRow }>(
    'repo.show',
    { ref: context.options.repo, cwd: context.cwd },
    { env: context.env, cwd: context.cwd },
  );
  return shown.repo;
}

export const configModule: CommandModule = {
  name: 'config',
  summary: "Inspect the repo's nova.yaml and approve a version of it",
  verbs: [
    {
      verb: 'show',
      command: 'config.show',
      summary: 'Print the nova.yaml version that binds now',
      usage: 'nova config show',
      positionals: [],
      flags: [],
      examples: ['nova config show', 'nova config show --repo ../app'],
      run: async (context) => {
        const shown = await callService<ConfigShow>(
          'config.show',
          { repo: context.options.repo, cwd: context.cwd },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: shown.config };
      },
    },
    {
      verb: 'diff',
      command: 'config.diff',
      summary: 'Show how the working copy differs from the approved version',
      usage: 'nova config diff',
      positionals: [],
      flags: [],
      examples: ['nova config diff'],
      run: async (context) => {
        const shown = await callService<ConfigDifference>(
          'config.diff',
          { repo: context.options.repo, cwd: context.cwd },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: shown.diff === '' ? 'no change from the approved version\n' : shown.diff };
      },
    },
    {
      verb: 'approve',
      command: 'config.approve',
      summary: "Approve a nova.yaml version as the one that binds; an owner decision",
      usage: 'nova config approve [--task <key> | --pr <n>]',
      positionals: [],
      flags: [
        {
          name: 'task',
          kind: 'string',
          placeholder: '<key>',
          description: "Approve the nova.yaml version this task's last finished run verified",
        },
        {
          name: 'pr',
          kind: 'int',
          min: 1,
          placeholder: '<n>',
          description: "Approve the nova.yaml version this pull request's last finished run verified",
        },
      ],
      examples: [
        'nova config approve',
        'nova config approve --task APP-12',
        'nova config approve --pr 34',
      ],
      run: async (context) => {
        if (context.options.json) {
          throw decisionRefusedError(
            'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
            'Run "nova config approve" without --json, in your terminal.',
          );
        }
        const task = context.args.get('task');
        const pr = context.args.get('pr');
        if (task !== undefined && pr !== undefined) {
          throw usageError(
            'A config approval is about one task or one pull request, not both.',
            'Pass --task <key> or --pr <n>, or neither to approve the working copy.',
          );
        }
        const repo = await repoOf(context);
        const name = `${repo.gh_owner}/${repo.gh_name}`;
        // Without a flag the source is the working copy, which is the repo's own config; a task
        // or a pull request names the version its last finished run verified instead.
        const approval =
          task !== undefined
            ? { subject: task, input: { task }, about: `the version the run of ${task} verified` }
            : pr !== undefined
              ? { subject: `pr:${pr}`, input: { pr: Number(pr), repo: repo.id }, about: `the version the run of PR ${pr} verified` }
              : { subject: repo.id, input: undefined, about: `a ${name} nova.yaml version` };
        const committed = await decideInTerminal({
          kind: CONFIG_APPROVE_KIND,
          subject: approval.subject,
          ...(approval.input === undefined ? {} : { input: approval.input }),
          env: context.env,
          cwd: context.cwd,
        });
        return {
          data: committed,
          human: `approved ${approval.about}; it binds now\n`,
        };
      },
    },
  ],
};
