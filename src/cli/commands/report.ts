/**
 * `nova report`: the account Nova wrote of one task, or of a pull request that belongs to none.
 *
 * The report is already stored — the service writes it when a task completes or is blocked, and
 * when a pull request that is not a task is verified — so this command only prints it. `--html`
 * prints the other half of the same report, which carries the same content as the Markdown.
 */
import { usageError } from '../../core/errors.ts';
import type { CliContext, CommandModule } from '../types.ts';
import { callService } from '../client.ts';

/** What the service answers for a stored report. */
interface ReportAnswer {
  readonly subject: string;
  readonly markdown: string;
  readonly html: string;
  readonly created_at: string;
}

export const reportModule: CommandModule = {
  name: 'report',
  summary: 'Print the stored report of a task, or of a pull request that is not a task',
  verbs: [
    {
      verb: null,
      command: 'report',
      summary: 'Print the Markdown report, or its HTML with --html',
      usage: 'nova report <key|pr:<n>> [--html]',
      positionals: ['subject'],
      flags: [{ name: 'html', kind: 'boolean', description: 'Print the HTML the same report also stores' }],
      examples: ['nova report APP-12', 'nova report pr:34 --html', 'nova report APP-12 --json'],
      run: async (context: CliContext) => {
        const subject = context.args.positionals[0];
        if (subject === undefined || subject.trim() === '') {
          throw usageError(
            'nova report needs a task key or a pull request.',
            'Pass a task key, or a pull request as "pr:12".',
          );
        }
        const answer = await callService<ReportAnswer>(
          'report.show',
          { subject: subject.trim(), repo: context.options.repo, cwd: context.cwd },
          { env: context.env, cwd: context.cwd },
        );
        const html = context.args.has('html');
        const text = html ? answer.html : answer.markdown;
        return { data: answer, human: text.endsWith('\n') ? text : `${text}\n` };
      },
    },
  ],
};
