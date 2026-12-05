/**
 * `nova workspace`: the folders Nova keeps projects in.
 *
 * A folder is registered once and named; projects hang from that name. Reads and writes
 * both go through the service, so the CLI never opens the database.
 */
import type { WorkspaceRow, WorkspaceSummary } from '../../registry/types.ts';
import { callService } from '../client.ts';
import { detail, orDash, shortId, table } from '../format.ts';
import type { CommandModule } from '../types.ts';

function renderWorkspace(workspace: WorkspaceRow): string {
  return detail([
    ['workspace', workspace.name],
    ['id', shortId(workspace.id)],
    ['path', workspace.path],
  ]);
}

function renderWorkspaces(workspaces: readonly WorkspaceSummary[]): string {
  if (workspaces.length === 0) return 'no workspace registered\n';
  return table(
    ['name', 'path', 'projects'],
    workspaces.map((workspace) => [workspace.name, workspace.path, String(workspace.projects)]),
  );
}

export const workspaceModule: CommandModule = {
  name: 'workspace',
  summary: 'Register a folder as a workspace and inspect the registered ones',
  verbs: [
    {
      verb: 'add',
      command: 'workspace.add',
      summary: 'Register a folder as a workspace',
      usage: 'nova workspace add <path> [--name <slug>]',
      positionals: ['path'],
      flags: [{ name: 'name', kind: 'string', placeholder: '<slug>', description: 'Workspace name (default: the folder name)' }],
      examples: ['nova workspace add ~/src/personal', 'nova workspace add . --name personal'],
      run: async (context) => {
        const workspace = await callService<WorkspaceRow>(
          'workspace.add',
          {
            path: context.args.positionals[0],
            cwd: context.cwd,
            name: context.args.get('name'),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: workspace, human: renderWorkspace(workspace) };
      },
    },
    {
      verb: 'list',
      command: 'workspace.list',
      summary: 'List the registered workspaces',
      usage: 'nova workspace list',
      positionals: [],
      flags: [],
      examples: ['nova workspace list', 'nova workspace list --json'],
      run: async (context) => {
        const workspaces = await callService<WorkspaceSummary[]>('workspace.list', {}, {
          env: context.env,
          cwd: context.cwd,
        });
        return { data: workspaces, human: renderWorkspaces(workspaces) };
      },
    },
    {
      verb: 'remove',
      command: 'workspace.remove',
      summary: 'Remove a workspace, when it holds no projects',
      usage: 'nova workspace remove [<name>]',
      positionals: ['name'],
      minPositionals: 0,
      flags: [],
      examples: ['nova workspace remove personal', 'nova workspace remove'],
      run: async (context) => {
        const workspace = await callService<WorkspaceRow>(
          'workspace.remove',
          { name: context.args.positionals[0], cwd: context.cwd },
          { env: context.env, cwd: context.cwd },
        );
        return { data: workspace, human: `removed workspace ${orDash(workspace.name)}\n` };
      },
    },
  ],
};
