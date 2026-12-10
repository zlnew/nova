import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionEnv, type DecisionKind } from '../../src/decisions/kinds.ts';
import { specApproveKind } from '../../src/specs/kind.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';

export const SPEC_PATH = 'docs/specs/requirements.md';
export const OTHER_SPEC_PATH = 'docs/specs/decisions.md';

export interface SpecSandbox {
  readonly db: DatabaseSync;
  readonly root: string;
  readonly clone: string;
  readonly repoId: string;
  readonly projectId: string;
  readonly blobsRoot: string;
  readonly env: DecisionEnv;
  /** Writes a file inside the clone, creating its folders; `null` removes it. */
  write(path: string, text: string | null): void;
  /** Writes exact bytes, for a file that is not valid UTF-8. */
  writeBytes(path: string, bytes: Uint8Array): void;
  read(path: string): string;
  close(): void;
}

const WORKSPACE_ID = 'WS0000000000000000000000';
const PROJECT_ID = 'PJ0000000000000000000000';
const REPO_ID = 'RP0000000000000000000000';

/**
 * One registered repo whose clone is a real folder, so a spec file and a `nova.yaml` are real
 * files. The rows are written directly: git, SSH and the access check belong to the registry.
 */
export function specSandbox(): SpecSandbox {
  const root = mkdtempSync(join(tmpdir(), `nova-specs-${process.pid}-`));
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

  const sandbox: SpecSandbox = {
    db,
    root,
    clone,
    repoId: REPO_ID,
    projectId: PROJECT_ID,
    blobsRoot: join(root, 'blobs'),
    env: { blobs: createBlobStore(join(root, 'blobs')) },
    write: (path, text) => {
      const full = join(clone, path);
      if (text === null) {
        rmSync(full, { force: true });
        return;
      }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    },
    writeBytes: (path, bytes) => {
      const full = join(clone, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, bytes);
    },
    read: (path) => readFileSync(join(clone, path), 'utf8'),
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  return sandbox;
}

/** A `nova.yaml` listing the given spec globs and one check named `unit`. */
export function configText(overrides: Record<string, unknown> = {}): string {
  const base: Record<string, unknown> = {
    version: 1,
    specs: ['docs/specs/*.md'],
    default_profile: 'standard',
    checks: { unit: { run: 'npm test', timeout_seconds: 600, proves: 'the tests pass' } },
    profiles: { standard: { checks: ['unit'] } },
    rules: [],
  };
  return stringify({ ...base, ...overrides }, { lineWidth: 0 });
}

/** Both kinds this area needs: the config an approval reads, and the spec approval itself. */
export function kinds(extra: readonly DecisionKind[] = []): ReturnType<typeof createDecisionKinds> {
  return createDecisionKinds([configApproveKind, specApproveKind, ...extra]);
}

/** Writes and approves a `nova.yaml`, so a spec file can be approved against it. */
export function approveConfig(box: SpecSandbox, overrides: Record<string, unknown> = {}): void {
  box.write('nova.yaml', configText(overrides));
  const prepared = prepareDecision(kinds(), box.db, { kind: CONFIG_APPROVE_KIND, subject: box.repoId }, box.env);
  commit(kinds(), box, prepared);
}

/** Prepares a spec approval, which is where the file and the project are checked. */
export function prepareSpec(box: SpecSandbox, path: string): PreparedChallenge {
  return prepareDecision(kinds(), box.db, { kind: SPEC_APPROVE_KIND, subject: box.repoId, input: { path } }, box.env);
}

/** Commits a prepared challenge in the terminal route, typing the digest back. */
export function commit(
  registry: ReturnType<typeof createDecisionKinds>,
  box: SpecSandbox,
  prepared: PreparedChallenge,
): { decision_id: string } {
  return commitDecision(
    registry,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest },
    box.env,
  );
}

/** Prepares and commits one spec approval, the way `nova spec approve` does. */
export function approveSpec(box: SpecSandbox, path: string): { decision_id: string } {
  return commit(kinds(), box, prepareSpec(box, path));
}

/** One row, asserted to exist. */
export function row(db: DatabaseSync, sql: string, ...params: string[]): Record<string, unknown> {
  const found = db.prepare(sql).get(...params);
  if (found === undefined) throw new Error(`expected a row from: ${sql}`);
  return found as Record<string, unknown>;
}

/** The exit code a refusal carries: invalid input, not a usage or internal error. */
export function isRefused(error: unknown): boolean {
  const failure = error as { exitCode?: number; message?: string };
  if (failure.exitCode !== 4) {
    throw new Error(`expected exit 4, got ${failure.exitCode}: ${failure.message}`);
  }
  return true;
}
