/**
 * Where nova keeps its state.
 *
 * The state directory is `$NOVA_HOME`, defaulting to `${XDG_DATA_HOME:-~/.local/share}/nova`.
 * Every path the process needs hangs off it, so a caller resolves the layout once and passes
 * paths around instead of reading the environment again.
 */
import { join, resolve } from 'node:path';
import { internalError } from '../core/errors.ts';

/** Every location inside the state directory. */
export interface StateLayout {
  /** The state directory itself, mode 0700. */
  readonly home: string;
  /** The one database; only the service opens it. */
  readonly database: string;
  /** The API socket, mode 0600. */
  readonly socket: string;
  /** Held by the one running service, so a second start can tell. */
  readonly lock: string;
  readonly logDirectory: string;
  /** JSON lines, rotated. */
  readonly logFile: string;
  readonly blobs: string;
  readonly clones: string;
  readonly runs: string;
}

export interface LayoutOptions {
  /** Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Base for a relative `NOVA_HOME`; defaults to `process.cwd()`. */
  readonly cwd?: string | undefined;
}

/** Resolves the state directory and every path inside it. */
export function resolveStateLayout(options: LayoutOptions = {}): StateLayout {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  return layoutOf(resolveHome(env, cwd));
}

/** Builds the layout for a known state directory. */
export function layoutOf(home: string): StateLayout {
  const logDirectory = join(home, 'log');
  return {
    home,
    database: join(home, 'nova.db'),
    socket: join(home, 'nova.sock'),
    lock: join(home, 'nova.lock'),
    logDirectory,
    logFile: join(logDirectory, 'service.log'),
    blobs: join(home, 'blobs'),
    clones: join(home, 'clones'),
    runs: join(home, 'runs'),
  };
}

function resolveHome(env: NodeJS.ProcessEnv, cwd: string): string {
  const explicit = env.NOVA_HOME?.trim();
  if (explicit !== undefined && explicit !== '') return resolve(cwd, explicit);

  const dataHome = env.XDG_DATA_HOME?.trim();
  if (dataHome !== undefined && dataHome !== '') return join(resolve(cwd, dataHome), 'nova');

  const home = env.HOME?.trim();
  if (home !== undefined && home !== '') return join(resolve(cwd, home), '.local', 'share', 'nova');

  throw internalError(
    'Cannot locate the state directory: NOVA_HOME, XDG_DATA_HOME and HOME are all unset.',
    'Set NOVA_HOME, for example NOVA_HOME="$HOME/.local/share/nova".',
  );
}
