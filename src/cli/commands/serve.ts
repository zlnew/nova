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
import { MAX_PORT, SERVE_COMMAND, SERVE_VERB } from './serve-verb.ts';
import { parseAllowedOrigins } from '../../ui/origin.ts';
import { runService } from '../../service/server.ts';
import type { CommandModule } from '../types.ts';
import { VERSION } from '../version.ts';

export const serveModule: CommandModule = {
  ...SERVE_COMMAND,
  verbs: [
    {
      ...SERVE_VERB,
      run: async (context) => {
        const uiPort = context.args.int('ui-port') ?? DEFAULT_SETTINGS.ui_port;
        if (uiPort > MAX_PORT) {
          throw usageError(`--ui-port must be at most ${MAX_PORT}, got ${uiPort}.`, 'Pass a free TCP port.');
        }

        // A value that is not a bare origin stops the start here, before anything is bound.
        // What is stored is the normalised form, so `nova status` shows what is enforced.
        const allowedOrigins = [...parseAllowedOrigins(context.args.getAll('allow-origin')).origins];

        await runService({
          env: context.env,
          version: VERSION,
          ui: { port: uiPort },
          notifier: notifySendNotifier({ env: context.env }),
          settings: {
            ui_port: uiPort,
            parallel: context.args.int('parallel') ?? DEFAULT_SETTINGS.parallel,
            notify: !context.args.has('no-notify'),
            ...(allowedOrigins.length === 0 ? {} : { allowed_origins: allowedOrigins }),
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
