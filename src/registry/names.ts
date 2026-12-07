/**
 * The names of the target decisions, kept apart from the code that reads the store.
 *
 * The command-line side names the decision it asks for without holding a database handle, so the
 * way the CLI reaches the service stays the only way it acts.
 */

/** Stopping merges into one target: owner decision O10. */
export const TARGET_PAUSE_KIND = 'target.pause';

/** Lifting that pause: the same decision the other way, O10. */
export const TARGET_RESUME_KIND = 'target.resume';
