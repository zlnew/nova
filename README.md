# Nova

A local control plane for coding agents. You write the requirements, an agent does the work,
and Nova checks it: the specification, the task, the test results and the merge are recorded by
Nova, not by an agent's chat.

- **Tasks with a contract.** A task names the requirements it serves, its branches and the
  paths it may touch. An agent claims it, gets exactly that context, and submits a commit.
- **Verification you control.** Nova checks out the merge result and runs your commands from a
  `nova.yaml` that binds only after you approve it.
- **Merges by rule.** Nova pushes the work, opens the pull request, posts `nova/verify`, and
  merges only where your rules say it may. Everything else is yours to merge.
- **Test tampering is caught.** Removed assertions, changed expected values and disabled tests
  stop a change until you waive them.
- **A record that holds.** Evidence is write-once, and the event chain can be audited against
  GitHub.

It runs on your machine, for one owner. There is no hosted service and no telemetry: Nova itself
talks only to GitHub, with your own credentials. The checks you configure reach whatever their
commands reach.

## Requirements

- Linux (developed and tested there; other systems are untested)
- Node.js 24 or newer
- `git`, with access to your repos over SSH or a credential helper
- GitHub CLI `gh`, logged in to the account that owns the work
- Optional: `notify-send` for desktop notifications

## Install

```sh
npm install -g @zlnew/nova
nova --version
```

## Quick start

**1. Start the service.** It is the only process that writes Nova's state; every other command
is a client of it.

```sh
nova serve            # in its own terminal; see "Run it as a service" below
```

**2. Register your repo.** A workspace is a folder, a project groups repos, a repo is your local
clone with a GitHub `origin`.

```sh
nova workspace add ~/src --name personal
nova project add app --workspace personal
nova repo add ~/src/app --project app        # add --account <login> if gh holds several
```

**3. Say how to check it.** In the repo:

```sh
cd ~/src/app
nova init             # writes a starter nova.yaml
$EDITOR nova.yaml     # see below
nova config approve   # you read the diff, type the digest, then your passphrase
```

**4. Write a requirement** in a file your `nova.yaml` lists, then approve it:

```markdown
## Phase 1

### FR-101 Parse the config file · core

- FR-101.1 A missing file is refused with a message naming its path. Verify: auto
- FR-101.2 The error reads well in a narrow terminal. Verify: manual
```

```sh
nova spec approve docs/specs/app.md
```

**5. Connect your agent.**

```sh
nova skill install                       # a guide for Claude Code and pi
claude mcp add nova -- nova mcp          # Claude Code; or add it to your harness's MCP config:
```

```json
{ "mcpServers": { "nova": { "command": "nova", "args": ["mcp"] } } }
```

**6. Create a task** and tell your agent to work the next ready Nova task.

```sh
nova task create --objective "parse the config file" --req FR-101 \
  --source feature/config --target develop
```

The agent claims it, reads the package, commits and submits. It does not push or merge. The
target branch must already exist on GitHub; add `--create-target` to make it from the default
branch.

**7. Watch, and decide what is yours.**

```sh
nova status                # health, repos, trust per target
nova task list
nova decisions             # everything waiting for you, with the cause
nova report APP-1          # what was judged, and the result
nova coverage              # every requirement and the state of its criteria
```

## `nova.yaml`

One file at the top of the repo. Editing it changes nothing until you run `nova config approve`.

```yaml
version: 1
specs: [docs/specs/*.md]
default_profile: standard
checks:
  unit:
    setup: npm ci
    run: node --test --test-reporter=junit --test-reporter-destination="$NOVA_REPORT"
    report: junit                # per-test results; or go-test-json, or none
    timeout_seconds: 900
    proves: The tests pass on the merge result
profiles:
  standard:
    checks: [unit]
    owner_review: false          # true: you accept each verified change before it lands
rules:                           # tried in order, the first match decides
  - { source: "feature/*", target: "develop", merger: nova, profile: standard, method: squash }
  - { source: "develop", target: "main", merger: owner, profile: standard }
```

- `merger: nova` lets Nova merge a verified pull request, with `method` `merge`, `squash` or
  `rebase`. `merger: owner` leaves the merge to you.
- `rules: []` means Nova merges nothing.
- A profile may set `allowed_paths` to limit what a task can change, and `test_patterns` to
  tell the tamper check about your test style.
- Root keys also include `protected_sources`, `lease_hours` (1–72, default 4), `poll_seconds`
  (15–900, default 60) and `waiver_days` (1–90, default 14).
- Link a test to a requirement by putting its id in the test's name, for example
  `FR-101.1 a missing file is refused`.

An unknown key or an unusable value refuses the whole file and names the line.

## How a change is judged

1. The submitted commit is pushed to the task's branch and a pull request is opened.
2. Nova merges it with the target in a fresh checkout. A conflict fails here.
3. Static gates look at the diff: allowed paths, changes to the verification config, and
   test tampering.
4. The profile's checks run. A timeout or a command that cannot start is never a pass.
5. The result is recorded as evidence and posted on the pull request as `nova/verify`.

A change that fails a check, an allowed path or the merge goes back to the agent with the reason,
and the third such failure blocks the task until you unblock it (`nova task unblock`). A change
that fails only the config-change or test-integrity gate waits for you instead: approve the
config if the config changed (`nova config approve --task <key>`), or grant a waiver with a
written reason and an expiry (`nova waiver grant`). To drop the change, cancel the task
(`nova task cancel`).

### What GitHub enforces

Nova reports each merge target as **L1** when GitHub itself requires `nova/verify` on an
up-to-date branch and the account cannot bypass it, and **L0** otherwise, with the reason
(`nova target list`). At L0, somebody with write access can still merge past Nova; Nova records
that as unverified or outside work. Nova never changes your branch protection.

## Web UI

`nova serve` also serves a UI at `http://127.0.0.1:7477`: what is waiting for you, workspaces,
projects, tasks and reports. It works on a phone and a desktop, follows your light or dark
setting, and can be added to the home screen as an app.

The UI is for reading; **a decision starts in your terminal.** While a command such as
`nova task approve` waits for the digest, its form is also open in the UI under "needs your
decision" for ten minutes, and you can finish it there with your passphrase instead. The UI has
no way to start a decision, and no merge button. Every owner decision asks for the passphrase —
the terminal asks for it after the digest — and with none set they are all refused, so set it
first:

```sh
nova passphrase set
```

A wrong passphrase records nothing, leaves the decision open, and counts toward one lockout
shared by the terminal and the UI: five wrong ones refuse both for ten minutes. A forgotten
passphrase is reset from a terminal, which is the one decision that does not ask for it:
`nova passphrase reset`.

### From your phone or another machine

The UI listens on `127.0.0.1` only. Put a proxy on the same machine in front of it and tell Nova
the address you use:

```sh
tailscale serve --bg --https=7477 http://127.0.0.1:7477
nova serve --allow-origin https://<machine>.<tailnet>.ts.net:7477
```

`--allow-origin` takes a bare `http` or `https` origin, no path and no wildcard, and can be
repeated. A decision started in a terminal can be finished from there with the same passphrase;
to start one remotely, run the command over SSH. Reading the UI needs no passphrase, so anyone
who can reach the proxy can read it: keep it on a private network and never expose it to the
public internet.

## Run it as a service

```sh
mkdir -p ~/.config/systemd/user
nova service unit > ~/.config/systemd/user/nova.service
```

Stop a `nova serve` you started by hand first; only one can run. Open the file and uncomment the `SSH_AUTH_SOCK` line that matches your SSH agent, add
`--allow-origin` to `ExecStart` if you use it, then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now nova
```

## Commands

| Command | Does |
|---|---|
| `serve`, `service`, `status` | Run the service and see its health |
| `workspace`, `project`, `repo` | Register what Nova works on |
| `init`, `config`, `spec` | Write and approve configuration and requirements |
| `task`, `pr` | Create and follow tasks and managed pull requests |
| `decisions`, `waiver`, `outside`, `target`, `passphrase` | What only you decide |
| `report`, `coverage`, `audit`, `restore` | Evidence and its integrity |
| `mcp`, `skill` | Connect a coding agent |

`nova <command> --help` lists the flags; `--json` gives one machine-readable envelope.

Exit codes: `0` ok, `1` internal error, `2` usage, `3` not found, `4` refused, `5` service not
running or already running, `6` owner decision refused.

## Security

Read this before you register a repo.

- **Checks are not sandboxed.** They run as your user, on code an agent wrote. From the
  service's environment a check gets only `PATH`, `HOME`, `LANG`, `TMPDIR`, Nova's own `NOVA_*`
  variables and the names it lists in `env`, but it can read whatever your user can read.
- **Owner decisions start in your terminal.** You type a digest back there, or finish on that
  decision's form in the web UI with your passphrase. MCP offers no owner decision. This stops
  an agent taking a shortcut; it is not a boundary against a hostile process running as your
  user.
- **Credentials stay where they are.** Nova reads tokens through `gh` when it needs them and
  never writes them to its database or logs.

## Data, backup and upgrade

State lives in `$NOVA_HOME`, by default `$XDG_DATA_HOME/nova` (usually `~/.local/share/nova`).

- **Back up:** stop the service and copy that folder.
- **Restore:** copy it back, start the service, run `nova restore record`, then `nova audit`.
- **Upgrade:** back up, `npm install -g @zlnew/nova@latest`, restart the service, and run
  `nova skill install` again.

## Development

From a source checkout:

```sh
npm install
npm run typecheck
npm test
npm run build
```

TypeScript runs directly through Node's type stripping, so imports name the `.ts` file and only
erasable syntax is allowed. `node bin/nova.js` works without a build. Branches:
`feature/*` → `develop` → `main`. [docs/internals.md](docs/internals.md) describes the behaviour
in detail.

## License

[MIT](LICENSE)
