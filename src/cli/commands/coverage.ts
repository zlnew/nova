/**
 * `nova coverage`: each requirement by the state of its criteria, grouped by domain.
 *
 * The answer is the view the contracts fix: `covered`, `failed`, `not run`, `no test` or
 * `manual`, a "not re-verified" flag beside the ones an outside change touched, and no single
 * figure over the whole project. `--project` answers every repo of one project; without it the
 * command is about the repo it runs in.
 */
import type { CoverageView } from '../../reports/coverage.ts';
import { renderCoverage } from '../../reports/coverage-text.ts';
import { callService } from '../client.ts';
import type { CliContext, CommandModule } from '../types.ts';

export const coverageModule: CommandModule = {
  name: 'coverage',
  summary: 'Show each requirement by the state of its criteria, with no single figure',
  verbs: [
    {
      verb: null,
      command: 'coverage',
      summary: 'List every approved requirement as covered, failed, not run, no test or manual',
      usage: 'nova coverage [--project <slug>]',
      positionals: [],
      flags: [{ name: 'project', kind: 'string', placeholder: '<slug>', description: 'Every repo of this project' }],
      examples: ['nova coverage', 'nova coverage --project app', 'nova coverage --project app --json'],
      run: async (context: CliContext) => {
        const view = await callService<CoverageView>(
          'coverage.list',
          { project: context.args.get('project'), repo: context.options.repo, cwd: context.cwd },
          { env: context.env, cwd: context.cwd },
        );
        return { data: view, human: renderCoverage(view) };
      },
    },
  ],
};
