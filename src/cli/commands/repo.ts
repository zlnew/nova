/**
 * `nova repo`: the owner's clones, one GitHub repository each.
 *
 * A repo is registered by its clone, so its folder resolves back to its project and
 * workspace. Resolution is the service's: the command sends the folder it ran in and the
 * service finds the deepest registered clone that holds it.
 */
import { githubPaused } from '../../github/access.ts';
import type { RepoDetail, RepoRow, RepoSummary } from '../../registry/types.ts';
import { requireFlag } from '../args.ts';
import { callService } from '../client.ts';
import { detail, orDash, shortId, table } from '../format.ts';
import type { CommandModule } from '../types.ts';

function renderRepo(repo: RepoRow): string {
  return detail([
    ['id', shortId(repo.id)],
    ['path', repo.local_path],
    ['account', orDash(repo.account)],
    ['status', repo.status],
  ]);
}

/** What the account may do, as the API half read it. */
function renderRights(rightsJson: string): string {
  try {
    const rights = JSON.parse(rightsJson) as { admin?: unknown; push?: unknown };
    if (typeof rights.admin === 'boolean' && typeof rights.push === 'boolean') {
      return `admin ${rights.admin ? 'yes' : 'no'}, push ${rights.push ? 'yes' : 'no'}`;
    }
  } catch {
    // Not a rights object: show what the row holds rather than guess.
  }
  return rightsJson === '' ? '{}' : rightsJson;
}

function renderRepoDetail(shown: RepoDetail): string {
  const repo = shown.repo;
  const lines: Array<readonly [string, string]> = [
    ['repo', `${repo.gh_owner}/${repo.gh_name}`],
    ['id', shortId(repo.id)],
    ['path', repo.local_path],
    ['remote', repo.remote_url],
    ['project', shown.project.slug],
    ['workspace', shown.workspace.name],
    ['account', orDash(repo.account)],
    ['git identity', orDash(repo.git_identity)],
    ['rights', renderRights(repo.rights_json)],
    ['status', repo.status],
    ['access', repo.access],
    ['github', githubPaused(repo) ? 'paused' : 'active'],
  ];
  if (repo.access_cause !== null && repo.access_cause !== '') lines.push(['cause', repo.access_cause]);
  return detail(lines);
}

function renderRepos(repos: readonly RepoSummary[]): string {
  if (repos.length === 0) return 'no repo registered\n';
  return table(
    ['id', 'project', 'repo', 'account', 'status'],
    repos.map((repo) => [
      shortId(repo.id),
      repo.project,
      `${repo.gh_owner}/${repo.gh_name}`,
      orDash(repo.account),
      repo.status,
    ]),
  );
}

export const repoModule: CommandModule = {
  name: 'repo',
  summary: 'Register the clones Nova may work on and inspect the registered ones',
  verbs: [
    {
      verb: 'add',
      command: 'repo.add',
      summary: 'Register a local clone with a GitHub origin',
      usage: 'nova repo add <path> --project <slug> [--account <login>]',
      positionals: ['path'],
      flags: [
        { name: 'project', kind: 'string', placeholder: '<slug>', description: 'Project the repo belongs to' },
        { name: 'account', kind: 'string', placeholder: '<login>', description: 'GitHub account its API calls use' },
      ],
      examples: ['nova repo add . --project app', 'nova repo add ~/src/app --project app --account octocat'],
      run: async (context) => {
        const project = requireFlag(context.args, 'project', 'repo.add');
        const shown = await callService<RepoDetail>(
          'repo.add',
          {
            path: context.args.positionals[0],
            cwd: context.cwd,
            project,
            account: context.args.get('account'),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: renderRepoDetail(shown) };
      },
    },
    {
      verb: 'account',
      command: 'repo.account',
      summary: 'Name the GitHub account a repo uses; the repo waits for its config to be approved',
      usage: 'nova repo account <id> <login>',
      positionals: ['id', 'login'],
      flags: [],
      examples: ['nova repo account 01JC0K7Q octocat'],
      run: async (context) => {
        const repo = await callService<RepoRow>(
          'repo.account',
          {
            id: context.args.positionals[0],
            login: context.args.positionals[1],
            cwd: context.cwd,
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: repo, human: renderRepo(repo) };
      },
    },
    {
      verb: 'list',
      command: 'repo.list',
      summary: 'List repos, optionally only those of one project',
      usage: 'nova repo list [--project <slug>]',
      positionals: [],
      flags: [{ name: 'project', kind: 'string', placeholder: '<slug>', description: 'Only this project' }],
      examples: ['nova repo list', 'nova repo list --project app'],
      run: async (context) => {
        const repos = await callService<RepoSummary[]>(
          'repo.list',
          { project: context.args.get('project') },
          { env: context.env, cwd: context.cwd },
        );
        return { data: repos, human: renderRepos(repos) };
      },
    },
    {
      verb: 'show',
      command: 'repo.show',
      summary: 'Show one repo, its project and its workspace; resolve from the current folder',
      usage: 'nova repo show [<id>]',
      positionals: ['id'],
      minPositionals: 0,
      flags: [],
      examples: ['nova repo show', 'nova repo show 01JC0K7Q', 'nova repo show --repo ../app'],
      run: async (context) => {
        const ref = context.args.positionals[0] ?? context.options.repo;
        const shown = await callService<RepoDetail>(
          'repo.show',
          { ref, cwd: context.cwd },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: renderRepoDetail(shown) };
      },
    },
  ],
};
