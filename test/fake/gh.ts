import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A fake `gh` first on `PATH`.
 *
 * It answers the two calls Nova makes: `gh auth status --hostname github.com` lists the
 * logins it holds, and `gh auth token --hostname github.com --user <login>` prints that
 * login's token. A login the accounts file does not hold fails as an unknown user does, and
 * `locked` fails every token read the way a locked keyring does. No network is used.
 */
export interface FakeGhOptions {
  /** `locked` makes every token read fail, as a locked keyring does. */
  readonly mode?: 'ok' | 'locked';
  /** File that receives one line per call: the arguments and the prompt switch. */
  readonly record?: string;
}

export interface FakeGh {
  /** Directory to put first on `PATH`. */
  readonly bin: string;
  /** Replaces the logins and tokens `gh` holds. */
  set(accounts: Record<string, string>): void;
}

/** A single-quoted shell literal. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function fakeGh(root: string, accounts: Record<string, string>, options: FakeGhOptions = {}): FakeGh {
  const bin = join(root, 'bin-gh');
  mkdirSync(bin, { recursive: true });
  const accountsFile = join(root, 'gh-accounts.txt');
  const record = options.record ?? null;

  const script = `#!/bin/sh
RECORD=${quoted(record ?? '')}
ACCOUNTS=${quoted(accountsFile)}
MODE=${quoted(options.mode ?? 'ok')}
if [ -n "$RECORD" ]; then
  printf 'gh %s prompt_disabled=%s\\n' "$*" "\${GH_PROMPT_DISABLED:-}" >> "$RECORD"
fi
case "$1 $2" in
  "auth status")
    echo 'github.com'
    while read -r login token; do
      [ -z "$login" ] && continue
      echo "  Logged in to github.com account \${login} (keyring)"
      echo '  - Active account: false'
    done < "$ACCOUNTS"
    exit 0
    ;;
  "auth token")
    login=''
    shift 2
    while [ $# -gt 0 ]; do
      case "$1" in
        --user) login="$2"; shift 2 ;;
        --hostname) shift 2 ;;
        *) shift ;;
      esac
    done
    if [ "$MODE" = "locked" ]; then
      echo 'error: failed to authenticate: the keyring is locked' >&2
      exit 1
    fi
    if [ -z "$login" ]; then
      login=$(head -n 1 "$ACCOUNTS" | cut -d' ' -f1)
    fi
    token=$(awk -v want="$login" '$1 == want { print $2 }' "$ACCOUNTS")
    if [ -z "$token" ]; then
      echo "error: no oauth token for '\${login}' on github.com" >&2
      exit 1
    fi
    printf '%s\\n' "$token"
    exit 0
    ;;
esac
echo "fake gh: only auth status and auth token are implemented: $*" >&2
exit 1
`;

  writeFileSync(join(bin, 'gh'), script, { mode: 0o755 });

  const write = (entries: Record<string, string>): void => {
    const lines = Object.entries(entries).map(([login, token]) => `${login} ${token}\n`);
    writeFileSync(accountsFile, lines.join(''));
  };
  write(accounts);

  return { bin, set: write };
}
