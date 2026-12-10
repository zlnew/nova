/**
 * The process group of a check, written down while it runs so a crash cannot leave it going.
 *
 * A check runs in a group of its own, and a run that ends — a pass, a failure, a timeout, a
 * cancellation — kills that group. A service that is killed outright runs none of that code, so
 * the group keeps going: it holds ports, files and processors beside the rerun the next start
 * queues, and nothing in the run it belonged to is left to stop it. A check must not outlive
 * the service that started it, so each group is recorded when it starts.
 *
 * The record is one file in the run's own folder, holding the group id and a start marker of the
 * process that leads it. At start, before any run is queued again, every record left under
 * `runs/` is read and the groups whose leader is still the process that was recorded are killed,
 * and the record goes with it. The marker is what keeps a record harmless after its process
 * ended: a pid the system handed to someone else is a different process, with a different start
 * time, and a group that cannot be proven to be the recorded one is never signalled. A process
 * that ended and has not been reaped yet is not running, whatever its pid still answers.
 *
 * Nothing here decides anything about a check: a machine that cannot answer `ps` records
 * nothing and the check runs as it did before. Asking takes a process of its own rather than a
 * blocking call, because the check's own output is read by the event loop this runs on: a check
 * that prints and exits in the same breath keeps every byte it wrote. The window a crash can
 * slip through is the few milliseconds between the spawn and this write.
 */
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '../process/command.ts';

/** The folder of one run's group records, beside its checkout. */
export const GROUPS_DIR = 'groups';

/** A process as the system describes it: enough to tell it from a later one with the same pid. */
interface ProcessMark {
  /** `ps` state, such as `S` or `Z`; a process that ended and was not reaped yet is not running. */
  readonly state: string;
  /** When the process started, as `ps` prints it. */
  readonly started: string;
  /** The group the process is in now. */
  readonly pgid: number;
}

/** One check's group as it was written down. */
interface GroupRecord {
  readonly pid: number;
  readonly pgid: number;
  readonly started: string;
}

/** What the system says about one pid, or null when it says nothing (or the process is gone). */
async function markOf(pid: number): Promise<ProcessMark | null> {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const result = await runCommand('ps', ['-o', 'pgid=', '-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], {
    // The marker is read the same way when it is written and when it is compared, whatever the
    // service's own locale is.
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C' },
    timeoutMs: 5_000,
  });
  // No such process, or no `ps` to ask: nothing is known, so nothing is signalled.
  if (result.failure !== null || result.code !== 0) return null;
  const fields = result.stdout.trim().split(/\s+/);
  const [pgid = '', state = '', ...started] = fields;
  if (!/^[0-9]+$/.test(pgid) || state === '' || started.length === 0) return null;
  return { state, started: started.join(' '), pgid: Number(pgid) };
}

/** The record of a group with this pid, or null when the file does not hold one. */
function readRecord(file: string): GroupRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const pid = record['pid'];
  const pgid = record['pgid'];
  const started = record['started'];
  if (typeof pid !== 'number' || typeof pgid !== 'number' || typeof started !== 'string' || started === '') return null;
  if (!Number.isInteger(pid) || !Number.isInteger(pgid) || pid <= 1 || pgid <= 1) return null;
  return { pid, pgid, started };
}

/**
 * Writes down the group one check is now running in, and answers the file to clear.
 *
 * The group is the leader's own, because a check is spawned into a group of its own. A machine
 * that cannot be asked records nothing: the check is the owner's and still runs.
 */
export async function recordCheckGroup(dir: string, pid: number): Promise<string | null> {
  const mark = await markOf(pid);
  if (mark === null) return null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${String(pid)}.json`);
    const record: GroupRecord = { pid, pgid: pid, started: mark.started };
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** The most records one run's folder is read for: a check can fill it, and each is one `ps`. */
const MAX_RECORDS = 64;

/** Clears the record of a group that ended the way it should have. */
export function forgetCheckGroup(file: string | null): void {
  if (file === null) return;
  try {
    unlinkSync(file);
  } catch {
    // Already gone: a crash recovery cleared it, and the group it named is gone too.
  }
}

/**
 * Kills every group a crash left recorded under one run, and answers the ones it ended.
 *
 * A record whose process is gone, or whose pid now belongs to another process, is dropped
 * without a signal: the group cannot be proven to be the one that was written down.
 */
export async function killRecordedGroups(runDir: string): Promise<readonly number[]> {
  const dir = join(runDir, GROUPS_DIR);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const ended: number[] = [];
  for (const entry of entries.slice(0, MAX_RECORDS)) {
    const file = join(dir, entry);
    // A record is the file nova names after the pid it holds, and a check leads its own group.
    // A check can write into this folder, so a file under another name, or one that names a
    // group other than its own pid's, is not a record and is never obeyed.
    const named = /^([1-9][0-9]*)\.json$/.exec(entry);
    const record = named === null ? null : readRecord(file);
    if (record !== null && record.pid === Number(named?.[1]) && record.pgid === record.pid && record.pgid !== process.pid) {
      const mark = await markOf(record.pid);
      if (
        mark !== null &&
        mark.state.startsWith('Z') !== true &&
        mark.started === record.started &&
        mark.pgid === record.pgid
      ) {
        try {
          process.kill(-record.pgid, 'SIGKILL');
          ended.push(record.pgid);
        } catch {
          // The group ended between the look and the signal.
        }
      }
    }
    forgetCheckGroup(file);
  }
  return ended;
}
