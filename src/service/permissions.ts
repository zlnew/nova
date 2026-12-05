/**
 * Permissions of the state directory and the API socket.
 *
 * Other OS users stay out through file modes: the directory is 0700 and the socket 0600.
 * A directory looser than that is refused rather than quietly tightened, because a state
 * directory that was open may already have leaked.
 */
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { refusedError } from '../core/errors.ts';

/** Mode the state directory must have. */
export const STATE_DIRECTORY_MODE = 0o700;
/** Mode the API socket must have. */
export const SOCKET_MODE = 0o600;
/** Mode of files the service writes, such as the log and the lock. */
export const STATE_FILE_MODE = 0o600;

/** Renders a mode the way `chmod` and `ls` show it, e.g. `0755`. */
export function formatMode(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

/** Creates the state directory on first run and refuses a looser one. */
export function ensureStateDirectory(home: string): void {
  try {
    mkdirSync(home, { recursive: true, mode: STATE_DIRECTORY_MODE });
  } catch (error) {
    throw refusedError(
      `Cannot create the state directory ${home}: ${(error as Error).message}`,
      'Choose a writable location with NOVA_HOME.',
    );
  }
  assertStateDirectoryMode(home);
}

/** Refuses a state directory that is not a directory of mode 0700. */
export function assertStateDirectoryMode(home: string): void {
  const stat = statSync(home);
  if (!stat.isDirectory()) {
    throw refusedError(
      `The state directory ${home} is not a directory.`,
      'Point NOVA_HOME at a directory, or remove the file in its place.',
    );
  }
  const mode = stat.mode & 0o7777;
  if ((mode & 0o077) !== 0) {
    throw refusedError(
      `The state directory ${home} has mode ${formatMode(mode)}; nova needs ${formatMode(STATE_DIRECTORY_MODE)}.`,
      `Run "chmod 700 ${home}" and start the service again.`,
    );
  }
}

/** Sets the API socket to 0600 and refuses if the mode did not take. */
export function secureSocket(socket: string): void {
  chmodSync(socket, SOCKET_MODE);
  const mode = statSync(socket).mode & 0o7777;
  if (mode !== SOCKET_MODE) {
    throw refusedError(
      `The API socket ${socket} has mode ${formatMode(mode)}; nova needs ${formatMode(SOCKET_MODE)}.`,
      `Run "chmod 600 ${socket}" and start the service again.`,
    );
  }
}
