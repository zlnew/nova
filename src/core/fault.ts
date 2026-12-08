/**
 * The points a process may be stopped at, so a restart can be tested.
 *
 * Crash recovery cannot be proven by calling the recovery function: the process has to die
 * between a committed record and the outside call that follows it, with nothing running any
 * cleanup. No test can reach into a running process to make that happen, so the build carries one
 * seam: `faultPoint(name)` stops this process with SIGKILL when, and only when, it was started
 * with `NOVA_TEST=1` and `NOVA_FAULT` naming that point.
 *
 * Both values are read from the environment this process was started with and from nowhere else:
 * not from a repository file, not from a request, not from the state directory, and nothing a
 * client of the service can call may change them. A build started without both reads two
 * variables per call and returns, and a call whose name is not a point of the table below never
 * stops anything — a misspelt `NOVA_FAULT` is a test that hangs on a live service, not a service
 * that dies somewhere it was not meant to.
 *
 * The names are the rows of the recovery table: `K01` to `K12`, plus `K03b` and `K04b` for the
 * second point of a row that has two (after the merge call answered, and after the push of a
 * merge result). Nothing here is visible to an agent, in a log, or in a report.
 */

/** Every point this build can be stopped at. */
export const FAULT_POINTS = [
  'K01',
  'K02',
  'K03',
  'K03b',
  'K04',
  'K04b',
  'K05',
  'K06',
  'K07',
  'K08',
  'K09',
  'K10',
  'K11',
  'K12',
] as const;

export type FaultPoint = (typeof FAULT_POINTS)[number];

const KNOWN: ReadonlySet<string> = new Set<string>(FAULT_POINTS);

/** Whether this process was started to be stopped at `name`. */
function armed(name: string): boolean {
  if (process.env['NOVA_TEST'] !== '1') return false;
  const wanted = (process.env['NOVA_FAULT'] ?? '').trim();
  return wanted !== '' && KNOWN.has(wanted) && wanted === name;
}

/**
 * Stops this process with SIGKILL when it was started with the test gate armed for `name`.
 *
 * SIGKILL carries no handler and no cleanup, which is the whole point: nothing flushes, no
 * transaction commits late, and no shutdown step runs. The call does not return on a hit.
 */
export function faultPoint(name: FaultPoint): void {
  if (!armed(name)) return;
  process.kill(process.pid, 'SIGKILL');
}
