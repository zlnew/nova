/**
 * One git step at a time per bare clone.
 *
 * A clone is a single directory of refs, an index of worktrees and a lock file, and git is not
 * made to be driven from two calls at once in the same place: a fetch racing a checkout
 * rewrites the refs underneath it. Runs of different repositories proceed in parallel; runs of
 * one repository take turns, which keeps the work off the database while it happens.
 */
export interface CloneLocks {
  /** Runs `work` once every earlier call for the same clone has finished. */
  withClone<T>(clone: string, work: () => Promise<T>): Promise<T>;
}

/** The locks of one process; a restart starts empty, as nothing is running then. */
export function createCloneLocks(): CloneLocks {
  const tails = new Map<string, Promise<void>>();

  return {
    withClone: <T>(clone: string, work: () => Promise<T>): Promise<T> => {
      const previous = tails.get(clone) ?? Promise.resolve();
      // A call that failed still lets go of the clone, so the next one runs.
      const run = previous.then(work, work);
      const tail = run.then(
        () => undefined,
        () => undefined,
      );
      tails.set(clone, tail);
      void tail.then(() => {
        if (tails.get(clone) === tail) tails.delete(clone);
      });
      return run;
    },
  };
}

/** The locks the service uses, one per clone for the life of the process. */
export const cloneLocks = createCloneLocks();
