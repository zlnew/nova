/**
 * The names a pull request that belongs to no task is asked for by.
 *
 * Opening one and adopting one are the same owner decision: what the owner is shown is the
 * repository, the two branches and the rule that matched, and for an adopted pull request also
 * its number. So one kind covers both, and the command line has one verb for each.
 */

/** The decision kind, the same name the API takes: `pr.open`. */
export const PR_OPEN_KIND = 'pr.open';

/** The two service operations: opening a pull request, and adopting one. */
export const PR_OPEN_OP = 'pr.open';
export const PR_ADOPT_OP = 'pr.adopt';
