/**
 * `nova serve`: the service in the foreground.
 *
 * The command never returns on its own: it settles when SIGTERM or SIGINT stops the service,
 * and the process exits 0 then. It writes no envelope, because a long-lived command owns
 * stdout for its whole life.
 */
import { usageError } from '../../core/errors.ts';
import { notifySendNotifier } from '../../notify/send.ts';
import { DEFAULT_SETTINGS } from '../../service/settings.ts';
import { runService } from '../../service/server.ts';
import type { CommandModule } from '../types.ts';
import { VERSION } from '../version.ts';

const MAX_PORT = 65_535;

export const serveModule: CommandModule = {
  name: 'serve',
  summary: 'Run the service in the foreground: one per machine, the only writer of the state directory',
  verbs: [
    {
      verb: null,
      command: 'serve',
      summary: 'Run the service: it holds the database, the API socket and, later, the UI',
      usage: 'nova serve [--ui-port 7477] [--parallel 2] [--no-notify]',
      positionals: [],
      flags: [
        {
          name: 'ui-port',
          kind: 'int',
          placeholder: '<port>',
          min: 0,
          max: MAX_PORT,
          description: 'Port the local UI listener asks for; 0 asks for a free one (default 7477)',
        },
        {
          name: 'parallel',
          kind: 'int',
          placeholder: '<n>',
          min: 1,
          max: 64,
          description: 'Verification runs side by side (default 2)',
        },
        { name: 'no-notify', kind: 'boolean', description: 'Do not send desktop notifications' },
      ],
      examples: ['nova serve', 'nova serve --parallel 4 --no-notify'],
      run: async (context) => {
        const uiPort = context.args.int('ui-port') ?? DEFAULT_SETTINGS.ui_port;
        if (uiPort > MAX_PORT) {
          throw usageError(`--ui-port must be at most ${MAX_PORT}, got ${uiPort}.`, 'Pass a free TCP port.');
        }

        await runService({
          env: context.env,
          version: VERSION,
          ui: { port: uiPort },
          notifier: notifySendNotifier({ env: context.env }),
          settings: {
            ui_port: uiPort,
            parallel: context.args.int('parallel') ?? DEFAULT_SETTINGS.parallel,
            notify: !context.args.has('no-notify'),
          },
          onStart: (service) => {
            if (context.options.json) return;
            context.streams.stdout(
              `nova serve: listening on ${service.layout.socket} (pid ${service.info.pid})\n`,
            );
            if (service.ui !== undefined) {
              context.streams.stdout(`nova serve: the web UI is at ${service.ui.origin}/\n`);
            }
          },
        });

        return { data: null, silent: true };
      },
    },
  ],
};
