/**
 * The one line a status carries: what the pull request's state came to, and where in the chain
 * it stood when Nova posted it.
 *
 * A description is `<L1|L0> <start> #<seq>:<12 hex>`, at most 140 characters. The anchor always
 * survives: a start text long enough to overflow is cut, so a reader can still find the event the
 * status names. GitHub refuses a description of 141 characters, so a cut is the only way to keep
 * both the state a person reads and the anchor an audit follows.
 *
 * The state words are the ones a managed pull request row holds, so a status is always derived
 * from what the database says the run came to and never from a caller's summary of it.
 */
import type { TrustLevel } from '../github/protection.ts';

/** The longest description GitHub accepts. */
export const DESCRIPTION_LIMIT = 140;

/** What a posted status says: the GitHub state, and the text before the anchor. */
export interface StatusWord {
  readonly state: 'pending' | 'success' | 'failure';
  readonly start: string;
}

/** The starts that name a state, in the contract's order. */
const WORDS: Readonly<Record<string, StatusWord>> = {
  queued: { state: 'pending', start: 'queued' },
  verifying: { state: 'pending', start: 'verifying' },
  stale: { state: 'pending', start: 're-verifying' },
  needs_approval: { state: 'pending', start: 'needs approval' },
  review: { state: 'pending', start: 'awaiting owner review' },
  verified: { state: 'success', start: 'verified' },
  changes_requested: { state: 'failure', start: 'changes_requested' },
  blocked: { state: 'failure', start: 'blocked' },
  failed: { state: 'failure', start: 'failed' },
  inconclusive: { state: 'failure', start: 'inconclusive' },
};

/** The states a status is never posted for: nothing is being verified any more. */
const QUIET = new Set(['closed', 'merged', 'cancelled']);

export interface StatusWordOptions {
  /** How many gates a live waiver showed as WAIVED, for the `verified (N waived)` start. */
  readonly waived?: number | undefined;
  /** Why a run was started again, for the `re-verifying` start. */
  readonly reason?: string | undefined;
}

/**
 * The status one managed pull request state stands for, or null when it carries none.
 *
 * A verified run names the waivers it passed on, because a person reading a green check has to
 * see that the owner accepted a gate rather than a gate passing (FR-409.2).
 */
export function statusOf(state: string, options: StatusWordOptions = {}): StatusWord | null {
  if (QUIET.has(state)) return null;
  const word = WORDS[state];
  if (word === undefined) return null;

  if (state === 'verified') {
    const waived = Math.max(0, options.waived ?? 0);
    return waived === 0 ? word : { state: word.state, start: `verified (${String(waived)} waived)` };
  }
  if (state === 'stale' && options.reason !== undefined && options.reason.trim() !== '') {
    return { state: word.state, start: `re-verifying: ${options.reason.trim()}` };
  }
  return word;
}

/** A description's anchor: the event seq and the first twelve hex of its hash. */
export interface Anchor {
  readonly seq: number;
  readonly hash: string;
}

const ANCHOR = /#(\d+):([0-9a-f]{12})$/;

/** The anchor a description ends with, or null when it ends with none. */
export function anchorOf(description: string): Anchor | null {
  const match = ANCHOR.exec(description.trim());
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  return { seq: Number(match[1]), hash: match[2] };
}

/** The part of a description a change is measured on: everything before the anchor. */
export function textBeforeAnchor(description: string): string {
  const anchor = anchorOf(description);
  if (anchor === null) return description.trim();
  return description.trim().slice(0, description.trim().length - (`#${String(anchor.seq)}:${anchor.hash}`).length).trimEnd();
}

export interface DescriptionInput {
  readonly trust: TrustLevel;
  /** The text the state stands for, already decided by `statusOf`. */
  readonly start: string;
  readonly seq: number;
  /** The event's chain hash; only its first twelve hex characters are shown. */
  readonly hash: string;
  readonly limit?: number | undefined;
}

/**
 * `L1 queued #12:0a1b2c3d4e5f`, cut so the whole line fits and the anchor is never touched.
 *
 * The trust level is part of the line because a status is the only thing a person sees on the
 * pull request, and whether GitHub holds the target decides what a green check means.
 */
export function descriptionOf(input: DescriptionInput): string {
  const limit = input.limit ?? DESCRIPTION_LIMIT;
  const anchor = `#${String(input.seq)}:${input.hash.slice(0, 12)}`;
  const head = `${input.trust} ${input.start.trim()}`.trimEnd();
  const room = Math.max(input.trust.length, limit - anchor.length - 1);
  const trimmed = head.length > room ? head.slice(0, room).trimEnd() : head;
  return `${trimmed} ${anchor}`;
}
