/**
 * `nova status`: the service's view of itself.
 *
 * It is a read, and every read needs the service (a CLI that could answer alone would be a
 * second writer). With no service the command exits 5.
 */
import type { StatusPayload } from '../../service/status.ts';
import { countsLine, detail, orDash, table, yesNo } from '../format.ts';
import { callService } from '../client.ts';
import type { CommandModule } from '../types.ts';

function uptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** Human rendering of one status payload. */
export function renderStatus(status: StatusPayload): string {
  const service = status.service;
  const counts = status.counts;

  let out = detail([
    ['service', `running (pid ${service.pid}, up ${uptime(service.uptime_seconds)})`],
    ['version', service.version],
    ['started', service.started_at],
    ['home', service.home],
    ['socket', service.socket],
    ['database', `${service.database} (schema ${service.schema_version})`],
    ['log', service.log],
    [
      'settings',
      `ui_port ${service.settings.ui_port}, parallel ${service.settings.parallel}, notify ${yesNo(service.settings.notify)}, allowed origins ${(service.settings.allowed_origins ?? []).length === 0 ? 'none' : (service.settings.allowed_origins ?? []).join(' ')}`,
    ],
    [
      'counts',
      countsLine({
        workspaces: counts.workspaces,
        projects: counts.projects,
        repos: counts.repos,
        tasks: counts.tasks,
        'runs queued': counts.runs_queued,
      }),
    ],
  ]);

  if (Object.keys(counts.tasks_by_state).length > 0) out += `tasks   ${countsLine(counts.tasks_by_state)}\n`;

  if (status.repos.length === 0) {
    out += 'repos   none registered\n';
  } else {
    out += '\n';
    out += table(
      ['id', 'path', 'account', 'access', 'status', 'cause'],
      status.repos.map((repo) => [
        repo.id,
        repo.path,
        repo.account,
        repo.access,
        repo.status,
        orDash(repo.access_cause),
      ]),
    );
  }

  if (status.notices.length > 0) {
    out += '\n';
    out += table(
      ['notice', 'recorded'],
      status.notices.map((notice) => [notice.key, notice.sent_at]),
    );
  }

  if (status.targets.length > 0) {
    out += '\n';
    out += table(
      ['repo', 'branch', 'trust', 'paused', 'reason'],
      status.targets.map((target) => [
        target.repo_id,
        target.branch,
        orDash(target.trust),
        yesNo(target.paused),
        orDash(target.reason),
      ]),
    );
  }

  return out;
}

export const statusModule: CommandModule = {
  name: 'status',
  summary: 'Service health: counts, repos, accounts and trust per target',
  verbs: [
    {
      verb: null,
      command: 'status',
      summary: 'Service health, counts, repos, accounts and trust per target',
      usage: 'nova status',
      positionals: [],
      flags: [],
      examples: ['nova status', 'nova status --json'],
      run: async (context) => {
        const status = await callService<StatusPayload>('service.status', undefined, {
          env: context.env,
          cwd: context.cwd,
        });
        return { data: status, human: renderStatus(status) };
      },
    },
  ],
};
