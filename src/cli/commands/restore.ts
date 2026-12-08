/**
 * `nova restore record`: where the chain a backup held ends, said out loud by the owner.
 *
 * Restoring a backup puts the database back at an instant, and the statuses posted after that
 * instant stay on GitHub. Without a record of where the restored chain ends, each of those anchors
 * reads as an event somebody deleted. The record is an owner decision like any other: the terminal
 * prints the point, the digest of that document is typed back, and nothing an agent or a script
 * runs can make it.
 *
 * The point defaults to the last event before the service started, because the owner records the
 * restore after starting the service on the restored directory: everything the service wrote after
 * that start is not part of the copy.
 */
import { decisionRefusedError } from '../../core/errors.ts';
import { RESTORE_PREVIEW, RESTORE_RECORD_KIND } from '../../audit/names.ts';
import type { RestorePointPreview } from '../../audit/restore.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** The fields of `service.status` this command reads. */
interface StatusPayload {
  readonly service: { readonly started_at: string; readonly home: string };
}

/** A decision prints what it decides and reads the digest back, so it has no JSON envelope. */
function assertTerminalDecision(context: CliContext): void {
  if (!context.options.json) return;
  throw decisionRefusedError(
    'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
    `Run "nova ${context.command}" without --json, in your terminal.`,
  );
}

export const restoreModule: CommandModule = {
  name: 'restore',
  summary: 'Record a restore from backup, so an audit can tell it from events deleted from the file',
  verbs: [
    {
      verb: 'record',
      command: 'restore.record',
      summary: 'Record the last event of the restored chain; an owner decision',
      usage: 'nova restore record [--seq <n>]',
      positionals: [],
      flags: [
        {
          name: 'seq',
          kind: 'int',
          min: 1,
          placeholder: '<n>',
          description: 'The event the restored chain ends at (default: the last event before this service started)',
        },
      ],
      examples: ['nova restore record', 'nova restore record --seq 120'],
      run: async (context) => {
        assertTerminalDecision(context);

        // The service start is what the default point is measured against, and the state
        // directory is what the decision is about.
        const status = await callService<StatusPayload>('service.status', undefined, {
          env: context.env,
          cwd: context.cwd,
        });
        const seq = context.args.int('seq');
        const where = seq === undefined ? { before: status.service.started_at } : { seq };

        // The position the document counts to is read now and carried into the decision, so the
        // count the owner confirms is the same one the commit rebuilds.
        const preview = await callService<RestorePointPreview>(RESTORE_PREVIEW, where, {
          env: context.env,
          cwd: context.cwd,
        });

        const committed = await decideInTerminal({
          kind: RESTORE_RECORD_KIND,
          subject: status.service.home,
          input: { ...where, head: preview.head },
          env: context.env,
          cwd: context.cwd,
        });

        return {
          data: committed,
          human: 'recorded the restore point; run "nova audit" to see the anchors it explains\n',
        };
      },
    },
  ],
};
