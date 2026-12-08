/**
 * `nova audit`: what the state directory claims, checked against what is outside it.
 *
 * The chain proves the database is internally consistent (FR-411.2). It cannot see a tail that
 * was cut off after the fact, and it cannot tell the copy that a restore put back from the one
 * that was there before. Three things outside the chain are what audit compares it with:
 *
 * - the statuses GitHub holds. Every status Nova posts ends with `#<seq>:<12 hex>` of the event
 *   it stood at, so a status on GitHub is a record of the chain at the moment it was posted, kept
 *   somewhere the database cannot reach (NFR-04.3). An anchor that names an event the local chain
 *   does not hold, or holds with another hash, is a mismatch: the database was edited, or events
 *   were dropped from its end.
 * - the restore point the owner recorded. A mismatch is not a mismatch when the anchor is beyond
 *   that point and GitHub dated the status before the decision that recorded it: the anchor was
 *   posted after the backup, and the backup is not supposed to hold it (FR-411.3).
 * - the blob store. A blob is named by the sha256 of its bytes, so a name that does not hash to
 *   its content is damage, and a blob no row names is what a crash between the rename and the row
 *   leaves behind.
 *
 * Only an anchor the store recorded as posted, and that GitHub still holds, counts as a
 * confirmation: a line posted by hand is never evidence that the chain is complete. Nothing here
 * writes. A GitHub read that cannot be made is reported as not checked and makes the run unclean,
 * because a read that did not happen says nothing about the anchor it would have compared.
 */
import { readFileSync, readdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { sha256Hex } from '../core/canonical.ts';
import { verifyChain, type ChainHead } from '../core/events.ts';
import { type AuditChainProblem, type AuditFinding, type AuditFindingKind, type AuditReport } from './report.ts';
import { anchorOf } from '../publish/description.ts';
import { VERIFY_CONTEXT } from '../poller/names.ts';
import { restorePointOf, type RestorePoint } from './restore.ts';

/** One commit whose statuses audit reads: the head the anchors of one repository sit on. */
export interface AuditHead {
  readonly repoId: string;
  readonly sha: string;
}

/** One status as GitHub holds it, narrowed to what an anchor needs. */
export interface AuditStatus {
  readonly id: string;
  readonly state: string;
  readonly context: string;
  readonly description: string;
  /** The login GitHub names as the one who posted it, empty when it names none. */
  readonly creator: string;
  /** When GitHub dated it, which is what a restore point is compared with. */
  readonly createdAt: string;
}

/** The statuses GitHub holds on one head, or why the read could not be made. */
export type AuditRead = { readonly ok: true; readonly statuses: readonly AuditStatus[] } | { readonly ok: false; readonly cause: string };

/** Reads the statuses of one head. Injected so the audit itself never reaches the network. */
export type AuditReader = (head: AuditHead) => Promise<AuditRead>;

export interface AuditDeps {
  readonly db: DatabaseSync;
  readonly read: AuditReader;
  /** The blob store's directory; without one the store is not checked. */
  readonly blobsRoot?: string | undefined;
}

/** The report, its findings and which of them fail the run live apart: the CLI reads them. */
export { FINDING_ORDER } from './report.ts';
export type {
  AuditChainHead,
  AuditChainProblem,
  AuditFinding,
  AuditFindingKind,
  AuditReport,
  AuditRestorePoint,
} from './report.ts';

/** One `statuses` row audit compares with GitHub: the line the store says Nova posted. */
interface RecordedStatus {
  readonly repoId: string;
  readonly sha: string;
  readonly githubId: string;
  readonly state: string;
  readonly description: string;
  /** Where in the chain the line stood when it was posted, when the row recorded it. */
  readonly chainSeq: number | null;
  readonly chainHash: string | null;
}

/** One event of the local chain: the position and the hash an anchor names. */
function chainHashes(db: DatabaseSync): Map<number, string> {
  const hashes = new Map<number, string>();
  for (const row of db.prepare('SELECT seq, hash FROM events ORDER BY seq ASC').iterate()) {
    hashes.set(Number(row['seq']), String(row['hash']));
  }
  return hashes;
}

/** The statuses Nova recorded as posted: the only lines that can confirm an anchor. */
function recordedStatuses(db: DatabaseSync): RecordedStatus[] {
  const rows = db
    .prepare(
      `SELECT repo_id, sha, github_id, state, description, chain_seq, chain_hash FROM statuses
        WHERE outcome = 'posted' ORDER BY created_at, rowid`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    repoId: String(row['repo_id']),
    sha: String(row['sha']),
    githubId: row['github_id'] === null || row['github_id'] === undefined ? '' : String(row['github_id']),
    state: String(row['state']),
    description: String(row['description']),
    chainSeq: row['chain_seq'] === null || row['chain_seq'] === undefined ? null : Number(row['chain_seq']),
    chainHash: row['chain_hash'] === null || row['chain_hash'] === undefined ? null : String(row['chain_hash']),
  }));
}

/**
 * The chain heads the store recorded outside its own hashes: the point of each status it posted
 * (FR-411.2) and the restore point the owner recorded.
 *
 * These are the only heads the chain is checked against, and they are read from the store rather
 * than from GitHub: a line somebody else posted, or one this build did not record, says nothing
 * about what the chain held. A forgery whose later hashes are all recomputed agrees with itself
 * and disagrees with these, which is what makes it visible.
 */
function recordedHeads(recorded: readonly RecordedStatus[], restore: RestorePoint | null): ChainHead[] {
  const heads = new Map<string, ChainHead>();
  const add = (seq: number, hash: string): void => {
    if (!Number.isSafeInteger(seq) || seq < 1 || hash === '') return;
    heads.set(`${String(seq)}:${hash}`, { seq, hash });
  };
  for (const status of recorded) {
    if (status.chainSeq === null || status.chainHash === null) continue;
    add(status.chainSeq, status.chainHash);
  }
  if (restore !== null) add(restore.seq, restore.hash);
  return [...heads.values()];
}

/**
 * Every head whose anchors audit compares: the ones a status was recorded for, and the heads of
 * the pull requests the store manages.
 *
 * The second half is what makes a recorded restore work. A backup taken before a status was
 * posted does not hold the row that status left, so the head it was posted to is only known
 * through the pull request the backup does hold.
 */
function auditHeads(db: DatabaseSync, recorded: readonly RecordedStatus[]): AuditHead[] {
  const heads = new Map<string, AuditHead>();
  const add = (repoId: string, sha: string): void => {
    if (sha === '') return;
    heads.set(`${repoId}\n${sha}`, { repoId, sha });
  };
  for (const status of recorded) add(status.repoId, status.sha);
  const pulls = db
    .prepare('SELECT repo_id, head_sha FROM managed_prs WHERE head_sha IS NOT NULL ORDER BY created_at, rowid')
    .all() as Array<Record<string, unknown>>;
  for (const row of pulls) add(String(row['repo_id']), String(row['head_sha'] ?? ''));
  return [...heads.values()];
}

/** The digest a blob name is, for a file whose name is one. */
const DIGEST = /^[0-9a-f]{64}$/;

/** Every digest a row of the database names, so a blob on disk can be told from a stray one. */
function namedBlobs(db: DatabaseSync): Set<string> {
  const digests = new Set<string>();
  const queries = [
    'SELECT blob AS digest FROM config_versions',
    'SELECT blob AS digest FROM spec_versions',
    'SELECT blob AS digest FROM packages',
    'SELECT tests_blob AS digest FROM evidence WHERE tests_blob IS NOT NULL',
    'SELECT md_blob AS digest FROM reports',
    'SELECT html_blob AS digest FROM reports',
    'SELECT shown_blob AS digest FROM challenges',
  ];
  for (const query of queries) {
    for (const row of db.prepare(query).iterate()) {
      const digest = row['digest'];
      if (typeof digest === 'string' && digest !== '') digests.add(digest);
    }
  }
  return digests;
}

/** Every digest-named file under the blob store: `<root>/sha256/<two hex>/<digest>`. */
function blobFiles(root: string): Array<{ readonly name: string; readonly path: string }> {
  const files: Array<{ name: string; path: string }> = [];
  let buckets: string[];
  try {
    buckets = readdirSync(join(root, 'sha256'));
  } catch {
    // No blob store yet is no blob to check, not a store in doubt.
    return files;
  }
  for (const bucket of buckets) {
    let names: string[];
    try {
      names = readdirSync(join(root, 'sha256', bucket));
    } catch {
      continue;
    }
    for (const name of names) {
      // A temporary file is a write that never finished, not a blob: its name is not a digest.
      if (name.includes('.tmp-')) continue;
      files.push({ name, path: join(root, 'sha256', bucket, name) });
    }
  }
  return files;
}

/** What the blob store came to: files found, and what is wrong with each of them. */
function auditBlobs(root: string, named: ReadonlySet<string>): { files: number; orphaned: number; findings: AuditFinding[] } {
  const findings: AuditFinding[] = [];
  const files = blobFiles(root);
  let orphaned = 0;

  for (const file of files) {
    if (!DIGEST.test(file.name)) {
      findings.push({
        kind: 'damaged',
        subject: file.name,
        detail: 'a file in the blob store is not named by a sha256, so nothing can say what it holds',
      });
      continue;
    }
    let content: Buffer;
    try {
      content = readFileSync(file.path);
    } catch (error) {
      findings.push({ kind: 'damaged', subject: file.name, detail: `a blob could not be read: ${(error as Error).message}` });
      continue;
    }
    if (sha256Hex(content) !== file.name) {
      findings.push({
        kind: 'damaged',
        subject: file.name,
        detail: 'the bytes do not hash to the name they are filed under',
      });
      continue;
    }
    if (!named.has(file.name)) {
      orphaned += 1;
      findings.push({
        kind: 'orphaned',
        subject: file.name,
        detail: 'no row names this blob: a write that landed before the row it belongs to',
      });
    }
  }

  return { files: files.length, orphaned, findings };
}

function countOf(findings: readonly AuditFinding[]): Record<AuditFindingKind, number> {
  const counts: Record<AuditFindingKind, number> = {
    chain: 0,
    mismatch: 0,
    'lost-in-restore': 0,
    damaged: 0,
    orphaned: 0,
    unchecked: 0,
  };
  for (const finding of findings) counts[finding.kind] += 1;
  return counts;
}

/** The anchor one status line ends with, or null when it ends with none. */
function anchorText(seq: number, hash: string): string {
  return `#${String(seq)}:${hash.slice(0, 12)}`;
}

/** The chain problem, in the words a person reads in the report. */
function chainDetail(problem: AuditChainProblem): string {
  switch (problem.kind) {
    case 'gap':
      return `event ${String(problem.seq)} is missing: the chain jumps from ${String(Number(problem.expected) - 1)} to it`;
    case 'prev_hash':
      return 'the event does not chain from the one before it';
    case 'hash':
      return 'the event does not hash to what it is stored as';
    case 'data':
      return 'the event detail is not the canonical JSON an append writes';
    case 'anchor':
      return 'the event does not carry the hash recorded for it';
    case 'truncated':
      return `the chain ends at ${String(problem.actual)}, before the recorded point ${problem.expected}`;
    default:
      return `the chain disagrees at ${String(problem.seq)}`;
  }
}

/**
 * What one head's answer came to: the anchors it carries, and the lines the store says are there.
 *
 * Every `nova/verify` line is compared with the local chain, whoever posted it, because a line
 * that names an event this chain does not hold is a claim about a chain nobody has. Only a line
 * the store recorded as posted confirms anything: a hand-posted anchor that happens to match is
 * no evidence that the events after it were never cut off.
 */
function auditHead(
  options: {
    readonly head: AuditHead;
    readonly statuses: readonly AuditStatus[];
    readonly recorded: readonly RecordedStatus[];
    readonly hashes: ReadonlyMap<number, string>;
    readonly restore: RestorePoint | null;
  },
): { findings: AuditFinding[]; matched: number; confirmed: number } {
  const findings: AuditFinding[] = [];
  const own = options.recorded.filter((status) => status.repoId === options.head.repoId && status.sha === options.head.sha);
  const ownIds = new Set(own.map((status) => status.githubId).filter((id) => id !== ''));
  let matched = 0;
  let confirmed = 0;

  for (const status of options.statuses) {
    if (status.context !== VERIFY_CONTEXT) continue;
    const anchor = anchorOf(status.description);
    if (anchor === null) continue;

    // Whether the store says this line is one Nova posted: by the id GitHub gave it, or, for a
    // posting whose answer never carried an id, by the very text and state that were sent.
    const mine =
      ownIds.has(status.id) ||
      own.some((record) => record.githubId === '' && record.description === status.description && record.state === status.state);

    const local = options.hashes.get(anchor.seq);
    const holds = local !== undefined && local.slice(0, 12) === anchor.hash;
    if (holds) {
      matched += 1;
      if (mine) confirmed += 1;
      continue;
    }

    const at = `#${String(anchor.seq)}:${anchor.hash}`;
    const where =
      local === undefined
        ? `this anchor names event ${String(anchor.seq)}, which the local chain does not hold`
        : `this anchor names event ${String(anchor.seq)} as ${anchor.hash}, and the local chain holds ${local.slice(0, 12)}`;
    const whose = mine
      ? 'the store recorded this status as posted'
      : `this line is not one this store recorded${status.creator === '' ? ', and GitHub names nobody it came from' : `, and GitHub says ${status.creator} posted it`}`;

    const restore = options.restore;
    if (restore !== null && anchor.seq > restore.seq && datedBefore(status.createdAt, restore.decided_at)) {
      findings.push({
        kind: 'lost-in-restore',
        subject: at,
        detail: `GitHub dated this status before the restore recorded at event ${String(restore.seq)}; the copy does not hold it; ${whose}`,
      });
      continue;
    }
    findings.push({ kind: 'mismatch', subject: at, detail: `${where}; ${whose}` });
  }

  for (const record of own) {
    const anchor = anchorOf(record.description);
    if (anchor === null) {
      findings.push({
        kind: 'mismatch',
        subject: `${options.head.sha}`.slice(0, 12),
        detail: 'a status the store recorded as posted carries no anchor, so it names no point of the chain',
      });
      continue;
    }
    const held =
      record.githubId === ''
        ? options.statuses.some(
            (status) => status.context === VERIFY_CONTEXT && status.description === record.description && status.state === record.state,
          )
        : options.statuses.some((status) => status.id === record.githubId);
    if (held) continue;
    findings.push({
      kind: 'mismatch',
      subject: anchorText(anchor.seq, anchor.hash),
      detail: 'GitHub does not hold the status the store recorded as posted',
    });
  }

  return { findings, matched, confirmed };
}

/** True when one dated instant is before another, both read from GitHub and the store. */
function datedBefore(at: string, before: string): boolean {
  const left = Date.parse(at);
  const right = Date.parse(before);
  // A time that cannot be read is not evidence of when something happened.
  return Number.isFinite(left) && Number.isFinite(right) && left < right;
}

/**
 * Runs the audit: reads every head once, compares the anchors with the chain, checks the chain
 * itself against the restore point, and lists the blob store. Writes nothing.
 */
export async function runAudit(deps: AuditDeps): Promise<AuditReport> {
  const db = deps.db;
  const restore = restorePointOf(db);
  const recorded = recordedStatuses(db);
  const chain = verifyChain(db, { heads: recordedHeads(recorded, restore) });

  const findings: AuditFinding[] = chain.problems.map((problem) => ({
    kind: 'chain',
    subject: problem.seq === null ? 'end of chain' : `event ${String(problem.seq)}`,
    detail: chainDetail(problem),
  }));

  const hashes = chainHashes(db);
  const heads = auditHeads(db, recorded);

  let checked = 0;
  let unchecked = 0;
  let matched = 0;
  let confirmed = 0;

  for (const head of heads) {
    const read = await deps.read(head);
    if (!read.ok) {
      unchecked += 1;
      findings.push({
        kind: 'unchecked',
        subject: head.sha.slice(0, 12),
        detail: `the statuses on this head were not checked: ${read.cause}`,
      });
      continue;
    }
    checked += 1;
    const outcome = auditHead({ head, statuses: read.statuses, recorded, hashes, restore });
    for (const finding of outcome.findings) findings.push(finding);
    matched += outcome.matched;
    confirmed += outcome.confirmed;
  }

  const named = deps.blobsRoot === undefined ? null : namedBlobs(db);
  const blobs =
    deps.blobsRoot === undefined || named === null
      ? { files: 0, orphaned: 0, findings: [] as AuditFinding[] }
      : auditBlobs(deps.blobsRoot, named);
  for (const finding of blobs.findings) findings.push(finding);

  const counts = countOf(findings);
  const ok = findings.length === 0;

  return {
    ok,
    chain: { ok: chain.ok, checked: chain.checked, head: chain.head, problems: chain.problems },
    heads: { checked, unchecked },
    anchors: { matched, confirmed },
    blobs: { files: blobs.files, orphaned: blobs.orphaned },
    restore,
    findings,
    counts,
  };
}
