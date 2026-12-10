import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import type { DecisionEnv } from '../../src/decisions/kinds.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';

/** A `nova.yaml` in the shape `nova init` writes, with the given settings replaced. */
export function configText(overrides: Record<string, unknown> = {}): string {
  const base: Record<string, unknown> = {
    version: 1,
    specs: [],
    default_profile: 'standard',
    checks: {},
    profiles: { standard: { checks: [], owner_review: false } },
    rules: [],
  };
  return stringify({ ...base, ...overrides }, { lineWidth: 0 });
}

/** The exit code a refused config carries: invalid input, not a usage or internal error. */
export function isRefused(error: unknown): boolean {
  const failure = error as { exitCode?: number; message?: string };
  if (failure.exitCode !== 4) {
    throw new Error(`expected exit 4, got ${failure.exitCode}: ${failure.message}`);
  }
  return true;
}

export interface ConfigSandbox {
  readonly db: DatabaseSync;
  readonly root: string;
  readonly repoId: string;
  readonly clone: string;
  /** Where approved bytes are kept, and what a decision kind is given. */
  readonly blobsRoot: string;
  readonly env: DecisionEnv;
  /** Writes the working copy, or removes it when `text` is null. */
  write(text: string | null): void;
  read(): string;
  close(): void;
}

const WORKSPACE_ID = 'WS0000000000000000000000';
const PROJECT_ID = 'PJ0000000000000000000000';
const REPO_ID = 'RP0000000000000000000000';

/**
 * One registered repo whose clone is a real folder, so the working copy is a real file.
 * The rows are written directly: git, SSH and the access check are the registry's business.
 */
export function configSandbox(): ConfigSandbox {
  const root = mkdtempSync(join(tmpdir(), `nova-config-${process.pid}-`));
  const clone = join(root, 'app');
  mkdirSync(clone, { recursive: true });
  const db = openDatabase(':memory:');
  const at = '2026-12-05T00:00:00.000Z';

  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    WORKSPACE_ID,
    'personal',
    join(root, 'personal'),
    at,
  );
  db.prepare(
    'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(PROJECT_ID, WORKSPACE_ID, 'app', 'APP', null, 1, at);
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                        rights_json, access, access_cause, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    REPO_ID,
    PROJECT_ID,
    clone,
    'acme',
    'app',
    'git@github.com:acme/app.git',
    'octocat',
    'octocat <octocat@example.com>',
    JSON.stringify({ admin: false, push: true, pull: true }),
    'ok',
    null,
    'inactive',
    at,
  );

  const sandbox: ConfigSandbox = {
    db,
    root,
    repoId: REPO_ID,
    clone,
    blobsRoot: join(root, 'blobs'),
    env: { blobs: createBlobStore(join(root, 'blobs')) },
    write: (text) => {
      if (text === null) {
        rmSync(join(clone, 'nova.yaml'), { force: true });
        return;
      }
      writeFileSync(join(clone, 'nova.yaml'), text);
    },
    read: () => readFileSync(join(clone, 'nova.yaml'), 'utf8'),
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  sandbox.write(configText());
  return sandbox;
}
