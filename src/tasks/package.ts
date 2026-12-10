/**
 * The context package: everything one claim hands an agent, and the hash that proves it.
 *
 * A package is built from approved bytes only. The requirements are the rows an approval wrote
 * from the file it approved; the config digest names the version of `nova.yaml` that binds; the
 * profile is the one the task's branches match. Nothing here reads the working copy, so an edit
 * the owner has not approved cannot reach an agent.
 *
 * The core is the part the hash covers, and it is frozen at claim: it is stored as canonical JSON
 * in the content-addressed blob store, beside the hash of those exact bytes, so the hash can be
 * recomputed later from the stored inputs and a second harness gets the same one (FR-204.2).
 * Notes and the lease are not part of the core, so what an agent reads between the claim and the
 * submission never moves the hash.
 *
 * A check is described by its name, what it proves and how its report is read. Its command, its
 * setup, its timeout and the files it watches are the owner's business: an agent that saw them
 * could be nudged into running something, or into editing a test, that the package never asks
 * for (FR-301.1).
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import { canonicalBytes, canonicalHash } from '../core/canonical.ts';
import { internalError, refusedError } from '../core/errors.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { lastFailureOf } from '../runner/evidence.ts';
import { approvedRequirements, type PackageRequirement } from '../specs/approved.ts';
import type { BlobStore } from '../store/blobs.ts';
import { ulid } from '../store/id.ts';
import type { TaskRow } from './store.ts';

/** The one package format this build writes. */
export const PACKAGE_FORMAT = 'nova.package/1';

/** What every package tells an agent about its own limits. */
export const RULES_FOR_AGENTS = 'Do not push or merge. Allowed paths are checked after submission.';

/** The task as a package states it. */
export interface PackageTask {
  readonly key: string;
  readonly objective: string;
  readonly maintenance_reason: string | null;
  readonly source: string;
  readonly target: string;
  readonly allowed_paths: readonly string[];
}

/** One check as a package names it: what it is and what it proves, never how it runs. */
export interface PackageCheck {
  readonly name: string;
  readonly proves: string;
  readonly report: string;
}

/** The profile the task's branches match. */
export interface PackageProfile {
  readonly name: string;
  readonly owner_review: boolean;
  readonly checks: readonly PackageCheck[];
}

/** One gate of a failed run, as the report names it. */
export interface PackageGate {
  readonly gate: string;
  readonly result: string;
  readonly summary: string;
}

/** The latest failed verification of the task, once a run has recorded one. */
export interface PackageFailure {
  readonly run_id: string;
  readonly gates: readonly PackageGate[];
}

/** The part of a package its hash covers. */
export interface PackageCore {
  readonly task: PackageTask;
  readonly requirements: readonly PackageRequirement[];
  readonly config_digest: string;
  readonly profile: PackageProfile;
  readonly rules_for_agents: string;
  readonly last_failure: PackageFailure | null;
}

/** One note, as the package offers it to the next holder. */
export interface PackageNote {
  readonly at: string;
  readonly author: string;
  readonly text: string;
}

/** The lease the package was built under. */
export interface PackageLease {
  readonly lease_id: string;
  readonly expires_at: string;
}

/** One package as a client reads it: the frozen core, its hash, and what is live beside it. */
export interface ContextPackage {
  readonly format: string;
  readonly core: PackageCore;
  readonly core_hash: string;
  readonly notes: readonly PackageNote[];
  readonly lease: PackageLease;
}

/** A stored package: the row, and the core its blob holds. */
export interface StoredPackage {
  readonly id: string;
  readonly core: PackageCore;
  readonly core_hash: string;
}

/** The blob store a package is written to, or a refusal naming what is missing. */
function blobsOf(env: DecisionEnv): BlobStore {
  if (env.blobs === undefined) {
    throw internalError(
      'a context package needs the state directory, and was built without one',
      'The service passes its blob store everywhere a package is built; a caller outside it must pass one too.',
    );
  }
  return env.blobs;
}

/**
 * The core of one task's package, from the versions that bind now.
 *
 * A repo with no approved `nova.yaml` cannot answer which profile applies, so it has no package
 * to give; the refusal says which approval is missing.
 */
export function buildCore(db: DatabaseSync, env: DecisionEnv, task: TaskRow): PackageCore {
  const approved = approvedConfig(db, env, task.repo_id);
  if (approved === undefined) {
    throw refusedError(
      `No nova.yaml version is approved for the repo of task ${task.key}.`,
      'Approve one in your terminal with "nova config approve": a package names the profile and checks it binds.',
    );
  }

  const rule = matchRule(approved.config, task.source, task.target);
  const profile = approved.config.profiles[rule.profile];
  if (profile === undefined) {
    throw refusedError(
      `The rule that matches ${task.source} -> ${task.target} names the profile "${rule.profile}", which the approved nova.yaml does not declare.`,
      'Approve a nova.yaml version that declares every profile its rules name.',
    );
  }

  // Every cited requirement must be here in full. One that a later approval dropped is not
  // something to leave out quietly: the task exists to serve it, so the claim is refused and
  // the package is not built at all.
  const requirements = approvedRequirements(db, task.repo_id, task.req_ids);
  const carried = new Set(requirements.map((requirement) => requirement.id));
  const missing = task.req_ids.filter((id) => !carried.has(id));
  if (missing.length > 0) {
    throw refusedError(
      `Task ${task.key} cites ${missing.join(', ')}, and no approved spec version declares ${missing.length === 1 ? 'it' : 'them'} any more.`,
      'Approve a spec version that declares them again, or cancel the task and create a new one that cites what binds.',
    );
  }

  const checks: PackageCheck[] = [];
  for (const name of profile.checks) {
    const check = approved.config.checks[name];
    // An approved config never names a check it does not declare; a row that does is not a
    // reason to hand an agent a package with a hole in it.
    if (check === undefined) continue;
    checks.push({ name: check.name, proves: check.proves, report: check.report });
  }

  return {
    task: {
      key: task.key,
      objective: task.objective,
      maintenance_reason: task.maintenance_reason,
      source: task.source,
      target: task.target,
      allowed_paths: [...task.allowed_paths],
    },
    requirements,
    config_digest: approved.version.digest,
    profile: { name: rule.profile, owner_review: profile.owner_review, checks },
    rules_for_agents: RULES_FOR_AGENTS,
    // What the last failed verification found, so the next holder starts from it rather than
    // from the notes alone. It is read from the stored evidence, which never changes.
    last_failure: lastFailureOf(db, task.id),
  };
}

/**
 * Builds one task's core and files it: the canonical inputs as a blob, and the row that names
 * the blob and the hash of those bytes.
 */
export function storePackage(db: DatabaseSync, env: DecisionEnv, task: TaskRow, now: Date): StoredPackage {
  const core = buildCore(db, env, task);
  const coreHash = canonicalHash(core);
  // Bytes first, under their own sha256, and only then the row that names them.
  const blob = blobsOf(env).put(canonicalBytes(core));
  const id = ulid(now.getTime());
  db.prepare('INSERT INTO packages (id, task_id, core_hash, blob, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id,
    task.id,
    coreHash,
    blob,
    now.toISOString(),
  );
  return { id, core, core_hash: coreHash };
}

/**
 * The newest package of one task, read back from its stored inputs, or undefined while it has
 * none. The core must hash to the hash the row carries: a store that disagrees with its own
 * record is damaged, and is reported rather than trusted.
 */
export function latestPackage(db: DatabaseSync, env: DecisionEnv, taskId: string): StoredPackage | undefined {
  const row = db
    .prepare('SELECT id, core_hash, blob FROM packages WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(taskId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;

  const coreHash = String(row['core_hash']);
  const bytes = blobsOf(env).get(String(row['blob']));
  let core: unknown;
  try {
    core = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw internalError(
      `The stored package ${String(row['id'])} is not JSON.`,
      'The store is damaged; restore the state directory from a backup.',
    );
  }
  if (canonicalHash(core) !== coreHash) {
    throw internalError(
      `The stored package ${String(row['id'])} does not hash to its core hash.`,
      'The store is damaged; restore the state directory from a backup.',
    );
  }
  return { id: String(row['id']), core: core as PackageCore, core_hash: coreHash };
}

/** Every note on one task, oldest first, as the package offers them. */
function notesOf(db: DatabaseSync, taskId: string): PackageNote[] {
  const rows = db
    .prepare('SELECT author, text, created_at FROM notes WHERE task_id = ? ORDER BY created_at, rowid')
    .all(taskId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    at: String(row['created_at']),
    author: String(row['author']),
    text: String(row['text']),
  }));
}

/**
 * The package a client is handed: the core stored at the claim, its hash, the notes as they
 * stand now, and the lease the caller holds.
 *
 * The core is frozen, so a second read gives the same hash; a task with no package yet — one
 * claimed by a build that did not store one, or read after a crash — is given one here, built
 * from the versions that bind and stored like any other.
 */
export function contextPackage(
  db: DatabaseSync,
  env: DecisionEnv,
  task: TaskRow,
  lease: PackageLease,
  now: Date,
): ContextPackage {
  const stored = latestPackage(db, env, task.id) ?? storePackage(db, env, task, now);
  return {
    format: PACKAGE_FORMAT,
    core: stored.core,
    core_hash: stored.core_hash,
    notes: notesOf(db, task.id),
    lease,
  };
}
