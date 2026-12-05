/**
 * Shapes the registry hands to the CLI.
 *
 * Plain data only: the CLI renders these, and no field here needs the database driver.
 */

/** One `workspaces` row. */
export interface WorkspaceRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly created_at: string;
}

/** A workspace plus the number of projects it holds. */
export interface WorkspaceSummary extends WorkspaceRow {
  readonly projects: number;
}

/** One `projects` row. */
export interface ProjectRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly slug: string;
  readonly prefix: string;
  readonly title: string | null;
  readonly next_seq: number;
  readonly created_at: string;
}

/** A project with its workspace name and how many repos it links. */
export interface ProjectSummary extends ProjectRow {
  readonly workspace: string;
  readonly repos: number;
}

/** One `repos` row. */
export interface RepoRow {
  readonly id: string;
  readonly project_id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly remote_url: string;
  readonly account: string;
  readonly git_identity: string;
  readonly rights_json: string;
  readonly access: 'ok' | 'git_failed' | 'api_failed';
  readonly access_cause: string | null;
  readonly status: 'inactive' | 'active' | 'missing';
  readonly created_at: string;
}

/** A repo with the project slug and workspace name it belongs to. */
export interface RepoSummary extends RepoRow {
  readonly project: string;
  readonly workspace: string;
}

/** A repo and both records it hangs from, as one resolution returns them. */
export interface RepoDetail {
  readonly repo: RepoRow;
  readonly project: ProjectRow;
  readonly workspace: WorkspaceRow;
}

/** A project with everything a `show` needs. */
export interface ProjectDetail {
  readonly project: ProjectRow;
  readonly workspace: WorkspaceRow;
  readonly repos: RepoSummary[];
}
