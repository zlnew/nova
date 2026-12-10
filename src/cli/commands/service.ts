/**
 * `nova service unit`: the systemd unit that keeps the service running.
 *
 * The command only prints. Nova never writes a supervisor file, so what lands in
 * `~/.config/systemd/user/nova.service` is the owner's own copy of this text.
 */
import { renderServiceUnit, nodeDirectoryOf, resolveNovaExecutable } from '../../service/unit.ts';
import type { CommandModule } from '../types.ts';

export const serviceModule: CommandModule = {
  name: 'service',
  summary: 'Print the systemd user unit that runs the service',
  verbs: [
    {
      verb: 'unit',
      command: 'service.unit',
      summary: 'Print the systemd user unit for `nova serve`, to be written by the owner',
      usage: 'nova service unit',
      positionals: [],
      flags: [],
      examples: [
        'nova service unit > ~/.config/systemd/user/nova.service',
        'systemctl --user daemon-reload && systemctl --user enable --now nova',
      ],
      run: (context) => {
        const executable = resolveNovaExecutable(context.env, process.argv[1]);
        const unit = renderServiceUnit({ executable, nodeDirectory: nodeDirectoryOf(process.execPath) });
        if (context.options.json) return { data: { unit, executable } };
        return { data: { unit, executable }, human: unit };
      },
    },
  ],
};
