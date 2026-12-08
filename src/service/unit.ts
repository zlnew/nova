/**
 * The systemd user unit that runs `nova serve`.
 *
 * Nova writes no supervisor file: `nova service unit` prints the unit and the owner installs
 * it, so the file on disk is always the owner's. Two rules hold here. The unit carries no
 * credential, only the command line and a `PATH` that reaches the Node that installed Nova.
 * Every word is quoted for systemd's parser, because a home directory may contain a space and
 * a `%` starts a specifier that would otherwise be expanded.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { internalError } from '../core/errors.ts';

/** Directories the unit's `PATH` always keeps, after the Node directory. */
const PATH_TAIL = ['/usr/local/bin', '/usr/bin'] as const;

/** The unit is a fixed template around three computed words. */
export interface UnitOptions {
  /** Absolute path of the `nova` executable an owner would run. */
  readonly executable: string;
  /** Absolute path of the Node interpreter that runs it. */
  readonly nodeDirectory: string;
}

/** Words systemd passes through untouched; anything else is double-quoted. */
const PLAIN_WORD = /^[A-Za-z0-9_@:,./=+-]+$/;

/**
 * Quotes one word for `ExecStart=` and `Environment=`.
 *
 * `%` becomes `%%` because systemd expands specifiers even inside quotes, `$` becomes `$$`
 * because it expands variables there too, and a quoted word escapes `\` and `"`. A word of
 * plain characters stays as it is, so a unit for a normal home keeps the shape operations
 * documents.
 */
export function quoteUnitWord(word: string): string {
  // Both replacements double a character, and a doubled dollar sign is a function replacement:
  // as a replacement string, "$$" means one literal dollar sign.
  const escaped = word.replaceAll('%', '%%').replaceAll('$', () => '$$');
  if (PLAIN_WORD.test(escaped)) return escaped;
  return `"${escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Renders the unit `operations` §4 prints, with the executable and Node directory filled in. */
export function renderServiceUnit(options: UnitOptions): string {
  const pathLine = `Environment=${quoteUnitWord(`PATH=${[options.nodeDirectory, ...PATH_TAIL].join(delimiter)}`)}`;
  const lines = [
    '[Unit]',
    'Description=Nova governance service',
    'After=default.target',
    '',
    '[Service]',
    `ExecStart=${quoteUnitWord(options.executable)} serve`,
    pathLine,
    'Restart=on-failure',
    'RestartSec=5',
    '# Credentials (see below). Uncomment the line that matches your SSH agent.',
    '# Environment=SSH_AUTH_SOCK=%t/ssh-agent.socket',
    '# Environment=SSH_AUTH_SOCK=%t/gnupg/S.gpg-agent.ssh',
    '',
    '[Install]',
    'WantedBy=default.target',
  ];
  return `${lines.join('\n')}\n`;
}

function isRunnableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the `nova` an owner means by "at print time": the first runnable `nova` on `PATH`,
 * else the script that is running this code, which is how a checkout without an install
 * prints a unit that works.
 */
export function resolveNovaExecutable(env: NodeJS.ProcessEnv, scriptPath: string | undefined): string {
  for (const entry of (env.PATH ?? '').split(delimiter)) {
    if (entry === '') continue;
    const candidate = resolve(entry, 'nova');
    if (isRunnableFile(candidate)) return candidate;
  }
  if (scriptPath !== undefined && scriptPath !== '' && isAbsolute(scriptPath) && isRunnableFile(scriptPath)) {
    return scriptPath;
  }
  throw internalError(
    'Cannot tell which "nova" executable the unit should run: no runnable "nova" is on PATH.',
    'Install Nova with "npm install -g ./nova-<version>.tgz", then print the unit again.',
  );
}

/** The Node directory the unit puts first on `PATH`, so the service uses the same runtime. */
export function nodeDirectoryOf(execPath: string): string {
  return dirname(execPath);
}
