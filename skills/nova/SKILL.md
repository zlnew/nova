---
name: nova
description: Work a Nova task from claim to submission. Pick ready work, claim it, read the context package, record notes, submit a commit, and read the status back with the `nova` CLI or its MCP tools. Nova verifies, and Nova or the owner merges.
license: MIT
compatibility: "Requires the nova CLI on PATH and a running `nova serve`"
metadata:
  version: "1.0.0"
  author: "zlnew"
---

# Nova

Nova is the local control plane that keeps the specifications, the tasks, the verification
evidence and the merges for a coding agent. It is one process, `nova serve`, holding a SQLite
database in `$NOVA_HOME`; the `nova` binary and `nova mcp` are thin clients that talk to it over
a Unix socket. When no service runs, every command exits `5` and changes nothing.

## The one rule

**Do not push and do not merge.** Do not run `git push`, do not open, edit, approve or merge a
pull request, and do not touch a branch's protection. Nova pushes a submitted commit to its own
task branch and opens the pull request; the merge is Nova's or the owner's, according to
`nova.yaml`. An agent that pushes or merges does work no evidence covers.

The rest of that same rule, as every context package states it: *Do not push or merge. Allowed
paths are checked after submission.* Stay inside the task's allowed paths, do not edit the spec
files, and do not weaken a test to make a gate pass.

## The agent loop

Six steps, in order. Claim before you read; submit before you report.

| Step | MCP tool | CLI | Why |
|---|---|---|---|
| 1. Pick | `nova_ready` | `nova task list --ready --json` | Tasks in READY or CHANGES_REQUESTED with their requirement ids and target |
| 2. Claim | `nova_claim` | `nova task claim <key> --agent <label>` | Grants a lease; prints `lease_id` and the package |
| 3. Read | `nova_context` | `nova task context <key> --lease <id>` | Objective, requirements and their ACs, profile checks, allowed paths, rules, last failure |
| 4. Record | `nova_note` | `nova task note <key> --lease <id> "<text>"` | Durable progress trail for the next holder; notes survive a release |
| 5. Submit | `nova_submit` | `nova task submit <key> --lease <id> --commit <sha> [--summary <text>]` | Ends the lease, sets SUBMITTED, queues verification, returns at once |
| 6. Read back | `nova_status` | `nova task show <key> --json` | State, PR URL, the last failure per gate, failures used |

`nova_release <key> <lease_id>` / `nova task release <key> --lease <id>` gives the task back
without submitting, and returns it to the state it had before the claim.

A submission is not a merge. After `nova_submit`, poll `nova_status`: verification runs in the
background, and the answer is the evidence, not your summary. When the state is
CHANGES_REQUESTED, fix what the last failure names and submit again; the third failure blocks
the task until the owner unblocks it.

## What an agent may do

- Read: `nova status`, `nova task list`, `nova task show`, `nova decisions`,
  `nova config show`.
- Work one task under a lease: claim, context, note, submit, release.
- Propose a task: `nova_propose` (`nova task create` for an agent that holds a terminal).

Owner decisions are refused to agents over MCP (exit `6`) and need the owner's terminal:
`nova spec approve`, `nova config approve`, `nova task approve`, `nova task review`,
`nova waiver grant`, `nova waiver revoke`, `nova outside ack`, `nova target pause`,
`nova target resume`, `nova pr open` and `nova pr adopt` when the rule names Nova,
`nova passphrase reset`, `nova restore record`. Never run them for the owner, and never type a
digest you were given in chat.

Never edit the database, the blobs or the event chain, and never post a `nova/verify` status.
The service is the only writer of its state.

## Output and exit codes

- Pass `--json` in a script or an MCP harness: one envelope on stdout,
  `{"ok":true,"data":…}`, or one error envelope on stderr,
  `{"ok":false,"error":{"code","message","hint"}}`. Nothing else is printed.
- Exit codes: `0` ok, `1` internal error, `2` usage error (unknown command or flag, missing
  argument), `3` not found, `4` refused (invalid input, wrong state, lost lease, failed gate),
  `5` the service is not running or already running, `6` an owner decision was refused.
- The `hint` names the next command to run. An envelope that is not `ok` means the transition
  did not happen: read it back, never assume.

## Installing this skill

The guide is one file, shipped in the package and installed by the CLI. Nothing is ever
overwritten silently: a path Nova does not manage makes `install` refuse with exit `4`.

```sh
nova skill install --agent claude     # ~/.agents/skills/nova, linked into ~/.claude/skills/nova
nova skill install --agent pi         # linked into ~/.pi/agent/skills/nova
nova skill install                    # only the harnesses whose config directory already exists
nova skill status --json              # canonical version and each link's health
```

Re-running `install` is a no-op while the installed version already matches the binary, and
`status` reports `version_match: false` when it does not.

## The service

One service per machine, in the foreground under a supervisor:

```sh
nova service unit > ~/.config/systemd/user/nova.service    # the unit, printed for the owner
systemctl --user daemon-reload && systemctl --user enable --now nova
nova status                                                # settles it: repos, accounts, trust
```

The unit holds no secret, only the command line and the `PATH` that reaches the same Node.
Credentials stay where they already are: the owner's SSH keys and `gh` login.

## MCP

`nova mcp` serves eight agent tools over stdio: `nova_ready`, `nova_claim`, `nova_context`,
`nova_note`, `nova_submit`, `nova_release`, `nova_status`, `nova_propose`. Every one returns
within 10 seconds and none waits for verification. Installation and owner decisions are CLI
only, never MCP tools.

Point a harness at it where it keeps its MCP servers:

```json
{ "mcpServers": { "nova": { "command": "nova", "args": ["mcp"] } } }
```

## Read state before you report it

The database is the truth. If a command did not return `ok: true`, the transition did not
happen. Read the task back with `nova task show <key> --json` before you tell anyone what it
says, and report the state and the evidence you were given, never the state you expected.
