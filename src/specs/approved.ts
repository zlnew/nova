/**
 * Approved spec versions: reading a folder of spec files, approving one, and serving the bytes
 * that were approved.
 *
 * A spec file binds only once the owner has approved a version of it, and what binds is the
 * bytes filed in the content-addressed store under that decision. The row keeps the sha256,
 * which is also the name the bytes are filed under, so a version can be served later — after
 * the working copy changed, after a branch was rewritten — and the bytes themselves prove they
 * are the ones that were approved.
 *
 * The approval is an owner decision. This module builds the facts the owner is shown and
 * applies the decision; the decision machinery runs both in its transaction, and the file is
 * read once more at commit and must still hash to the digest that was shown. Everything else
 * here reads rows written from an approved version's bytes, never the working copy, so a draft
 * cannot leak into what a later run or context package sees.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { unifiedDiff } from '../config/diff.ts';
import type { Config } from '../config/model.ts';
import { conflictError, internalError, notFoundError, refusedError, usageError } from '../core/errors.ts';
import { isAbsentFile, readRepoFile } from '../core/files.ts';
import { appendEvent } from '../core/events.ts';
import type { CommittedDecision, DecisionEnv, DecisionValues } from '../decisions/kinds.ts';
import { ulid } from '../store/id.ts';
import { MAX_SPEC_BYTES, type ParsedSpec, type SpecProblem, type SpecRequirement } from './model.ts';
import { formatProblems, parseSpec } from './parse.ts';
import { anyPathMatches, assertSpecPath, findSpecFiles } from './paths.ts';

/** A digest, as a blob store names its files. */
const DIGEST = /^[0-9a-f]{64}$/;

/** Shortest digest a caller may name a version by. */
const SHORTEST_DIGEST = 8;

/** One `spec_versions` row. */
export interface SpecVersion {
  readonly id: string;
  readonly repo_id: string;
  readonly path: string;
  readonly digest: string;
  /** The sha256 the approved bytes are filed under in the blob store. */
  readonly blob: string;
  readonly status: 'approved' | 'superseded';
  readonly decision_id: string;
  readonly created_at: string;
}

/** The repo columns a spec read needs. */
interface SpecRepo {
  readonly id: string;
  readonly project_id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
}

/** One spec file in the working copy, as it was read. */
interface WorkingCopy {
  readonly bytes: Buffer;
  readonly text: string;
  /** sha256 of the bytes themselves. */
  readonly digest: string;
}

/** One spec file as `nova spec list` answers it. */
export interface SpecFileListing {
  readonly path: string;
  /** sha256 of the working copy; null when the file is not there. */
  readonly digest: string | null;
  readonly approved_digest: string | null;
  readonly changed: boolean;
  readonly requirements: readonly SpecRequirement[];
  /** What is wrong with the file, each line named; empty when it reads cleanly. */
  readonly problems: readonly string[];
}

export interface SpecListing {
  readonly repo: string;
  readonly files: readonly SpecFileListing[];
}

/** One spec file's working copy against its approved version. */
export interface SpecDifference {
  readonly path: string;
  readonly approved_digest: string | null;
  readonly working_digest: string | null;
  readonly changed: boolean;
  readonly diff: string;
  /** Why the working copy could not be read, when it could not; empty otherwise. */
  readonly problems: readonly string[];
}

export interface SpecDifferences {
  readonly repo: string;
  readonly files: readonly SpecDifference[];
}

/** One entry of the "needs your decision" list: a spec file that moved since its approval. */
export interface DraftChange {
  readonly kind: 'draft changes';
  /** The repo id a spec approval takes as its subject. */
  readonly repo_id: string;
  readonly repo: string;
  readonly path: string;
  readonly approved_digest: string | null;
  readonly working_digest: string | null;
}

/** An approved version as `nova spec show` answers it. */
export interface SpecShow {
  readonly repo: string;
  readonly path: string;
  readonly digest: string;
  readonly status: 'approved' | 'superseded';
  readonly approved_at: string;
  readonly bytes: string;
}

/** One requirement as a context package carries it, built from an approved version only. */
export interface PackageRequirement {
  readonly id: string;
  readonly title: string;
  readonly domain: string | null;
  readonly phase: number;
  readonly text: string;
  readonly spec_path: string;
  readonly spec_digest: string;
  /** Each AC with its Verify pointers as the line wrote them, separated the way the line does. */
  readonly acs: readonly { id: string; text: string; verify: string }[];
}

function nameOf(repo: SpecRepo): string {
  return `${repo.gh_owner}/${repo.gh_name}`;
}

function repoOf(row: Record<string, unknown>): SpecRepo {
  return {
    id: String(row['id']),
    project_id: String(row['project_id']),
    local_path: String(row['local_path']),
    gh_owner: String(row['gh_owner']),
    gh_name: String(row['gh_name']),
  };
}

function loadRepo(db: DatabaseSync, repoId: string): SpecRepo {
  const row = db.prepare('SELECT * FROM repos WHERE id = ?').get(repoId);
  if (row === undefined) {
    throw notFoundError(`No repo has id ${repoId}.`, 'Run "nova repo list" to see the registered repos.');
  }
  return repoOf(row as Record<string, unknown>);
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

/** The settings a spec is read against, or a refusal when the repo has none approved. */
function configForApproval(db: DatabaseSync, env: DecisionEnv, repo: SpecRepo): Config {
  const approved = approvedConfig(db, env, repo.id);
  if (approved === undefined) {
    throw refusedError(
      `No nova.yaml version is approved for ${nameOf(repo)}.`,
      'Approve one in your terminal with "nova config approve": it says which files are specs and which checks exist.',
    );
  }
  return approved.config;
}

/** The settings a read is answered from; a repo with none approved has nothing to list. */
function configForReading(db: DatabaseSync, env: DecisionEnv, repo: SpecRepo): Config {
  const approved = approvedConfig(db, env, repo.id);
  if (approved === undefined) {
    throw notFoundError(
      `No nova.yaml version is approved for ${nameOf(repo)}.`,
      'Approve one in your terminal with "nova config approve", then approve a spec file.',
    );
  }
  return approved.config;
}

/**
 * The working copy of one spec file, or null when the file is not there.
 *
 * Anything else the reader refuses — a link, a FIFO, an oversized file, text that is not UTF-8 —
 * is refused here too, so a file that cannot be read cannot be approved either.
 */
function readWorkingCopy(repo: SpecRepo, path: string): WorkingCopy | null {
  try {
    const file = readRepoFile(repo.local_path, path, { maxBytes: MAX_SPEC_BYTES });
    return { bytes: file.bytes, text: file.text, digest: file.digest };
  } catch (error) {
    if (isAbsentFile(error)) return null;
    throw error;
  }
}

function versionOf(row: Record<string, unknown>): SpecVersion {
  return {
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    path: String(row['path']),
    digest: String(row['digest']),
    blob: String(row['blob']),
    status: String(row['status']) === 'approved' ? 'approved' : 'superseded',
    decision_id: String(row['decision_id']),
    created_at: String(row['created_at']),
  };
}

/** The version of one path that binds now, or undefined while it has none approved. */
export function approvedVersionOf(db: DatabaseSync, repoId: string, path: string): SpecVersion | undefined {
  const row = db
    .prepare("SELECT * FROM spec_versions WHERE repo_id = ? AND path = ? AND status = 'approved'")
    .get(repoId, path);
  return row === undefined ? undefined : versionOf(row as Record<string, unknown>);
}

/** Every version of one path, newest first, or of the whole repo when no path is given. */
export function versionsOf(db: DatabaseSync, repoId: string, path?: string): SpecVersion[] {
  const rows =
    path === undefined
      ? db.prepare('SELECT * FROM spec_versions WHERE repo_id = ? ORDER BY created_at, rowid').all(repoId)
      : db.prepare('SELECT * FROM spec_versions WHERE repo_id = ? AND path = ? ORDER BY created_at, rowid').all(repoId, path);
  return (rows as Array<Record<string, unknown>>).map(versionOf);
}

/** Bytes filed under a digest, read from the store; a file that does not hash to its name is refused. */
function bytesUnder(env: DecisionEnv, digest: string): string {
  return Buffer.from(blobsOf(env).get(digest)).toString('utf8');
}

/** The approved bytes of one version. */
function approvedBytesOf(env: DecisionEnv, version: SpecVersion): string {
  return bytesUnder(env, version.blob);
}

/** A refusal that lists every problem in the file, each with its line. */
function specRefusal(path: string, problems: readonly SpecProblem[]): Error {
  return refusedError(
    `${path} cannot be approved:\n${formatProblems(problems)
      .map((line) => `  ${line}`)
      .join('\n')}`,
    'Fix the lines named above, then approve the file again.',
  );
}

/** Refuses a path the approved config does not list under `specs:`. */
function assertListed(config: Config, path: string): void {
  if (anyPathMatches(config.specs, path)) return;
  throw refusedError(
    `${path} is not one of the spec files this repo's approved nova.yaml lists.`,
    config.specs.length === 0
      ? 'Add the spec folder to "specs" in nova.yaml, approve the config, then approve the file.'
      : `Its specs globs are ${config.specs.join(', ')}. Add the file's folder there, approve the config, then approve the file.`,
  );
}

/** Every `check:<name>` pointer that names no check of the approved config. */
function checkProblems(parsed: ParsedSpec, config: Config): SpecProblem[] {
  const problems: SpecProblem[] = [];
  for (const requirement of parsed.requirements) {
    for (const ac of requirement.acs) {
      for (const pointer of ac.verify) {
        if (!pointer.startsWith('check:')) continue;
        const name = pointer.slice('check:'.length);
        // Only a declared check counts: a name the prototype chain happens to hold does not.
        if (Object.hasOwn(config.checks, name)) continue;
        problems.push({
          line: ac.line,
          message: `AC ${ac.id} names the check "${name}", which the approved nova.yaml does not declare`,
        });
      }
    }
  }
  return problems;
}

/**
 * The criteria of this file that no pointer proves, as the notice the owner is shown.
 *
 * Such a criterion is approved and shown as "no test", so it is never a refusal; saying it
 * out loud is what keeps a marker the reader did not recognise from costing the owner a
 * pointer nobody sees again.
 */
function noTestNotices(parsed: ParsedSpec): string[] {
  const notices: string[] = [];
  for (const requirement of parsed.requirements) {
    for (const ac of requirement.acs) {
      if (ac.verify.length === 0) notices.push(`${ac.id} (line ${String(ac.line)})`);
    }
  }
  return notices;
}

/** Where else in one project an id is already declared, and the line inside that file. */
interface Declaration {
  readonly path: string;
  readonly line: number | undefined;
}

/**
 * The requirement and AC ids the rest of the project has approved.
 *
 * Ids are unique per project, so the other repos of the project and the other files of this one
 * are read too. A version of this same path is left out: approving again supersedes it, so its
 * ids are not somebody else's.
 */
function declarationsElsewhere(
  db: DatabaseSync,
  env: DecisionEnv,
  repo: SpecRepo,
  path: string,
): Map<string, Declaration> {
  const rows = db
    .prepare(
      `SELECT s.path AS path, s.blob AS blob, r.req_id AS id
         FROM requirements r
         JOIN spec_versions s ON s.id = r.spec_version_id
         JOIN repos p ON p.id = s.repo_id
        WHERE p.project_id = ? AND s.status = 'approved' AND NOT (s.repo_id = ? AND s.path = ?)
       UNION ALL
       SELECT s.path AS path, s.blob AS blob, a.ac_id AS id
         FROM acs a
         JOIN spec_versions s ON s.id = a.spec_version_id
         JOIN repos p ON p.id = s.repo_id
        WHERE p.project_id = ? AND s.status = 'approved' AND NOT (s.repo_id = ? AND s.path = ?)`,
    )
    .all(repo.project_id, repo.id, path, repo.project_id, repo.id, path) as Array<Record<string, unknown>>;

  const parsedByBlob = new Map<string, ParsedSpec>();
  const declared = new Map<string, Declaration>();
  for (const row of rows) {
    const id = String(row['id']);
    if (declared.has(id)) continue;
    const otherPath = String(row['path']);
    // The other file's approved bytes are what was accepted, so the line comes from them.
    const blob = String(row['blob']);
    let parsed = parsedByBlob.get(blob);
    if (parsed === undefined) {
      parsed = parseSpec(bytesUnder(env, blob));
      parsedByBlob.set(blob, parsed);
    }
    declared.set(id, { path: otherPath, line: lineOfId(parsed, id) });
  }
  return declared;
}

/** The line an id is declared on inside one already-read file. */
function lineOfId(parsed: ParsedSpec, id: string): number | undefined {
  for (const requirement of parsed.requirements) {
    if (requirement.id === id) return requirement.line;
    for (const ac of requirement.acs) if (ac.id === id) return ac.line;
  }
  return undefined;
}

/** Every id of the candidate file that the rest of the project already declares. */
function projectProblems(
  db: DatabaseSync,
  env: DecisionEnv,
  repo: SpecRepo,
  path: string,
  parsed: ParsedSpec,
): SpecProblem[] {
  const declared = declarationsElsewhere(db, env, repo, path);
  const problems: SpecProblem[] = [];
  const name = (id: string, kind: string, line: number): void => {
    const other = declared.get(id);
    if (other === undefined) return;
    problems.push({
      line,
      message: `${kind} id ${id} is already declared in ${other.path}${other.line === undefined ? '' : ` line ${other.line}`}`,
    });
  };
  for (const requirement of parsed.requirements) {
    name(requirement.id, 'requirement', requirement.line);
    for (const ac of requirement.acs) name(ac.id, 'AC', ac.line);
  }
  return problems;
}

/** The working copy against the approved version, labelled so the owner can read it. */
function diffAgainst(
  env: DecisionEnv,
  path: string,
  previous: SpecVersion | undefined,
  working: WorkingCopy,
): string {
  const from = previous === undefined ? `${path} (no approved version)` : `${path} (approved ${previous.digest.slice(0, 8)})`;
  const to = `${path} (working copy ${working.digest.slice(0, 8)})`;
  return unifiedDiff(previous === undefined ? '' : approvedBytesOf(env, previous), working.text, { from, to });
}

/**
 * Everything the owner is shown before approving a spec file, and the place the file is checked.
 *
 * The file is read and parsed, its ACs are matched against the checks the approved `nova.yaml`
 * declares, and its ids are matched against the rest of the project. Each problem is reported
 * with its line, so a refused approval says exactly what to fix. A criterion that writes no
 * pointer is not one of them: it is approved, and the facts name it under `no_test` so the
 * owner sees which criteria nothing proves before typing the digest.
 */
export function approvalFacts(
  db: DatabaseSync,
  repoId: string,
  input: DecisionValues,
  env: DecisionEnv,
): DecisionValues {
  const repo = loadRepo(db, repoId);
  const config = configForApproval(db, env, repo);
  const path = assertSpecPath(input['path']);
  assertListed(config, path);

  const working = readWorkingCopy(repo, path);
  if (working === null) {
    throw refusedError(`There is no ${path} in ${repo.local_path}.`, 'Write the spec file, then approve it.');
  }

  const parsed = parseSpec(working.text);
  const problems = [...parsed.problems, ...checkProblems(parsed, config), ...projectProblems(db, env, repo, path, parsed)];
  if (problems.length > 0) throw specRefusal(path, problems);

  const previous = approvedVersionOf(db, repo.id, path);
  const notices = noTestNotices(parsed);
  return {
    repo: nameOf(repo),
    path,
    new_digest: working.digest,
    previous_digest: previous?.digest ?? null,
    diff: diffAgainst(env, path, previous, working),
    // Nothing to say when every criterion writes a pointer, so the shape of an approval that
    // has no such notice is the one it always had.
    ...(notices.length === 0 ? {} : { no_test: notices }),
  };
}

function textOf(facts: DecisionValues, key: string): string {
  const value = facts[key];
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Records the approved version: the bytes, the digest, and the requirements and ACs they
 * declare, as one version; the version it replaces is superseded.
 *
 * The file is read once more: it must still hash to the digest the owner was shown, or the
 * approval is refused and the version that binds stays the one it was.
 */
export function applySpecApproval(db: DatabaseSync, decision: CommittedDecision, env: DecisionEnv): void {
  const repo = loadRepo(db, decision.subject);
  const blobs = blobsOf(env);
  const path = textOf(decision.facts, 'path');
  const digest = textOf(decision.facts, 'new_digest');
  if (!DIGEST.test(digest)) {
    throw internalError('the approved spec facts carry no digest');
  }

  const working = readWorkingCopy(repo, path);
  if (working === null || working.digest !== digest) {
    throw conflictError(
      `${path} changed after this approval was shown.`,
      'Approve the file again, so what binds is what you saw.',
    );
  }

  const parsed = parseSpec(working.text);
  if (parsed.problems.length > 0) throw specRefusal(path, parsed.problems);

  // Bytes first, under their sha256, and only then the rows that name them.
  blobs.put(working.bytes);

  const at = decision.at.toISOString();
  const versionId = ulid(decision.at.getTime());
  db.prepare("UPDATE spec_versions SET status = 'superseded' WHERE repo_id = ? AND path = ? AND status = 'approved'").run(
    repo.id,
    path,
  );
  db.prepare(
    `INSERT INTO spec_versions (id, repo_id, path, digest, blob, status, decision_id, created_at)
     VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)`,
  ).run(versionId, repo.id, path, digest, digest, decision.id, at);

  const insertRequirement = db.prepare(
    'INSERT INTO requirements (spec_version_id, req_id, title, domain, phase, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertCriterion = db.prepare(
    'INSERT INTO acs (spec_version_id, ac_id, req_id, text, verify_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  let acs = 0;
  for (const requirement of parsed.requirements) {
    insertRequirement.run(versionId, requirement.id, requirement.title, requirement.domain, requirement.phase, requirement.text, at);
    for (const ac of requirement.acs) {
      insertCriterion.run(versionId, ac.id, ac.requirement, ac.text, JSON.stringify(ac.verify), at);
      acs += 1;
    }
  }

  appendEvent(db, {
    actor: 'owner',
    route: decision.route,
    type: 'spec.approved',
    subject: path,
    data: {
      repo: repo.id,
      path,
      digest,
      previous_digest: decision.facts['previous_digest'] ?? null,
      requirements: parsed.requirements.length,
      acs,
    },
    at,
    now: decision.at,
  });
}

/** One file as the listing answers it, from the working copy and the approved version. */
function fileListing(db: DatabaseSync, repo: SpecRepo, path: string): SpecFileListing {
  const problems: string[] = [];
  let working: WorkingCopy | null = null;
  try {
    working = readWorkingCopy(repo, path);
  } catch (error) {
    // A file that cannot be read is shown with the reason, beside the ones that can be.
    problems.push((error as Error).message);
  }
  const parsed: ParsedSpec = working === null ? { requirements: [], problems: [] } : parseSpec(working.text);
  const approved = approvedVersionOf(db, repo.id, path);
  return {
    path,
    digest: working?.digest ?? null,
    approved_digest: approved?.digest ?? null,
    changed: (working?.digest ?? null) !== (approved?.digest ?? null),
    requirements: parsed.requirements,
    problems: [...problems, ...formatProblems(parsed.problems)],
  };
}

/**
 * The spec files the approved config lists, as the working copy has them, or one named file.
 *
 * Reading the folder is how the owner sees what is in the files; what binds is still the
 * approved version, which `spec show` serves and an approval records.
 */
export function specList(db: DatabaseSync, env: DecisionEnv, repoId: string, only?: string): SpecListing {
  const repo = loadRepo(db, repoId);
  const config = configForReading(db, env, repo);

  let paths: string[];
  if (only === undefined) {
    paths = findSpecFiles(repo.local_path, config.specs);
  } else {
    const path = assertSpecPath(only);
    assertListed(config, path);
    if (readWorkingCopy(repo, path) === null) {
      throw notFoundError(`There is no ${path} in ${repo.local_path}.`, 'Run "nova spec list" to see the spec files it lists.');
    }
    paths = [path];
  }

  return { repo: nameOf(repo), files: paths.map((path) => fileListing(db, repo, path)) };
}

/** Every file a read covers: the globs' files, plus the paths that already have versions. */
function pathsToRead(db: DatabaseSync, repo: SpecRepo, config: Config): string[] {
  const paths = new Set(findSpecFiles(repo.local_path, config.specs));
  for (const version of versionsOf(db, repo.id)) paths.add(version.path);
  return [...paths].sort();
}

/**
 * The working copy of each spec file against its approved version.
 *
 * A file that is not there any more, and one that was never approved, are differences too: both
 * are things the owner has to decide about. An unchanged file produces an empty diff.
 */
export function specDiff(db: DatabaseSync, env: DecisionEnv, repoId: string, only?: string): SpecDifferences {
  const repo = loadRepo(db, repoId);
  const config = configForReading(db, env, repo);

  let paths: string[];
  if (only === undefined) {
    paths = pathsToRead(db, repo, config);
  } else {
    const path = assertSpecPath(only);
    assertListed(config, path);
    if (readWorkingCopy(repo, path) === null && approvedVersionOf(db, repo.id, path) === undefined) {
      throw notFoundError(`There is no ${path} in ${repo.local_path}.`, 'Run "nova spec list" to see the spec files it lists.');
    }
    paths = [path];
  }

  const files = paths.map((path): SpecDifference => {
    const approved = approvedVersionOf(db, repo.id, path);
    try {
      const working = readWorkingCopy(repo, path);
      return {
        path,
        approved_digest: approved?.digest ?? null,
        working_digest: working?.digest ?? null,
        changed: (working?.digest ?? null) !== (approved?.digest ?? null),
        diff: working === null ? '' : diffAgainst(env, path, approved, working),
        problems: [],
      };
    } catch (error) {
      return {
        path,
        approved_digest: approved?.digest ?? null,
        working_digest: null,
        changed: true,
        diff: '',
        problems: [(error as Error).message],
      };
    }
  });
  return { repo: nameOf(repo), files };
}

/**
 * The spec files that moved since they were approved, as entries of the "needs your decision"
 * list. A file that was never approved counts too: it is not approved, so it does not bind.
 */
export function specDraftChanges(db: DatabaseSync, env: DecisionEnv, repoId: string): readonly DraftChange[] {
  const repo = loadRepo(db, repoId);
  const config = configForReading(db, env, repo);
  const drafts: DraftChange[] = [];
  for (const path of pathsToRead(db, repo, config)) {
    const approved = approvedVersionOf(db, repo.id, path);
    const approvedDigest = approved?.digest ?? null;
    let workingDigest: string | null = null;
    try {
      workingDigest = readWorkingCopy(repo, path)?.digest ?? null;
    } catch {
      // A file nothing can read is not approved either: it is something to decide about.
      workingDigest = null;
    }
    if (workingDigest === approvedDigest) continue;
    drafts.push({
      kind: 'draft changes',
      repo_id: repo.id,
      repo: nameOf(repo),
      path,
      approved_digest: approvedDigest,
      working_digest: workingDigest,
    });
  }
  return drafts;
}

/**
 * The version a `--digest` argument names, which may be any prefix from eight characters.
 *
 * The same bytes approved twice are the same version of the file, so a digest that several rows
 * carry picks the one that binds; only a prefix that reaches different digests is ambiguous.
 */
function versionByDigest(versions: readonly SpecVersion[], wanted: string): SpecVersion | undefined {
  const needle = wanted.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(needle) || needle.length < SHORTEST_DIGEST) {
    throw usageError(
      `"${wanted}" is not a digest.`,
      `A digest is at least ${SHORTEST_DIGEST} lowercase hex characters, as an approval recorded it.`,
    );
  }
  const exact = versions.filter((version) => version.digest === needle);
  if (exact.length > 0) return exact.find((version) => version.status === 'approved') ?? exact[exact.length - 1];

  const matches = versions.filter((version) => version.digest.startsWith(needle));
  const digests = new Set(matches.map((version) => version.digest));
  if (digests.size > 1) {
    throw refusedError(`"${wanted}" names more than one version of this file.`, 'Give more characters of the digest.');
  }
  return matches.find((version) => version.status === 'approved') ?? matches[0];
}

/**
 * One approved version's bytes, by path and digest.
 *
 * This is the answer that stays true after the working copy changed or the branch was rewritten:
 * the bytes come from the store, named by their own sha256, not from the file.
 */
export function showSpec(db: DatabaseSync, env: DecisionEnv, repoId: string, path: string, digest?: string): SpecShow {
  const repo = loadRepo(db, repoId);
  const clean = assertSpecPath(path);
  const versions = versionsOf(db, repo.id, clean);
  const version = digest === undefined ? versions.find((candidate) => candidate.status === 'approved') : versionByDigest(versions, digest);
  if (version === undefined) {
    throw notFoundError(
      digest === undefined ? `No version of ${clean} is approved.` : `No version of ${clean} has the digest ${digest}.`,
      'Run "nova spec list" to see the files and the versions it has, then approve the one you mean.',
    );
  }
  return {
    repo: nameOf(repo),
    path: clean,
    digest: version.digest,
    status: version.status,
    approved_at: version.created_at,
    bytes: approvedBytesOf(env, version),
  };
}

/**
 * The requirement ids the project has approved, from the spec versions that bind now.
 *
 * Ids are unique per project, so a task anywhere in it may cite any of these; nothing else
 * counts as a requirement a task can name.
 */
export function approvedRequirementIds(db: DatabaseSync, projectId: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT r.req_id AS req_id
         FROM requirements r
         JOIN spec_versions s ON s.id = r.spec_version_id
         JOIN repos p ON p.id = s.repo_id
        WHERE p.project_id = ? AND s.status = 'approved'
        ORDER BY r.req_id`,
    )
    .all(projectId) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row['req_id']));
}

/**
 * The requirements and ACs a context package carries, taken only from approved versions.
 *
 * The rows were written from the bytes that were approved, and the digest beside them names
 * whose file they came from, so a later edit to the working copy cannot reach a package or a
 * verification run. `only` narrows the answer to the ids a caller names, which is what a task
 * cites; the rows are filtered with a set, so the work stays linear in what is approved.
 */
export function approvedRequirements(db: DatabaseSync, repoId: string, only?: readonly string[]): PackageRequirement[] {
  const wanted = only === undefined ? undefined : new Set(only);
  const rows = db
    .prepare(
      `SELECT s.path AS path, s.digest AS digest, r.spec_version_id AS version_id,
              r.req_id AS req_id, r.title AS title, r.domain AS domain, r.phase AS phase, r.text AS text
         FROM requirements r
         JOIN spec_versions s ON s.id = r.spec_version_id
        WHERE s.repo_id = ? AND s.status = 'approved'
        ORDER BY s.path, r.rowid`,
    )
    .all(repoId) as Array<Record<string, unknown>>;

  const criteria = db
    .prepare(
      `SELECT a.spec_version_id AS version_id, a.ac_id AS ac_id, a.req_id AS req_id, a.text AS text, a.verify_json AS verify_json
         FROM acs a
         JOIN spec_versions s ON s.id = a.spec_version_id
        WHERE s.repo_id = ? AND s.status = 'approved'
        ORDER BY a.rowid`,
    )
    .all(repoId) as Array<Record<string, unknown>>;

  const acsOf = new Map<string, Array<{ id: string; text: string; verify: string }>>();
  for (const row of criteria) {
    if (wanted !== undefined && !wanted.has(String(row['req_id']))) continue;
    const key = `${String(row['version_id'])}:${String(row['req_id'])}`;
    const list = acsOf.get(key) ?? [];
    list.push({
      id: String(row['ac_id']),
      text: String(row['text']),
      verify: pointersOfJson(String(row['verify_json'])).join('; '),
    });
    acsOf.set(key, list);
  }

  const cited = wanted === undefined ? rows : rows.filter((row) => wanted.has(String(row['req_id'])));
  return cited.map((row) => {
    const path = String(row['path']);
    const versionId = String(row['version_id']);
    const requirementId = String(row['req_id']);
    return {
      id: requirementId,
      title: String(row['title']),
      domain: row['domain'] === null || row['domain'] === undefined ? null : String(row['domain']),
      phase: Number(row['phase']),
      text: String(row['text']),
      spec_path: path,
      spec_digest: String(row['digest']),
      acs: acsOf.get(`${versionId}:${requirementId}`) ?? [],
    };
  });
}

/** The Verify pointers stored with one AC. */
function pointersOfJson(text: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter((pointer): pointer is string => typeof pointer === 'string');
  } catch {
    // A row that cannot be read declares no pointer; the approval that wrote it did check.
  }
  return [];
}
