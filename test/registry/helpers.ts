import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * A fake `ssh` first on `PATH`.
 *
 * `ssh -G <host>` prints the settings a connection would use. The script maps each alias
 * to the host it really reaches, and every other host to itself, so an alias for github.com
 * and an alias for somewhere else behave as they would on a real machine. No connection is
 * ever opened.
 */
export function fakeSsh(root: string, aliases: Record<string, string> = {}): string {
  const directory = join(root, 'bin');
  mkdirSync(directory, { recursive: true });
  const cases = Object.entries(aliases)
    .map(([host, hostname]) => `    ${host}) echo 'hostname ${hostname}' ;;`)
    .join('\n');
  const script = `#!/bin/sh
if [ "$1" = "-G" ]; then
  case "$2" in
${cases}
    *) echo "hostname $2" ;;
  esac
  echo "user git"
  echo "identityfile none"
  exit 0
fi
echo "fake ssh: only -G is implemented" >&2
exit 1
`;
  const file = join(directory, 'ssh');
  writeFileSync(file, script, { mode: 0o755 });
  return directory;
}

/** `PATH` with the fake directory ahead of everything else. */
export function pathWith(...directories: string[]): string {
  return [...directories, process.env['PATH'] ?? ''].filter((entry) => entry !== '').join(':');
}

/**
 * Environment for `git` and `ssh`, confined to the sandbox.
 *
 * No system or user config is read, so a real insteadOf rule or SSH alias cannot change
 * what these tests see, and no command can reach the machine's home directory.
 */
export function sandboxEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: join(root, 'owner-home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'owner-home', 'gitconfig'),
    ...extra,
  };
}

/**
 * A bare remote on disk plus a clone of it whose `origin` is `remote`.
 *
 * The clone is a real git work tree, so registering it exercises the same `git` call the
 * command makes on an owner's clone; only the fetch target is rewritten to the URL under
 * test, and nothing is fetched.
 */
export function cloneWithRemote(root: string, name: string, remote: string): string {
  const bare = join(root, 'remotes', `${name}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  const env = sandboxEnv(root);
  execFileSync('git', ['init', '--bare', '--quiet', bare], { stdio: 'ignore', env });

  const clone = join(root, 'clones', name);
  mkdirSync(dirname(clone), { recursive: true });
  execFileSync('git', ['clone', '--quiet', bare, clone], { stdio: 'ignore', env });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', remote], { stdio: 'ignore', env });
  return clone;
}
