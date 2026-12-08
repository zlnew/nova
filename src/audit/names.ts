/**
 * The names the audit and the restore record answer to.
 *
 * Both are spelled once, because the command line, the service op and the decision kind all
 * have to agree on them: a read that named one thing in two ways would be two answers.
 */

/** The read that reports the local chain, the anchors on GitHub and the blobs on disk. */
export const AUDIT_OP = 'audit.run';

/** The owner decision that records a restore from backup. */
export const RESTORE_RECORD_KIND = 'restore.record';
