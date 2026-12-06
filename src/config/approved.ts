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
import { findTaskById, loadTask } from '../tasks/store.ts';
import { ulid } from '../store/id.ts';
import { unifiedDiff } from './diff.ts';
import { CONFIG_FILE, type Config } from './model.ts';
import { parseConfig } from './parse.ts';

/** Where an approved version came from, as the stored `source` names it. */
export const SOURCE_WORKING_COPY = 'working copy';

/** One of the two places an approval's bytes are read from, as the facts name it. */
export const APPROVAL_FROM_MERGE_RESULT = 'merge result';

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

/**
 * What the owner is approving, and where its bytes are read from.
 *
 * An approval is either the working copy — the bytes in the owner's clone, which is the
 * default — or a version a finished run verified, named by the task it belongs to or the pull
 * request it is on. The version from a run is read from that run's evidence: the bytes the
 * `config-change` gate read out of the merge result and kept, so what binds afterwards is
 * exactly what the run judged, not what the clone holds now.
 */
interface ApprovalTarget {
  readonly repo_id: string;
  readonly kind: 'working copy' | 'merge result';
  readonly source: string;
  readonly task: string | null;
  readonly pr: number | null;
}

function inputText(input: DecisionValues, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function inputNumber(input: DecisionValues, key: string): number | undefined {
  const value = input[key];
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^[0-9]+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** The task a pull request of one repo carries, or null when it carries none. */
function loadPr(db: DatabaseSync, repoId: string, number: number): { task_id: string | null } {
  const row = db.prepare('SELECT id, task_id FROM managed_prs WHERE repo_id = ? AND number = ?').get(repoId, number);
  if (row === undefined) {
    throw notFoundError(
      `Pull request ${String(number)} of this repo is not one nova knows.`,
      'Run "nova pr list" to see the pull requests of this repo.',
    );
  }
  const record = row as Record<string, unknown>;
  return { task_id: record['task_id'] === null || record['task_id'] === undefined ? null : String(record['task_id']) };
}

/**
 * What one approval is about: the working copy of a repo, or the version of a finished run.
 *
 * The kind reads its two flags out of the decision's input, so a run is named the way the owner
 * named it — `--task APP-1` or `--pr 34` — and every other approval is the working copy of the
 * repo its subject names.
 */
function targetOf(db: DatabaseSync, subject: string, input: DecisionValues): ApprovalTarget {
  const task = inputText(input, 'task');
  if (task !== undefined) {
    const row = loadTask(db, task);
    return { repo_id: row.repo_id, kind: 'merge result', source: `merge result of ${row.key}`, task: row.key, pr: null };
  }
  const pr = inputNumber(input, 'pr');
  if (pr !== undefined) {
    const repoId = inputText(input, 'repo');
    if (repoId === undefined) {
      throw refusedError(
        'A config approval named by pull request needs the repo that pull request is on.',
        'Run it in the repo\'s own folder, or name the repo with --repo.',
      );
    }
    const repo = loadRepo(db, repoId);
    const found = loadPr(db, repo.id, pr);
    if (found.task_id === null) {
      throw refusedError(
        `Pull request ${String(pr)} is not a task, so it holds no run to approve a version from.`,
        'Approve the working copy instead, or name the task with --task.',
      );
    }
    const row = findTaskById(db, found.task_id);
    return { repo_id: repo.id, kind: 'merge result', source: `merge result of PR ${String(pr)}`, task: row?.key ?? null, pr };
  }
  return { repo_id: subject, kind: 'working copy', source: SOURCE_WORKING_COPY, task: null, pr: null };
}

/** One version's bytes, where they came from, and the run that judged them. */
interface VersionBytes {
  readonly text: string;
  readonly digest: string;
  readonly source: string;
  readonly run: string | null;
  readonly merge_result: string | null;
}

/**
 * The config a finished run of a task actually verified.
 *
 * The run's `config-change` gate read `nova.yaml` out of the merge result by its sha and kept
 * the bytes as an artifact, so the version is read back from the evidence rather than from the
 * clone, whose working copy may have moved since. Only a run that changed the config kept the
 * bytes; a run that did not change it holds no version to approve.
 */
function mergeResultVersion(db: DatabaseSync, env: DecisionEnv, target: ApprovalTarget): VersionBytes {
  const run =
    target.task === null
      ? undefined
      : (db
          .prepare(
            `SELECT r.id AS id, r.merge_result AS merge_result FROM runs r
               JOIN managed_prs p ON p.id = r.pr_id
              WHERE p.task_id = (SELECT id FROM tasks WHERE key = ?)
                AND r.state = 'done' AND r.merge_result IS NOT NULL
              ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
          )
          .get(target.task) as Record<string, unknown> | undefined);
  if (run === undefined) {
    throw refusedError(
      `${target.task ?? `PR ${String(target.pr ?? '')}`} has no finished run to approve a version from.`,
      'Submit the work, let its run finish, and approve the version it verified.',
    );
  }
  const runId = String(run['id']);
  const row = db.prepare("SELECT artifacts_json FROM evidence WHERE run_id = ? AND gate = 'config-change' ORDER BY rowid DESC LIMIT 1").get(runId) as
    | Record<string, unknown>
    | undefined;
  const digest = digestOfArtifact(row === undefined ? '[]' : String(row['artifacts_json']));
  if (digest === null) {
    throw refusedError(
      `The run of ${target.task ?? `PR ${String(target.pr ?? '')}`} did not change ${CONFIG_FILE}, so it holds no version to approve.`,
      'Nothing needs approving for that run; the approved version is the one it verified with.',
    );
  }
  const bytes = Buffer.from(blobsOf(env).get(digest));
  return { text: bytes.toString('utf8'), digest, source: target.source, run: runId, merge_result: String(run['merge_result']) };
}

/** The digest of the artifact one evidence row kept under the config's name, or null. */
function digestOfArtifact(artifactsJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(artifactsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record['name'] !== CONFIG_FILE) continue;
    const sha = record['sha256'];
    if (typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha)) return sha;
  }
  return null;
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
 * Everything the owner is shown before approving a version: what changes, what rules the file
 * carries in order, whose account and identity the repo runs as, and that the version binds at
 * once. The bytes are the working copy unless the decision named a task or a pull request, whose
 * finished run then supplies the version it verified.
 */
export function approvalFacts(
  db: DatabaseSync,
  subject: string,
  input: DecisionValues | undefined,
  env: DecisionEnv,
): DecisionValues {
  const target = targetOf(db, subject, input ?? {});
  const repo = loadRepo(db, target.repo_id);
  const version = target.kind === 'working copy' ? { ...readWorkingCopy(repo), source: SOURCE_WORKING_COPY, run: null, merge_result: null } : mergeResultVersion(db, env, target);
  const name = `${repo.gh_owner}/${repo.gh_name}`;
  const config = parseConfig(version.text, { path: `${name}: ${CONFIG_FILE}` });
  const previous = approvedVersion(db, repo.id);

  return {
    repo: name,
    repo_id: repo.id,
    path: repo.local_path,
    source: version.source,
    source_kind: target.kind,
    run: version.run,
    merge_result: version.merge_result,
    new_digest: version.digest,
    previous_digest: previous?.digest ?? null,
    diff: diffBetween(env, previous, version),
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
 * A working copy is read once more: it must still hash to the digest the owner was shown, or the
 * approval is refused and the version that binds stays the one it was. An approval from a run
 * reads the bytes the run kept, under the digest they were filed with, so what binds is exactly
 * the version that run verified.
 */
export function applyConfigApproval(db: DatabaseSync, decision: CommittedDecision, env: DecisionEnv): void {
  const blobs = blobsOf(env);
  const repoId = textOf(decision.facts, 'repo_id');
  if (repoId === '') throw internalError('the approved config facts name no repo');
  const repo = loadRepo(db, repoId);
  const digest = textOf(decision.facts, 'new_digest');
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw internalError('the approved config facts carry no digest');
  }

  let bytes: Buffer;
  if (textOf(decision.facts, 'source_kind') === APPROVAL_FROM_MERGE_RESULT) {
    // The store refuses bytes that do not hash to their name, so this is the version it says.
    bytes = Buffer.from(blobs.get(digest));
  } else {
    const working = readWorkingCopy(repo);
    if (working.digest !== digest) {
      throw conflictError(
        `${CONFIG_FILE} changed after this approval was shown.`,
        'Approve the file again, so what binds is what you saw.',
      );
    }
    bytes = working.bytes;
  }
  // Bytes first, under their sha256, and only then the row that names them.
  blobs.put(bytes);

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
