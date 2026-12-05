/**
 * Numbered migrations applied in order when a database is opened.
 *
 * The SQL is embedded so a packaged `dist/` runs from any install prefix with
 * no asset copying. This file is the only source of the schema: editing an
 * existing migration is never enough, a new one is added instead.
 */

export interface Migration {
  /** Monotonic schema version, also the `schema_migrations.version` value. */
  readonly version: number;
  /** Recorded in `schema_migrations.name`. */
  readonly name: string;
  /** Full DDL applied inside one transaction. */
  readonly sql: string;
}

const MIGRATION_0001_INIT = String.raw`
-- Nova 1 schema: every record the service keeps, one row per fact.
-- Rows in evidence and events are append-only; triggers refuse UPDATE and DELETE.

CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE workspaces (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  path       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE projects (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  slug         TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL UNIQUE,
  title        TEXT,
  next_seq     INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL
);

CREATE TABLE repos (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  local_path   TEXT NOT NULL UNIQUE,
  gh_owner     TEXT NOT NULL,
  gh_name      TEXT NOT NULL,
  remote_url   TEXT NOT NULL,
  account      TEXT NOT NULL,
  git_identity TEXT NOT NULL,
  rights_json  TEXT NOT NULL DEFAULT '{}',
  access       TEXT NOT NULL CHECK (access IN ('ok', 'git_failed', 'api_failed')),
  access_cause TEXT,
  status       TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive', 'active', 'missing')),
  created_at   TEXT NOT NULL
);

CREATE TABLE decisions (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  subject      TEXT NOT NULL,
  route        TEXT NOT NULL CHECK (route IN ('ui', 'terminal')),
  shown_digest TEXT NOT NULL,
  note         TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE challenges (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  subject     TEXT NOT NULL,
  shown_blob  TEXT NOT NULL,
  digest      TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE spec_versions (
  id          TEXT PRIMARY KEY,
  repo_id     TEXT NOT NULL REFERENCES repos(id),
  path        TEXT NOT NULL,
  digest      TEXT NOT NULL,
  blob        TEXT NOT NULL,
  status      TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  created_at  TEXT NOT NULL
);

CREATE TABLE requirements (
  spec_version_id TEXT NOT NULL REFERENCES spec_versions(id),
  req_id          TEXT NOT NULL,
  title           TEXT NOT NULL,
  domain          TEXT,
  phase           INTEGER NOT NULL,
  text            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (spec_version_id, req_id)
);

CREATE TABLE acs (
  spec_version_id TEXT NOT NULL REFERENCES spec_versions(id),
  ac_id           TEXT NOT NULL,
  req_id          TEXT NOT NULL,
  text            TEXT NOT NULL,
  verify_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (spec_version_id, ac_id)
);

CREATE TABLE config_versions (
  id           TEXT PRIMARY KEY,
  repo_id      TEXT NOT NULL REFERENCES repos(id),
  digest       TEXT NOT NULL,
  blob         TEXT NOT NULL,
  source       TEXT NOT NULL,
  account      TEXT NOT NULL,
  git_identity TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('approved', 'superseded')),
  decision_id  TEXT NOT NULL REFERENCES decisions(id),
  created_at   TEXT NOT NULL
);

CREATE TABLE tasks (
  id                   TEXT PRIMARY KEY,
  key                  TEXT NOT NULL UNIQUE,
  project_id           TEXT NOT NULL REFERENCES projects(id),
  repo_id              TEXT NOT NULL REFERENCES repos(id),
  objective            TEXT NOT NULL,
  maintenance_reason   TEXT,
  req_ids_json         TEXT NOT NULL DEFAULT '[]',
  source               TEXT NOT NULL,
  source_base          TEXT,
  target               TEXT NOT NULL,
  allowed_paths_json   TEXT NOT NULL DEFAULT '[]',
  state                TEXT NOT NULL CHECK (state IN (
                         'PROPOSED', 'READY', 'IN_PROGRESS', 'SUBMITTED', 'VERIFYING',
                         'CHANGES_REQUESTED', 'BLOCKED', 'NEEDS_APPROVAL', 'REVIEW',
                         'VERIFIED', 'COMPLETED', 'CANCELLED')),
  prior_state          TEXT,
  failures             INTEGER NOT NULL DEFAULT 0,
  approved_decision_id TEXT REFERENCES decisions(id),
  lease_id             TEXT,
  lease_holder         TEXT,
  lease_expires_at     TEXT,
  pr_id                TEXT REFERENCES managed_prs(id),
  landing              TEXT CHECK (landing IN ('verified', 'unverified')),
  created_at           TEXT NOT NULL
);

CREATE TABLE task_deps (
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  depends_on TEXT NOT NULL REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on)
);

CREATE TABLE notes (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  author     TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE packages (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  core_hash  TEXT NOT NULL,
  blob       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE submissions (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  commit_sha TEXT NOT NULL,
  summary    TEXT,
  agent      TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE managed_prs (
  id           TEXT PRIMARY KEY,
  repo_id      TEXT NOT NULL REFERENCES repos(id),
  number       INTEGER NOT NULL,
  source       TEXT NOT NULL,
  target       TEXT NOT NULL,
  task_id      TEXT REFERENCES tasks(id),
  rule_index   INTEGER NOT NULL,
  merger       TEXT NOT NULL,
  profile      TEXT NOT NULL,
  method       TEXT NOT NULL,
  state        TEXT NOT NULL,
  head_sha     TEXT,
  content_head TEXT,
  review_head  TEXT,
  adopted      INTEGER NOT NULL DEFAULT 0,
  decision_id  TEXT REFERENCES decisions(id),
  pr_etag      TEXT,
  status_etag  TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE runs (
  id                TEXT PRIMARY KEY,
  pr_id             TEXT NOT NULL REFERENCES managed_prs(id),
  head              TEXT NOT NULL,
  published         TEXT,
  target_tip        TEXT NOT NULL,
  merge_result      TEXT,
  merge_tree        TEXT,
  spec_digests_json TEXT NOT NULL DEFAULT '{}',
  config_digest     TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'interrupted', 'cancelled')),
  outcome           TEXT,
  created_at        TEXT NOT NULL
);

CREATE TABLE evidence (
  id             TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL REFERENCES runs(id),
  gate           TEXT NOT NULL,
  check_name     TEXT,
  command        TEXT,
  exit_code      INTEGER,
  result         TEXT NOT NULL CHECK (result IN ('PASS', 'FAIL', 'NOT_RUN', 'INCONCLUSIVE')),
  findings_json  TEXT NOT NULL DEFAULT '[]',
  tests_blob     TEXT,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  started_at     TEXT NOT NULL,
  ended_at       TEXT,
  created_at     TEXT NOT NULL
);

CREATE TABLE waivers (
  id                  TEXT PRIMARY KEY,
  gate                TEXT NOT NULL,
  task_id             TEXT REFERENCES tasks(id),
  pr_id               TEXT REFERENCES managed_prs(id),
  rationale           TEXT NOT NULL,
  risk                TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  decision_id         TEXT NOT NULL REFERENCES decisions(id),
  revoked_decision_id TEXT REFERENCES decisions(id),
  created_at          TEXT NOT NULL
);

CREATE TABLE restores (
  id          TEXT PRIMARY KEY,
  last_seq    INTEGER NOT NULL,
  last_hash   TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  created_at  TEXT NOT NULL
);

CREATE TABLE notices (
  key        TEXT PRIMARY KEY,
  sent_at    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE targets (
  repo_id    TEXT NOT NULL REFERENCES repos(id),
  branch     TEXT NOT NULL,
  paused     INTEGER NOT NULL DEFAULT 0,
  trust      TEXT NOT NULL CHECK (trust IN ('L0', 'L1')),
  reason     TEXT,
  checked_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, branch)
);

CREATE TABLE branch_tips (
  repo_id    TEXT NOT NULL REFERENCES repos(id),
  branch     TEXT NOT NULL,
  sha        TEXT NOT NULL,
  seen_at    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, branch)
);

CREATE TABLE pushes (
  id             TEXT PRIMARY KEY,
  repo_id        TEXT NOT NULL REFERENCES repos(id),
  branch         TEXT NOT NULL,
  sha            TEXT NOT NULL,
  created_branch INTEGER NOT NULL DEFAULT 0,
  state          TEXT NOT NULL CHECK (state IN ('intent', 'done', 'failed')),
  created_at     TEXT NOT NULL
);

CREATE TABLE merge_queue (
  id         TEXT PRIMARY KEY,
  repo_id    TEXT NOT NULL REFERENCES repos(id),
  target     TEXT NOT NULL,
  pr_id      TEXT NOT NULL REFERENCES managed_prs(id),
  state      TEXT NOT NULL CHECK (state IN ('waiting', 'merging', 'done', 'failed')),
  attempt    TEXT NOT NULL DEFAULT 'none' CHECK (attempt IN ('none', 'calling', 'done')),
  result_sha TEXT,
  reason     TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE landings (
  pr_id            TEXT PRIMARY KEY REFERENCES managed_prs(id),
  merge_commit_sha TEXT NOT NULL,
  landed_tree      TEXT NOT NULL,
  verified_tree    TEXT,
  verdict          TEXT NOT NULL,
  created_at       TEXT NOT NULL
);

CREATE TABLE outside_work (
  id              TEXT PRIMARY KEY,
  repo_id         TEXT NOT NULL REFERENCES repos(id),
  branch          TEXT NOT NULL,
  from_sha        TEXT NOT NULL,
  to_sha          TEXT NOT NULL,
  commits_json    TEXT NOT NULL,
  files_json      TEXT NOT NULL,
  touched_json    TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('push', 'rewrite', 'foreign_status', 'direct_push')),
  ack_decision_id TEXT REFERENCES decisions(id),
  created_at      TEXT NOT NULL
);

CREATE TABLE statuses (
  id          TEXT PRIMARY KEY,
  repo_id     TEXT NOT NULL REFERENCES repos(id),
  sha         TEXT NOT NULL,
  github_id   TEXT,
  state       TEXT NOT NULL,
  description TEXT NOT NULL,
  chain_seq   INTEGER,
  chain_hash  TEXT,
  outcome     TEXT NOT NULL CHECK (outcome IN ('intent', 'posted', 'failed')),
  created_at  TEXT NOT NULL
);

CREATE TABLE reports (
  id         TEXT PRIMARY KEY,
  task_id    TEXT REFERENCES tasks(id),
  pr_id      TEXT REFERENCES managed_prs(id),
  md_blob    TEXT NOT NULL,
  html_blob  TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE events (
  seq        INTEGER PRIMARY KEY,
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  route      TEXT NOT NULL,
  type       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  data_json  TEXT NOT NULL DEFAULT '{}',
  prev_hash  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE owner_secret (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  salt                 TEXT NOT NULL,
  hash                 TEXT NOT NULL,
  n                    INTEGER NOT NULL,
  r                    INTEGER NOT NULL,
  p                    INTEGER NOT NULL,
  failed_attempts_json TEXT NOT NULL DEFAULT '[]',
  created_at           TEXT NOT NULL
);

CREATE TRIGGER evidence_no_update BEFORE UPDATE ON evidence
BEGIN
  SELECT RAISE(ABORT, 'evidence is append-only');
END;

CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence
BEGIN
  SELECT RAISE(ABORT, 'evidence is append-only');
END;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only');
END;
`;

/** Every migration this binary knows, oldest first. */
export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: '0001_init', sql: MIGRATION_0001_INIT }];

/** Highest schema version this binary can run. */
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
