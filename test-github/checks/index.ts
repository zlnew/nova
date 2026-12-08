/**
 * Every row the real-GitHub suite asserts, in one list.
 *
 * A `.gh.ts` file registers the rows of one area against GitHub; the stand-in run registers all
 * of them against a local server, so the same assertions execute whenever the suite is exercised
 * without a network. One list keeps the two from drifting apart.
 */
import { ACCESS_CHECKS } from './access.ts';
import type { Check } from './check.ts';
import { LANDING_CHECKS } from './landing.ts';
import { STATUS_CHECKS } from './status.ts';
import { TRUST_CHECKS } from './trust.ts';

export type { Check };

/** Every check the suite has, in the order the table lists them. */
export const ALL_CHECKS: readonly Check[] = [
  ...TRUST_CHECKS,
  ...LANDING_CHECKS,
  ...STATUS_CHECKS,
  ...ACCESS_CHECKS,
];
