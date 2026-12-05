/**
 * Workspaces, projects and repos.
 *
 * A workspace is one folder the owner keeps projects in; a project belongs to one
 * workspace and gathers repos; a repo is the owner's local clone with a GitHub origin.
 * Every write runs in one transaction with the event that records it, so a refusal leaves
 * no row and no event behind.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../core/events.ts';
import { conflictError, internalError, notFoundError, refusedError } from '../core/errors.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import { resolveGitHubRemote, systemSshQuery } from './remote.ts';
import type {
  ProjectDetail,
  ProjectRow,
  ProjectSummary,
  RepoDetail,
  RepoRow,
  RepoSummary,
  WorkspaceRow,
  WorkspaceSummary,
} from './types.ts';

/** Workspace and project names: lowercase kebab-case, at most 64 characters. */
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** Project prefixes: uppercase, letter first, 2 to 8 characters. */
const PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,7}$/;

/** GitHub account names: alphanumeric or single hyphens, at most 39 characters. */
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** A written repo has no access result yet; the access check is a separate step. */
const UNCHECKED_CAUSE = 'the access check has not run yet';

/** Who caused a change, how, and when. */
export interface MutationContext {
  /** `owner`, `service` or `agent:<name>`. */
  readonly actor: string;
  /** `ui`, `terminal`, `mcp` or `service`. */
  readonly route: string;
  readonly now?: Date | undefined;
}

export interface AddWorkspaceInput extends MutationContext {
  readonly path: string;
  /** Base for a relative path: the directory the command ran in. */
  readonly cwd: string;
  readonly name?: string | undefined;
}

export interface RemoveWorkspaceInput extends MutationContext {
  readonly name?: string | undefined;
  readonly cwd: string;
}

export interface AddProjectInput extends MutationContext {
  readonly slug: string;
  readonly workspace: string;
  readonly title?: string | undefined;
  readonly prefix?: string | undefined;
}

export interface AddRepoInput extends MutationContext {
  readonly path: string;
  readonly cwd: string;
  readonly project: string;
  readonly account?: string | undefined;
  /** Environment for `git` and `ssh`; the service's own by default. */
  readonly env: NodeJS.ProcessEnv;
}

export interface AccountInput extends MutationContext {
  readonly ref: string;
  readonly cwd: string;
  readonly login: string;
}

export interface ResolveRepoInput {
  /** A repo id, an id prefix, or a path; the current folder when absent. */
  readonly ref?: string | undefined;
  readonly cwd: string;
}

type Row = Record<string, unknown>;

function record(value: unknown): Row {
  return value as Row;
}

function text(value: unknown): string {
  return value === null ? '' : String(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function workspaceOf(row: Row): WorkspaceRow {
  return {
    id: text(row['id']),
    name: text(row['name']),
    path: text(row['path']),
    created_at: text(row['created_at']),
  };
}

function projectOf(row: Row): ProjectRow {
  return {
    id: text(row['id']),
    workspace_id: text(row['workspace_id']),
    slug: text(row['slug']),
    prefix: text(row['prefix']),
    title: nullableText(row['title']),
    next_seq: Number(row['next_seq']),
    created_at: text(row['created_at']),
  };
}

function repoOf(row: Row): RepoRow {
  return {
    id: text(row['id']),
    project_id: text(row['project_id']),
    local_path: text(row['local_path']),
    gh_owner: text(row['gh_owner']),
    gh_name: text(row['gh_name']),
    remote_url: text(row['remote_url']),
    account: text(row['account']),
    git_identity: text(row['git_identity']),
    rights_json: text(row['rights_json']),
    access: text(row['access']) as RepoRow['access'],
    access_cause: nullableText(row['access_cause']),
    status: text(row['status']) as RepoRow['status'],
    created_at: text(row['created_at']),
  };
}

function hasAncestor(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

/** The existing directory a path argument names, or a refusal. */
function directoryOf(cwd: string, path: string): string {
  const absolute = resolve(cwd, path);
  if (!existsSync(absolute)) {
    throw refusedError(`There is no folder at ${absolute}.`, 'Pass a folder that exists.');
  }
  if (!statSync(absolute).isDirectory()) {
    throw refusedError(`${absolute} is not a folder.`, 'Pass a folder, not a file.');
  }
  return realpathSync(absolute);
}

function assertSlug(value: string, what: string): void {
  if (!SLUG_PATTERN.test(value)) {
    throw refusedError(
      `${JSON.stringify(value)} is not a valid ${what}.`,
      `Use lowercase letters, digits and hyphens, starting with a letter: ${SLUG_PATTERN}.`,
    );
  }
}

function assertPrefix(value: string): void {
  if (!PREFIX_PATTERN.test(value)) {
    throw refusedError(
      `${JSON.stringify(value)} is not a valid project prefix.`,
      `Use 2 to 8 uppercase letters or digits, starting with a letter: ${PREFIX_PATTERN}.`,
    );
  }
}

function assertLogin(value: string): void {
  if (!LOGIN_PATTERN.test(value)) {
    throw refusedError(
      `${JSON.stringify(value)} is not a GitHub account name.`,
      'Pass the login as GitHub writes it, for example "octocat".',
    );
  }
}

/** Lowercase kebab-case name for a folder, used when `--name` is absent. */
function nameFromPath(path: string): string {
  const name = basename(path)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  if (!SLUG_PATTERN.test(name)) {
    throw refusedError(
      `Cannot derive a workspace name from ${JSON.stringify(path)}.`,
      'Pass one with --name, for example --name personal.',
    );
  }
  return name;
}

/** A project prefix derived from its slug, when `--prefix` is absent. */
function prefixFromSlug(slug: string): string {
  const tokens = slug.split(/[^a-z0-9]+/).filter((token) => token !== '');
  let base = tokens.map((token) => token.charAt(0)).join('').toUpperCase();
  if (base.length < 2) base = `${base}${(tokens[0] ?? '').slice(1)}`.toUpperCase();
  base = base.replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]/.test(base)) base = `N${base}`;
  if (base.length < 2) base = base.padEnd(2, 'X');
  return base.slice(0, 4);
}

function stamp(context: MutationContext): Date {
  return context.now ?? new Date();
}

function requireWorkspace(db: DatabaseSync, name: string): WorkspaceRow {
  const row = db.prepare('SELECT * FROM workspaces WHERE name = ?').get(name);
  if (row === undefined) {
    throw notFoundError(`Workspace "${name}" is not registered.`, 'Run "nova workspace list" to see the registered folders.');
  }
  return workspaceOf(record(row));
}

function workspaceById(db: DatabaseSync, id: string): WorkspaceRow {
  const row = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
  if (row === undefined) throw internalError('a project points at a workspace that does not exist');
  return workspaceOf(record(row));
}

function requireProject(db: DatabaseSync, slug: string): ProjectRow {
  const row = db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug);
  if (row === undefined) {
    throw notFoundError(`Project "${slug}" is not registered.`, 'Run "nova project list" to see the projects.');
  }
  return projectOf(record(row));
}

function workspaceForPath(db: DatabaseSync, from: string): WorkspaceRow | null {
  const target = resolve(from);
  let found: WorkspaceRow | null = null;
  for (const row of db.prepare('SELECT * FROM workspaces').all()) {
    const workspace = workspaceOf(record(row));
    if (!hasAncestor(target, workspace.path)) continue;
    if (found === null || workspace.path.length > found.path.length) found = workspace;
  }
  return found;
}

/** Registers one folder as a workspace. */
export function addWorkspace(db: DatabaseSync, input: AddWorkspaceInput): WorkspaceRow {
  const path = directoryOf(input.cwd, input.path);
  const name = input.name ?? nameFromPath(path);
  assertSlug(name, 'workspace name');
  const at = stamp(input);

  return withTx(db, (tx) => {
    if (tx.prepare('SELECT 1 FROM workspaces WHERE name = ?').get(name) !== undefined) {
      throw conflictError(`Workspace "${name}" is already registered.`, 'Pass another name with --name, or remove the workspace first.');
    }
    if (tx.prepare('SELECT 1 FROM workspaces WHERE path = ?').get(path) !== undefined) {
      throw conflictError(`The folder ${path} is already registered as a workspace.`, 'Run "nova workspace list" to see it.');
    }

    const workspace: WorkspaceRow = { id: ulid(at.getTime()), name, path, created_at: at.toISOString() };
    tx.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      workspace.id,
      workspace.name,
      workspace.path,
      workspace.created_at,
    );
    appendEvent(tx, {
      actor: input.actor,
      route: input.route,
      type: 'workspace.added',
      subject: workspace.name,
      data: { workspace: workspace.id, name: workspace.name, path: workspace.path },
      now: at,
    });
    return workspace;
  });
}

/** Every registered workspace, by name. */
export function listWorkspaces(db: DatabaseSync): WorkspaceSummary[] {
  const rows = db
    .prepare(
      `SELECT w.*, (SELECT COUNT(*) FROM projects p WHERE p.workspace_id = w.id) AS projects
       FROM workspaces w ORDER BY w.name`,
    )
    .all();
  return rows.map((row) => {
    const entry = record(row);
    return { ...workspaceOf(entry), projects: Number(entry['projects']) };
  });
}

/** Removes a workspace by name, or the one containing the current folder. */
export function removeWorkspace(db: DatabaseSync, input: RemoveWorkspaceInput): WorkspaceRow {
  const at = stamp(input);

  return withTx(db, (tx) => {
    const workspace = input.name === undefined ? workspaceForPath(tx, input.cwd) : requireWorkspace(tx, input.name);
    if (workspace === null) {
      throw notFoundError(`No workspace holds ${resolve(input.cwd)}.`, 'Name it: "nova workspace remove <name>".');
    }

    const row = tx.prepare('SELECT COUNT(*) AS count FROM projects WHERE workspace_id = ?').get(workspace.id);
    const projects = row === undefined ? 0 : Number(record(row)['count']);
    if (projects > 0) {
      throw refusedError(
        `Workspace "${workspace.name}" still holds ${projects} project${projects === 1 ? '' : 's'}.`,
        'Remove its projects first.',
      );
    }

    tx.prepare('DELETE FROM workspaces WHERE id = ?').run(workspace.id);
    appendEvent(tx, {
      actor: input.actor,
      route: input.route,
      type: 'workspace.removed',
      subject: workspace.name,
      data: { workspace: workspace.id, name: workspace.name, path: workspace.path },
      now: at,
    });
    return workspace;
  });
}

/** Registers a project under one workspace. */
export function addProject(db: DatabaseSync, input: AddProjectInput): ProjectSummary {
  assertSlug(input.slug, 'project slug');
  const prefix = input.prefix ?? prefixFromSlug(input.slug);
  assertPrefix(prefix);
  const at = stamp(input);

  return withTx(db, (tx) => {
    const workspace = requireWorkspace(tx, input.workspace);
    if (tx.prepare('SELECT 1 FROM projects WHERE slug = ?').get(input.slug) !== undefined) {
      throw conflictError(`Project "${input.slug}" is already registered.`, 'Pass another slug, or show the project with "nova project show".');
    }
    const owner = tx.prepare('SELECT slug FROM projects WHERE prefix = ?').get(prefix);
    if (owner !== undefined) {
      throw conflictError(
        `Prefix "${prefix}" is already used by project "${text(record(owner)['slug'])}".`,
        'Pass another prefix with --prefix.',
      );
    }

    const project: ProjectRow = {
      id: ulid(at.getTime()),
      workspace_id: workspace.id,
      slug: input.slug,
      prefix,
      title: input.title ?? null,
      next_seq: 1,
      created_at: at.toISOString(),
    };
    tx.prepare(
      'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(project.id, project.workspace_id, project.slug, project.prefix, project.title, project.next_seq, project.created_at);
    appendEvent(tx, {
      actor: input.actor,
      route: input.route,
      type: 'project.added',
      subject: project.slug,
      data: { project: project.id, slug: project.slug, workspace: workspace.id, prefix: project.prefix },
      now: at,
    });
    return { ...project, workspace: workspace.name, repos: 0 };
  });
}

/** Projects, optionally only those of one workspace. */
export function listProjects(db: DatabaseSync, workspaceName?: string | undefined): ProjectSummary[] {
  const filter = workspaceName === undefined ? '' : 'WHERE w.name = ?';
  const rows = db
    .prepare(
      `SELECT p.*, w.name AS workspace, (SELECT COUNT(*) FROM repos r WHERE r.project_id = p.id) AS repos
       FROM projects p JOIN workspaces w ON w.id = p.workspace_id
       ${filter} ORDER BY p.slug`,
    )
    .all(...(workspaceName === undefined ? [] : [workspaceName]));
  return rows.map((row) => {
    const entry = record(row);
    return { ...projectOf(entry), workspace: text(entry['workspace']), repos: Number(entry['repos']) };
  });
}

/** One project with the workspace it belongs to and the repos it links. */
export function showProject(db: DatabaseSync, slug: string): ProjectDetail {
  const project = requireProject(db, slug);
  return {
    project,
    workspace: workspaceById(db, project.workspace_id),
    repos: listRepos(db, slug),
  };
}

/** Repos, optionally only those of one project. */
export function listRepos(db: DatabaseSync, projectSlug?: string | undefined): RepoSummary[] {
  const filter = projectSlug === undefined ? '' : 'WHERE p.slug = ?';
  const rows = db
    .prepare(
      `SELECT r.*, p.slug AS project, w.name AS workspace
       FROM repos r JOIN projects p ON p.id = r.project_id JOIN workspaces w ON w.id = p.workspace_id
       ${filter} ORDER BY r.local_path`,
    )
    .all(...(projectSlug === undefined ? [] : [projectSlug]));
  return rows.map((row) => {
    const entry = record(row);
    return { ...repoOf(entry), project: text(entry['project']), workspace: text(entry['workspace']) };
  });
}

function repoDetail(db: DatabaseSync, repo: RepoRow): RepoDetail {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(repo.project_id);
  if (project === undefined) throw internalError('a repo points at a project that does not exist');
  const owner = projectOf(record(project));
  return { repo, project: owner, workspace: workspaceById(db, owner.workspace_id) };
}

/** The repo whose clone holds `from`, matching the deepest path when clones nest. */
function repoForPath(db: DatabaseSync, from: string): RepoRow | null {
  const target = resolve(from);
  let found: RepoRow | null = null;
  for (const row of db.prepare('SELECT * FROM repos').all()) {
    const repo = repoOf(record(row));
    if (!hasAncestor(target, repo.local_path)) continue;
    if (found === null || repo.local_path.length > found.local_path.length) found = repo;
  }
  return found;
}

const ID_PREFIX = /^[0-9A-HJKMNP-TV-Z]{8,26}$/i;

function findRepoByRef(db: DatabaseSync, ref: string, cwd: string): RepoRow {
  const key = ref.trim();
  if (key === '') {
    throw notFoundError('No repo was named.', 'Pass a repo id or run the command inside a registered clone.');
  }

  if (ID_PREFIX.test(key)) {
    const exact = db.prepare('SELECT * FROM repos WHERE id = ?').get(key.toUpperCase());
    if (exact !== undefined) return repoOf(record(exact));

    const rows = db.prepare('SELECT * FROM repos WHERE id LIKE ?').all(`${key.toUpperCase()}%`);
    if (rows.length === 1) return repoOf(record(rows[0]));
    if (rows.length > 1) {
      throw conflictError(`"${key}" matches ${rows.length} repos.`, 'Pass more characters of the id.');
    }
    throw notFoundError(`No repo has id ${key}.`, 'Run "nova repo list" to see the registered repos.');
  }

  const byPath = repoForPath(db, resolve(cwd, key));
  if (byPath === null) {
    throw notFoundError(`${key} is not inside a registered repo.`, 'Run "nova repo list" to see the registered repos.');
  }
  return byPath;
}

/** A repo resolved from an id, an id prefix, a path, or the current folder. */
export function resolveRepo(db: DatabaseSync, input: ResolveRepoInput): RepoDetail {
  if (input.ref !== undefined) return repoDetail(db, findRepoByRef(db, input.ref, input.cwd));

  const repo = repoForPath(db, input.cwd);
  if (repo === null) {
    throw notFoundError(
      `${resolve(input.cwd)} is not inside a registered repo.`,
      'Register the clone with "nova repo add <path> --project <slug>".',
    );
  }
  return repoDetail(db, repo);
}

/** What a clone's `origin` points at, or a refusal when `git` cannot say. */
function gitOrigin(path: string, env: NodeJS.ProcessEnv, ...flags: string[]): string {
  const result = spawnSync('git', ['-C', path, 'remote', 'get-url', ...flags, 'origin'], {
    encoding: 'utf8',
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 10_000,
  });
  if (result.error !== undefined) {
    throw refusedError(
      `Cannot run git in ${path}: ${result.error.message}`,
      'Install git, then try again.',
    );
  }
  const url = String(result.stdout ?? '').trim();
  if (result.status !== 0 || url === '') {
    throw refusedError(
      `${path} is not a git clone with an "origin" remote.`,
      'Register the owner\'s clone, and point origin at GitHub: git remote add origin git@github.com:<owner>/<name>.git.',
    );
  }
  return url;
}

/**
 * Registers the owner's local clone of a GitHub repo.
 *
 * The clone must exist and have a GitHub `origin`; anything else is refused before a row
 * exists. The access check that proves the SSH key and token work is a separate step, so a
 * new repo records the cause instead of claiming a result.
 */
export function addRepo(db: DatabaseSync, input: AddRepoInput): RepoDetail {
  const project = requireProject(db, input.project);
  const localPath = directoryOf(input.cwd, input.path);
  const remoteUrl = gitOrigin(localPath, input.env);
  const remote = resolveGitHubRemote(remoteUrl, systemSshQuery(input.env));
  // A push URL can differ from the fetch URL; what is pushed to must be the same repository.
  for (const pushUrl of gitOrigin(localPath, input.env, '--push', '--all').split('\n')) {
    const target = resolveGitHubRemote(pushUrl, systemSshQuery(input.env));
    if (`${target.owner}/${target.name}`.toLowerCase() !== `${remote.owner}/${remote.name}`.toLowerCase()) {
      throw refusedError(
        `origin pushes to ${target.owner}/${target.name} but fetches from ${remote.owner}/${remote.name}.`,
        'Remove remote.origin.pushurl, or point it at the same repository.',
      );
    }
  }
  const account = input.account ?? '';
  if (account !== '') assertLogin(account);
  const at = stamp(input);

  return withTx(db, (tx) => {
    if (tx.prepare('SELECT 1 FROM repos WHERE local_path = ?').get(localPath) !== undefined) {
      throw conflictError(`${localPath} is already registered.`, 'Run "nova repo list" to see it.');
    }

    const repo: RepoRow = {
      id: ulid(at.getTime()),
      project_id: project.id,
      local_path: localPath,
      gh_owner: remote.owner,
      gh_name: remote.name,
      remote_url: remoteUrl,
      account,
      git_identity: '',
      rights_json: '{}',
      access: 'git_failed',
      access_cause: UNCHECKED_CAUSE,
      status: 'inactive',
      created_at: at.toISOString(),
    };
    tx.prepare(
      `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                          rights_json, access, access_cause, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      repo.id,
      repo.project_id,
      repo.local_path,
      repo.gh_owner,
      repo.gh_name,
      repo.remote_url,
      repo.account,
      repo.git_identity,
      repo.rights_json,
      repo.access,
      repo.access_cause,
      repo.status,
      repo.created_at,
    );
    appendEvent(tx, {
      actor: input.actor,
      route: input.route,
      type: 'repo.added',
      subject: repo.local_path,
      data: { repo: repo.id, project: project.id, owner: remote.owner, name: remote.name, remote: remoteUrl },
      now: at,
    });
    return repoDetail(tx, repo);
  });
}

/** Names the GitHub account a repo's API calls use, and makes the repo wait for approval. */
export function setRepoAccount(db: DatabaseSync, input: AccountInput): RepoRow {
  assertLogin(input.login);
  const at = stamp(input);

  return withTx(db, (tx) => {
    const repo = findRepoByRef(tx, input.ref, input.cwd);
    if (repo.account === input.login && repo.status === 'inactive') return repo;

    tx.prepare('UPDATE repos SET account = ?, status = ? WHERE id = ?').run(input.login, 'inactive', repo.id);
    appendEvent(tx, {
      actor: input.actor,
      route: input.route,
      type: 'repo.account_changed',
      subject: repo.local_path,
      data: { repo: repo.id, from: repo.account, to: input.login },
      now: at,
    });
    return { ...repo, account: input.login, status: 'inactive' as const };
  });
}
