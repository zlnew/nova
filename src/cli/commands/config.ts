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
import { decisionRefusedError } from '../../core/errors.ts';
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
      summary: 'Approve the working copy as the version that binds; an owner decision',
      usage: 'nova config approve',
      positionals: [],
      flags: [],
      examples: ['nova config approve'],
      run: async (context) => {
        if (context.options.json) {
          throw decisionRefusedError(
            'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
            'Run "nova config approve" without --json, in your terminal.',
          );
        }
        const repo = await repoOf(context);
        const committed = await decideInTerminal({
          kind: CONFIG_APPROVE_KIND,
          subject: repo.id,
          env: context.env,
          cwd: context.cwd,
        });
        return {
          data: committed,
          human: `approved a ${repo.gh_owner}/${repo.gh_name} nova.yaml version; it binds now\n`,
        };
      },
    },
  ],
};
