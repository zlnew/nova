import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A fake `ssh` first on `PATH`, for the two things Nova asks of it.
 *
 * `ssh -G <host>` prints the settings a connection would use, so an alias for github.com
 * and an alias for anywhere else behave as they would on a real machine. The git transport
 * calls `ssh <host> git-upload-pack '<owner>/<name>.git'`, and this script runs the real
 * `git upload-pack` on the bare clone named after the repository, so `git ls-remote` and
 * `git fetch` work without a network. `ssh -T` prints GitHub's greeting and exits 1, as
 * GitHub does. No connection is ever opened.
 */
export interface FakeSshOptions {
  /** Host alias to the host it really reaches, as an SSH config would map it. */
  readonly aliases?: Record<string, string>;
  /** Login GitHub greets on `ssh -T`; the greeting is on stderr and the exit code is 1. */
  readonly greeting?: string;
  /** Directory holding one `<name>.git` bare clone per GitHub repository. */
  readonly remotes?: string;
  /** File that receives one line per call, holding the arguments and the batch-mode flag. */
  readonly record?: string;
}

export interface FakeSsh {
  /** Directory to put first on `PATH`. */
  readonly bin: string;
}

/** A single-quoted shell literal. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function fakeSsh(root: string, options: FakeSshOptions = {}): FakeSsh {
  const bin = join(root, 'bin-ssh');
  mkdirSync(bin, { recursive: true });
  const remotes = options.remotes ?? join(root, 'remotes');
  const record = options.record ?? null;
  const cases = Object.entries(options.aliases ?? {})
    .map(([host, hostname]) => `    ${host}) hostname=${quoted(hostname)} ;;`)
    .join('\n');

  const script = `#!/bin/sh
RECORD=${quoted(record ?? '')}
REMOTES=${quoted(remotes)}
GREETING=${quoted(options.greeting ?? 'git')}
if [ -n "$RECORD" ]; then
  batch=no
  case " $* " in *" BatchMode=yes "*) batch=yes ;; esac
  printf 'ssh %s batchmode=%s\\n' "$*" "$batch" >> "$RECORD"
fi
if [ "$1" = "-G" ]; then
  case "$2" in
${cases}
    *) hostname="$2" ;;
  esac
  echo "hostname $hostname"
  echo "user git"
  echo "identityfile none"
  exit 0
fi
login_request=no
while [ $# -gt 0 ]; do
  case "$1" in
    -T) login_request=yes; shift ;;
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
if [ "$login_request" = "yes" ]; then
  printf 'Hi %s!\\n' "$GREETING" >&2
  exit 1
fi
shift
rest="$*"
cmd=$(printf '%s\\n' "$rest" | awk '{print $1}')
path=$(printf '%s\\n' "$rest" | sed -e "s/^$cmd *//" -e "s/'//g" -e 's/"//g')
name=$(printf '%s\\n' "$path" | sed -e 's#/*$##' -e 's#.*/##' -e 's/\\.git$//')
case "$cmd" in
  git-upload-pack|upload-pack) sub=upload-pack ;;
  git-receive-pack|receive-pack) sub=receive-pack ;;
  *) echo "fake ssh: only the git transport is implemented: $cmd" >&2; exit 1 ;;
esac
if [ ! -d "$REMOTES/$name.git" ]; then
  echo "fake ssh: no bare clone at $REMOTES/$name.git" >&2
  exit 1
fi
exec git "$sub" "$REMOTES/$name.git"
`;

  writeFileSync(join(bin, 'ssh'), script, { mode: 0o755 });
  return { bin };
}

export interface FakeGitOptions {
  /** Directory holding one `<name>.git` bare clone per GitHub repository. */
  readonly remotes?: string;
  /** File that receives one line per call, with the prompt switches git was given. */
  readonly record?: string;
}

export interface FakeGit {
  /** Directory to put first on `PATH`. */
  readonly bin: string;
}

/**
 * A real `git` behind a wrapper first on `PATH`.
 *
 * `git ls-remote` on an HTTPS GitHub origin is answered from the bare clone named after the
 * repository, so an HTTPS clone fetches locally and nothing reaches the network. Everything
 * else runs the real git unchanged. When a record file is given, every call appends the
 * prompt switches it was given, which is what proves no call may prompt.
 */
export function fakeGit(root: string, options: FakeGitOptions = {}): FakeGit {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  if (real === '') throw new Error('git is not on PATH; these tests need it');
  const bin = join(root, 'bin-git');
  mkdirSync(bin, { recursive: true });
  const remotes = options.remotes ?? join(root, 'remotes');
  const record = options.record ?? null;

  const script = `#!/bin/sh
REAL=${quoted(real)}
REMOTES=${quoted(remotes)}
RECORD=${quoted(record ?? '')}
if [ -n "$RECORD" ]; then
  printf 'git %s terminal_prompt=%s ssh_command=%s\\n' "$*" "\${GIT_TERMINAL_PROMPT:-}" "\${GIT_SSH_COMMAND:-}" >> "$RECORD"
fi
dir=''
next_is_dir=no
wants_ls_remote=no
for arg in "$@"; do
  if [ "$next_is_dir" = "yes" ]; then
    dir="$arg"
    next_is_dir=no
    continue
  fi
  case "$arg" in
    -C) next_is_dir=yes ;;
    ls-remote) wants_ls_remote=yes ;;
  esac
done
if [ -n "$dir" ] && [ "$wants_ls_remote" = "yes" ]; then
  url=$("$REAL" -C "$dir" remote get-url origin 2>/dev/null)
  case "$url" in
    https://github.com/*)
      name=$(printf '%s\\n' "$url" | sed -e 's#/*$##' -e 's#.*/##' -e 's/\\.git$//')
      if [ -d "$REMOTES/$name.git" ]; then
        exec "$REAL" -C "$dir" ls-remote "$REMOTES/$name.git"
      fi
      echo "fake git: no bare clone at $REMOTES/$name.git, and a test never calls GitHub" >&2
      exit 128
      ;;
  esac
fi
exec "$REAL" "$@"
`;

  writeFileSync(join(bin, 'git'), script, { mode: 0o755 });
  return { bin };
}
