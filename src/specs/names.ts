/**
 * The names the spec command and its owner decision share.
 *
 * Kept apart from the code that reads the database, so the command-line side can name the
 * decision it asks for without reaching the store.
 */

/** The decision kind `nova spec approve` prepares, and the API carries. */
export const SPEC_APPROVE_KIND = 'spec.approve';
