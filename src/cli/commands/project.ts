/**
 * `nova project`: one effort, one workspace, one or more repos.
 *
 * The prefix is the start of every task key of the project and cannot collide with another
 * project's, so it is derived once and shown.
 */
import type { ProjectDetail, ProjectSummary } from '../../registry/types.ts';
import { callService } from '../client.ts';
import { detail, orDash, shortId, table } from '../format.ts';
import { requireFlag } from '../args.ts';
import type { CommandModule } from '../types.ts';

function renderProject(project: ProjectSummary): string {
  return detail([
    ['project', project.slug],
    ['id', shortId(project.id)],
    ['workspace', project.workspace],
    ['prefix', project.prefix],
    ['title', orDash(project.title)],
    ['repos', project.repos],
  ]);
}

function renderProjects(projects: readonly ProjectSummary[]): string {
  if (projects.length === 0) return 'no project registered\n';
  return table(
    ['slug', 'prefix', 'workspace', 'repos', 'title'],
    projects.map((project) => [
      project.slug,
      project.prefix,
      project.workspace,
      String(project.repos),
      orDash(project.title),
    ]),
  );
}

function renderProjectDetail(detailOfProject: ProjectDetail): string {
  const workspace = detailOfProject.workspace;
  let out = detail([
    ['project', detailOfProject.project.slug],
    ['id', shortId(detailOfProject.project.id)],
    ['workspace', workspace.name],
    ['prefix', detailOfProject.project.prefix],
    ['title', orDash(detailOfProject.project.title)],
  ]);

  if (detailOfProject.repos.length === 0) {
    out += 'repos: no repo linked yet\n';
    return out;
  }
  out += '\n';
  out += table(
    ['id', 'path', 'repo', 'status'],
    detailOfProject.repos.map((repo) => [
      shortId(repo.id),
      repo.local_path,
      `${repo.gh_owner}/${repo.gh_name}`,
      repo.status,
    ]),
  );
  return out;
}

export const projectModule: CommandModule = {
  name: 'project',
  summary: 'Register a project under one workspace and inspect the registered ones',
  verbs: [
    {
      verb: 'add',
      command: 'project.add',
      summary: 'Register a project under a workspace',
      usage: 'nova project add <slug> --workspace <name> [--title <t>] [--prefix <P>]',
      positionals: ['slug'],
      flags: [
        { name: 'workspace', kind: 'string', placeholder: '<name>', description: 'Workspace the project belongs to' },
        { name: 'title', kind: 'string', placeholder: '<t>', description: 'Human title shown in reports' },
        { name: 'prefix', kind: 'string', placeholder: '<P>', description: 'Task-key prefix (default: derived from the slug)' },
      ],
      examples: ['nova project add app --workspace personal', 'nova project add app --workspace personal --prefix APP'],
      run: async (context) => {
        const workspace = requireFlag(context.args, 'workspace', 'project.add');
        const project = await callService<ProjectSummary>(
          'project.add',
          {
            slug: context.args.positionals[0],
            workspace,
            title: context.args.get('title'),
            prefix: context.args.get('prefix'),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: project, human: renderProject(project) };
      },
    },
    {
      verb: 'list',
      command: 'project.list',
      summary: 'List projects, optionally only those of one workspace',
      usage: 'nova project list [--workspace <name>]',
      positionals: [],
      flags: [{ name: 'workspace', kind: 'string', placeholder: '<name>', description: 'Only this workspace' }],
      examples: ['nova project list', 'nova project list --workspace personal'],
      run: async (context) => {
        const projects = await callService<ProjectSummary[]>(
          'project.list',
          { workspace: context.args.get('workspace') },
          { env: context.env, cwd: context.cwd },
        );
        return { data: projects, human: renderProjects(projects) };
      },
    },
    {
      verb: 'show',
      command: 'project.show',
      summary: 'Show one project, its workspace and its repos',
      usage: 'nova project show <slug>',
      positionals: ['slug'],
      flags: [],
      examples: ['nova project show app'],
      run: async (context) => {
        const shown = await callService<ProjectDetail>(
          'project.show',
          { slug: context.args.positionals[0] },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: renderProjectDetail(shown) };
      },
    },
  ],
};
