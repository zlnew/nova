/**
 * The names the branch watch and its owner decision share.
 *
 * Kept apart from the code that reads the database, so the command-line side can name the
 * decision it asks for without reaching the store.
 */

/** Acknowledging outside work: owner decision O9. */
export const OUTSIDE_ACK_KIND = 'outside.ack';

/** What a move nobody in Nova made is, as the `outside_work` row records it. */
export type OutsideKind = 'push' | 'rewrite' | 'foreign_status' | 'direct_push';

/** Every kind a row may hold, in the order a reader shows them. */
export const OUTSIDE_KINDS: readonly OutsideKind[] = ['push', 'rewrite', 'direct_push', 'foreign_status'];

/** The one context Nova writes on a commit it verified. */
export const VERIFY_CONTEXT = 'nova/verify';
