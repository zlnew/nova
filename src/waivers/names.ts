/**
 * The names the waiver commands and their owner decisions share.
 *
 * Kept apart from the code that reads the database, so the command-line side can name the
 * decision it asks for without reaching the store.
 */

/** Letting one gate fail for one task or pull request: owner decision O4. */
export const WAIVER_GRANT_KIND = 'waiver.grant';

/** Taking that back before it expires: owner decision O5. */
export const WAIVER_REVOKE_KIND = 'waiver.revoke';
