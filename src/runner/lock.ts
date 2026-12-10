/**
 * One git step at a time per bare clone, in two lanes.
 *
 * A clone is a single directory of refs, an index of worktrees and a lock file, and git is not
 * made to be driven from two calls at once in the same place: a fetch racing a checkout
 * rewrites the refs underneath it. Runs of different repositories proceed in parallel; runs of
 * one repository take turns, which keeps the work off the database while it happens.
 *
 * The lanes answer two different waits. The clone lane is what a submission needs: the local
 * fetch from the owner's working copy, putting the clone's config back, the checkout and the
 * merge. The remote lane holds the one call that reaches the remote — a run's fetch of `origin`
 * — and it is a lane of its own so that a slow or unreachable host costs the runs behind it and
 * nobody else: a submission queues behind the clone lane only, and a run's fetch does not hold
 * the clone while the network answers (NFR-06.3). What two lanes may still run beside each
 * other is what git serialises itself: two fetches in one clone take their own ref locks, and a
 * fetch writes objects and refs where a checkout reads them.
 *
 * A ref is written by one caller only, which is what keeps those ref locks from meeting: the
 * remote lane holds the one fetch that maps the remote's heads onto the clone's own, and every
 * other fetch Nova makes names its refs and maps them into a namespace of its own instead. A
 * fetch that would write a branch head of the clone — the repair that asks for the objects of
 * every ref again, say — takes the remote lane too.
 *
 * Nothing is ever held in both lanes at once, so neither can wait on the other.
 */
export interface CloneLocks {
  /** Runs `work` once every earlier call for the same clone has finished. */
  withClone<T>(clone: string, work: () => Promise<T>): Promise<T>;
  /**
   * Runs `work` — the fetch of `origin` and the reads that belong to it — once every earlier
   * remote call for the same clone has finished, without holding the clone lane.
   */
  withRemote<T>(clone: string, work: () => Promise<T>): Promise<T>;
}

/** The tails of one lane: the call each clone is waiting behind. */
type Lane = Map<string, Promise<void>>;

function lane(): (clone: string, work: () => Promise<unknown>) => Promise<unknown> {
  const tails: Lane = new Map();

  return (clone: string, work: () => Promise<unknown>): Promise<unknown> => {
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
  };
}

/** The locks of one process; a restart starts empty, as nothing is running then. */
export function createCloneLocks(): CloneLocks {
  const local = lane();
  const remote = lane();

  return {
    withClone: <T>(clone: string, work: () => Promise<T>): Promise<T> =>
      local(clone, work as () => Promise<unknown>) as Promise<T>,
    withRemote: <T>(clone: string, work: () => Promise<T>): Promise<T> =>
      remote(clone, work as () => Promise<unknown>) as Promise<T>,
  };
}

/** The locks the service uses, one per clone for the life of the process. */
export const cloneLocks = createCloneLocks();
