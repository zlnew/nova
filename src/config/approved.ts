/**
 * Approved config versions: reading them, showing the draft, and recording an approval.
 *
 * A repo's config binds only once a version of it has been approved, and the version that
 * binds is the bytes filed in the content-addressed store under that decision: the owner's
 * working copy, the diff against the previous version and the whole rule list are what the
 * owner was shown, so a later edit to the file cannot change what applies. The row keeps the
 * sha256, which is also the name the bytes are filed under, so reading them proves they are
 * the ones that were approved.
 *
 * The approval is an owner decision. This module builds the facts the owner is shown and
 * applies the decision; the decision machinery runs both in its transaction, and the file is
 * read once more at commit and must still hash to the digest that was shown.
 */
import type { DatabaseSync } from 'node:sqlite';
import { conflictError, internalError, notFoundError, refusedError } from '../core/errors.ts';
import { isAbsentFile, MAX_TEXT_FILE_BYTES, readRepoFile } from '../core/files.ts';
import { appendEvent } from '../core/events.ts';
import type { CommittedDecision, DecisionEnv, DecisionValues } from '../decisions/kinds.ts';
import { ulid } from '../store/id.ts';
import { unifiedDiff } from './diff.ts';
import { CONFIG_FILE, type Config } from './model.ts';
import { parseConfig } from './parse.ts';

/** Where an approved version came from, as the stored `source` names it. */
export const SOURCE_WORKING_COPY = 'working copy';

/** One `config_versions` row. */
export interface ConfigVersion {
  readonly id: string;
  readonly repo_id: string;
  readonly digest: string;
  /** The sha256 the approved bytes are filed under in the blob store. */
  readonly blob: string;
  readonly source: string;
  readonly account: string;
  readonly git_identity: string;
  readonly status: 'approved' | 'superseded';
  readonly decision_id: string;
  readonly created_at: string;
}

/** The repo columns a config needs. */
interface ConfigRepo {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly git_identity: string;
  readonly rights_json: string;
}

/** The blob store a decision was given, or a refusal naming what is missing. */
function blobsOf(env: DecisionEnv): NonNullable<DecisionEnv['blobs']> {
  if (env.blobs === undefined) {
    throw internalError(
      'this decision needs the state directory, and was called without one',
      'The service passes its blob store to every decision; a caller outside it must pass one too.',
    );
  }
  return env.blobs;
}

function repoOf(row: Record<string, unknown>): ConfigRepo {
  return {
    id: String(row['id']),
    local_path: String(row['local_path']),
    gh_owner: String(row['gh_owner']),
    gh_name: String(row['gh_name']),
    account: String(row['account']),
    git_identity: String(row['git_identity']),
    rights_json: String(row['rights_json']),
  };
}

function loadRepo(db: DatabaseSync, repoId: string): ConfigRepo {
  const row = db.prepare('SELECT * FROM repos WHERE id = ?').get(repoId);
  if (row === undefined) {
    throw notFoundError(`No repo has id ${repoId}.`, 'Run "nova repo list" to see the registered repos.');
  }
  return repoOf(row as Record<string, unknown>);
}

/** The bytes of an approved version, read from the store and checked against their name. */
function approvedBytes(env: DecisionEnv, version: ConfigVersion): string {
  return Buffer.from(blobsOf(env).get(version.blob)).toString('utf8');
}

function versionOf(row: Record<string, unknown>): ConfigVersion {
  return {
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    digest: String(row['digest']),
    blob: String(row['blob']),
    source: String(row['source']),
    account: String(row['account']),
    git_identity: String(row['git_identity']),
    status: String(row['status']) === 'approved' ? 'approved' : 'superseded',
    decision_id: String(row['decision_id']),
    created_at: String(row['created_at']),
  };
}

/** The version that binds now, or undefined while the repo has none approved. */
export function approvedVersion(db: DatabaseSync, repoId: string): ConfigVersion | undefined {
  const row = db.prepare("SELECT * FROM config_versions WHERE repo_id = ? AND status = 'approved'").get(repoId);
  return row === undefined ? undefined : versionOf(row as Record<string, unknown>);
}

/** The config that binds now, parsed; undefined while nothing is approved. */
export function approvedConfig(
  db: DatabaseSync,
  env: DecisionEnv,
  repoId: string,
): { version: ConfigVersion; config: Config } | undefined {
  const version = approvedVersion(db, repoId);
  if (version === undefined) return undefined;
  const repo = loadRepo(db, repoId);
  return {
    version,
    config: parseConfig(approvedBytes(env, version), { path: `${repo.gh_owner}/${repo.gh_name}: ${CONFIG_FILE}` }),
  };
}

/**
 * The owner's working copy: the bytes in the clone, their sha256, and the text they are.
 *
 * A link, a FIFO, an oversized file or text that is not UTF-8 is refused by the reader, so what
 * an approval files is always the file the owner has in the clone.
 */
function readWorkingCopy(repo: ConfigRepo): { text: string; digest: string; bytes: Buffer } {
  try {
    const file = readRepoFile(repo.local_path, CONFIG_FILE, { maxBytes: MAX_TEXT_FILE_BYTES });
    return { text: file.text, digest: file.digest, bytes: file.bytes };
  } catch (error) {
    if (!isAbsentFile(error)) throw error;
    throw refusedError(
      `There is no ${CONFIG_FILE} in ${repo.local_path}.`,
      `Write a starter with "nova init", edit it, then approve it again.`,
    );
  }
}

function rightsOf(rightsJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rightsJson);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // A rights record that cannot be read is shown as empty rather than hidden.
  }
  return {};
}

function diffBetween(
  env: DecisionEnv,
  previous: ConfigVersion | undefined,
  working: { text: string; digest: string },
): string {
  const from =
    previous === undefined
      ? `${CONFIG_FILE} (no approved version)`
      : `${CONFIG_FILE} (approved ${previous.digest.slice(0, 8)})`;
  return unifiedDiff(previous === undefined ? '' : approvedBytes(env, previous), working.text, {
    from,
    to: `${CONFIG_FILE} (working copy ${working.digest.slice(0, 8)})`,
  });
}

/** One rule as the owner sees it: where it points, and what it decides. */
function ruleFacts(config: Config): DecisionValues[] {
  return config.rules.map((rule, index) => ({
    index: index + 1,
    source: [...rule.source],
    target: [...rule.target],
    merger: rule.merger,
    profile: rule.profile,
    method: rule.method,
  }));
}

/**
 * Everything the owner is shown before approving a working copy: what changes, what rules
 * the file carries in order, whose account and identity the repo runs as, and that the
 * version binds at once.
 */
export function approvalFacts(
  db: DatabaseSync,
  repoId: string,
  _input: DecisionValues | undefined,
  env: DecisionEnv,
): DecisionValues {
  const repo = loadRepo(db, repoId);
  const working = readWorkingCopy(repo);
  const name = `${repo.gh_owner}/${repo.gh_name}`;
  const config = parseConfig(working.text, { path: `${name}: ${CONFIG_FILE}` });
  const previous = approvedVersion(db, repoId);

  return {
    repo: name,
    path: repo.local_path,
    source: SOURCE_WORKING_COPY,
    new_digest: working.digest,
    previous_digest: previous?.digest ?? null,
    diff: diffBetween(env, previous, working),
    rules: ruleFacts(config),
    api_account: { login: repo.account, rights: rightsOf(repo.rights_json) },
    git_identity: repo.git_identity,
    binds: 'Approving this version binds it at once for every PR of this repo.',
  };
}

function textOf(facts: DecisionValues, key: string): string {
  const value = facts[key];
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Records the approved version: the bytes, the digest, the account and identity that were
 * shown, as one row, and the previous version as superseded. The repo becomes active.
 *
 * The file is read once more: it must still hash to the digest the owner was shown, or the
 * approval is refused and the version that binds stays the one it was.
 */
export function applyConfigApproval(db: DatabaseSync, decision: CommittedDecision, env: DecisionEnv): void {
  const repo = loadRepo(db, decision.subject);
  const blobs = blobsOf(env);
  const digest = textOf(decision.facts, 'new_digest');
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw internalError('the approved config facts carry no digest');
  }

  const working = readWorkingCopy(repo);
  if (working.digest !== digest) {
    throw conflictError(
      `${CONFIG_FILE} changed after this approval was shown.`,
      'Approve the file again, so what binds is what you saw.',
    );
  }
  // Bytes first, under their sha256, and only then the row that names them.
  blobs.put(working.bytes);

  const previous = approvedVersion(db, repo.id);
  const at = decision.at.toISOString();
  db.prepare("UPDATE config_versions SET status = 'superseded' WHERE repo_id = ? AND status = 'approved'").run(repo.id);
  db.prepare(
    `INSERT INTO config_versions (id, repo_id, digest, blob, source, account, git_identity, status, decision_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)`,
  ).run(
    ulid(decision.at.getTime()),
    repo.id,
    digest,
    digest,
    textOf(decision.facts, 'source'),
    String((decision.facts['api_account'] as { login?: unknown } | undefined)?.login ?? ''),
    textOf(decision.facts, 'git_identity'),
    decision.id,
    at,
  );
  db.prepare("UPDATE repos SET status = 'active' WHERE id = ? AND status = 'inactive'").run(repo.id);
  appendEvent(db, {
    actor: 'owner',
    route: decision.route,
    type: 'config.approved',
    subject: repo.local_path,
    data: { repo: repo.id, digest, previous_digest: previous?.digest ?? null, source: textOf(decision.facts, 'source') },
    at,
    now: decision.at,
  });
}

/** The approved version as `nova config show` answers it. */
export interface ConfigShow {
  readonly repo: string;
  readonly name: string;
  readonly digest: string;
  readonly source: string;
  readonly account: string;
  readonly git_identity: string;
  readonly approved_at: string;
  readonly config: string;
}

/** The working copy against the approved version, as `nova config diff` answers it. */
export interface ConfigDifference {
  readonly repo: string;
  readonly name: string;
  readonly approved_digest: string | null;
  readonly working_digest: string;
  readonly changed: boolean;
  readonly diff: string;
}

/** The approved version as `nova config show` answers it. */
export function showConfig(db: DatabaseSync, env: DecisionEnv, repoId: string): ConfigShow {
  const repo = loadRepo(db, repoId);
  const version = approvedVersion(db, repo.id);
  if (version === undefined) {
    throw notFoundError(
      `No ${CONFIG_FILE} version is approved for ${repo.gh_owner}/${repo.gh_name}.`,
      `Approve one in your terminal with "nova config approve".`,
    );
  }
  return {
    repo: repo.id,
    name: `${repo.gh_owner}/${repo.gh_name}`,
    digest: version.digest,
    source: version.source,
    account: version.account,
    git_identity: version.git_identity,
    approved_at: version.created_at,
    config: approvedBytes(env, version),
  };
}

export function configDiff(db: DatabaseSync, env: DecisionEnv, repoId: string): ConfigDifference {
  const repo = loadRepo(db, repoId);
  const working = readWorkingCopy(repo);
  const version = approvedVersion(db, repo.id);
  return {
    repo: repo.id,
    name: `${repo.gh_owner}/${repo.gh_name}`,
    approved_digest: version?.digest ?? null,
    working_digest: working.digest,
    changed: version?.digest !== working.digest,
    diff: diffBetween(env, version, working),
  };
}
