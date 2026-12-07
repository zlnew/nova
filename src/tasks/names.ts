/**
 * The names the task commands and their owner decisions share.
 *
 * Kept apart from the code that reads the database, so the command-line side can name the
 * decision it asks for without reaching the store.
 */

/** Approving a maintenance task so it may start: owner decision O3. */
export const TASK_APPROVE_KIND = 'task.approve';

/** Cancelling a task that has not completed: owner decision O8. */
export const TASK_CANCEL_KIND = 'task.cancel';

/** Sending a blocked task back to READY with its retries reset: owner decision O7. */
export const TASK_UNBLOCK_KIND = 'task.unblock';

/** Accepting the change a profile asks the owner to review, or asking for another: O6. */
export const TASK_REVIEW_KIND = 'task.review';
