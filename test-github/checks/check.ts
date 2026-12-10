/**
 * One row of the real-GitHub table, as something both a `.gh.ts` file and a stand-in run can
 * execute.
 *
 * The id is the row's own: it names the behaviour GitHub has to show, never an acceptance
 * criterion. A check takes the run it works in, so the same assertions run against GitHub once
 * and against the local stand-in every time the suite is exercised without a network.
 */
import type { Suite } from '../harness.ts';

export interface Check {
  /** The row this asserts, as it is written in the table, followed by what it proves. */
  readonly title: string;
  run(suite: Suite): Promise<void>;
}
