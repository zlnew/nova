/**
 * The trust line a report carries (FR-504.1).
 *
 * The level itself is never decided here: it is what the protection read of the target wrote,
 * and this only says it in the words the reports use. L1 is stated with what it means — GitHub
 * requires `nova/verify`, requires the branch to be up to date, and cannot be bypassed by the
 * account Nova borrows — and names the source that holds the target. L0 is stated with the
 * reason nothing held it, because a level with no reason tells a reader nothing.
 */
import { plain } from './text.ts';

/** One target's trust, as the read of its protection stored it. */
export interface TrustView {
  readonly target: string;
  readonly level: 'L0' | 'L1';
  readonly reason: string;
}

/** The meaning of L1, which a report states rather than assumes its reader knows. */
export const L1_MEANING = 'protection requires nova/verify and up-to-date branches, and administrators cannot bypass it';

/** One target's trust as one sentence of a report. */
export function trustSentence(trust: TrustView): string {
  const target = plain(trust.target);
  return trust.level === 'L1'
    ? `${target}: L1, ${L1_MEANING} (${plain(trust.reason)})`
    : `${target}: L0, ${plain(trust.reason)}`;
}

/** Every target's trust, one line each; a target nothing was read about says so. */
export function trustLines(trusts: readonly TrustView[]): string[] {
  if (trusts.length === 0) return ['- no target: no branch of this repository has been read'];
  return trusts.map((trust) => `- ${trustSentence(trust)}`);
}
