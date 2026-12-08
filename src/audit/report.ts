/**
 * What an audit reports, and which of its findings make the run unclean.
 *
 * The shape lives apart from the audit that fills it because the command line reads it: a
 * command that imported the audit itself would drag the database into the process that is only
 * allowed to talk to the service (FR-701.1). Everything here is a type or a word.
 */

/** How a finding was found. */
export type AuditFindingKind = 'chain' | 'mismatch' | 'lost-in-restore' | 'damaged' | 'orphaned' | 'unchecked';

/**
 * The kinds that make a run unclean: everything a person has to act on.
 *
 * An anchor the recorded restore explains, and a blob no row names, are listed and are not
 * failures: neither says that something the store claims to hold is different from what it said,
 * and the second is the state a crash between a blob and its row leaves, which Phase 1 keeps.
 */
export const FAILING_KINDS: readonly AuditFindingKind[] = ['chain', 'mismatch', 'damaged', 'unchecked'];

/** The order findings are reported in: what has to be acted on first. */
export const FINDING_ORDER: readonly AuditFindingKind[] = [
  'chain',
  'mismatch',
  'damaged',
  'unchecked',
  'lost-in-restore',
  'orphaned',
];

/** One thing the audit found, and what it means. */
export interface AuditFinding {
  readonly kind: AuditFindingKind;
  /** What it is about: an event position, an anchor, a blob digest or a head. */
  readonly subject: string;
  readonly detail: string;
}

/** One end of the chain: a position and the hash recorded there. */
export interface AuditChainHead {
  readonly seq: number;
  readonly hash: string;
}

/** One problem the chain check found at a position, or at the end. */
export interface AuditChainProblem {
  readonly kind: string;
  readonly seq: number | null;
  readonly expected: string;
  readonly actual: string | null;
}

/** The restore point the owner recorded, as the report names it. */
export interface AuditRestorePoint {
  readonly seq: number;
  readonly hash: string;
  /** When the event at `seq` happened. */
  readonly at: string;
  /** When the owner's decision was committed: what an anchor is dated against. */
  readonly decided_at: string;
}

/** The whole report. */
export interface AuditReport {
  /** True exactly when no finding makes the run unclean. */
  readonly ok: boolean;
  readonly chain: {
    readonly ok: boolean;
    readonly checked: number;
    readonly head: AuditChainHead | null;
    readonly problems: readonly AuditChainProblem[];
  };
  readonly heads: {
    /** Heads whose statuses were read. */
    readonly checked: number;
    /** Heads whose statuses could not be read. */
    readonly unchecked: number;
  };
  readonly anchors: {
    /** Anchors on GitHub, of any age, that name an event the local chain holds. */
    readonly matched: number;
    /** Anchors the store recorded as posted and that GitHub still holds at that point. */
    readonly confirmed: number;
  };
  readonly blobs: {
    /** Blob files found, whether named by a digest or not. */
    readonly files: number;
    /** Blobs on disk that no row names. */
    readonly orphaned: number;
  };
  readonly restore: AuditRestorePoint | null;
  readonly findings: readonly AuditFinding[];
  readonly counts: Readonly<Record<AuditFindingKind, number>>;
}
