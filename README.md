# Nova

A local control plane and system of record for coding agents: specifications, tasks,
verification, evidence and merges are kept by Nova, not by an agent's chat.

Status: in progress. The storage core and the service skeleton run: `nova serve` holds the
state directory and answers `nova status` over its Unix socket. The commands that register
repos, tasks, specs and verification arrive next.

## Develop

Requires Node.js 24 or newer. Source files are TypeScript run by type stripping: imports
name the `.ts` file, and only erasable syntax is allowed.

```sh
npm install
npm run typecheck   # tsc --noEmit over src and test (also `npm run lint`)
npm test            # node --test
npm run build       # tsc into dist/, import specifiers rewritten to .js
```

Branches: `feature/*` → `develop` → `main`.

## Run

```sh
node bin/nova.js serve      # or `nova serve` once installed; Ctrl-C stops it
node bin/nova.js status     # in another terminal
```

`bin/nova.js` runs `dist/` when it exists and the TypeScript sources otherwise, so a checkout
works without a build.

The service runs in the foreground. Every command is a client: it calls the service on the
socket and prints one JSON envelope under `--json`, or a table. With no service running,
every command exits 5 and writes nothing.

Exit codes: `0` ok, `1` internal error, `2` usage, `3` not found, `4` refused, `5` service
not running or already running, `6` owner decision refused.

## State directory

`$NOVA_HOME`, default `${XDG_DATA_HOME:-~/.local/share}/nova`:

| Path | Holds |
|---|---|
| `nova.db` | the database; only the service opens it |
| `nova.sock` | the API socket, mode 0600 |
| `nova.lock` | a small database the running service holds an OS lock on, so a second start exits 5 |
| `log/service.log` | JSON lines, rotated at 10 MB keeping 3 files |
| `blobs/`, `clones/`, `runs/` | reserved for content, clones and verification checkouts |

The directory is created 0700 and the socket is set 0600. A service refuses to start when
the directory or a socket path left by an earlier run is looser than that, because a state
directory that was open may already have leaked; a socket path with the right mode that
nobody answers on is removed and replaced. The lock is released by the kernel when the
process ends, however it ends, so a crash never leaves anything that blocks the next start.
