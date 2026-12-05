/**
 * The names the config command and its owner decision share.
 *
 * Kept apart from the code that reads the database, so the command-line side can name the
 * decision it asks for without reaching the store.
 */

/** The decision kind `nova config approve` prepares, and the API carries. */
export const CONFIG_APPROVE_KIND = 'config.approve';
