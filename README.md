# Nova

A local control plane and system of record for coding agents: specifications, tasks,
verification, evidence and merges are kept by Nova, not by an agent's chat.

Status: in progress. The storage core, the service skeleton, the repo registry, config and
spec approval, tasks and the web UI's decision page run: `nova serve` holds the state
directory, `nova status` answers over its Unix socket, workspaces, projects and repos can be
registered, each checked for GitHub access, a repo's `nova.yaml` binds once the owner approves
it, a spec file binds once they approve that too, each merge target's protection is read from
GitHub and shown with its trust level, and a task is created, checked and moved through its
states, claimed under a lease with a context package, noted and given back, and the same work is
offered to an agent harness over MCP. A submitted commit is fetched into the service's clone,
queued, judged by a verification worker — a fresh checkout of the head, the merge result, the
profile's checks — and recorded as evidence that cannot change afterwards. The remaining gates,
statuses, pushes and merges arrive next.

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

### The web UI from another device

The UI listens on `127.0.0.1` only, and answers a request only when its `Host` is that address.
To reach it from a phone or another machine, put a proxy on the same machine in front of it and
tell Nova which address you use, once per origin:

```sh
tailscale serve --bg --https=7477 http://127.0.0.1:7477     # the proxy, on your tailnet only
nova serve --allow-origin https://<machine>.<tailnet>.ts.net:7477
```

`--allow-origin` takes a bare `http` or `https` origin (no path, no wildcard) and can be given
more than once. Nova then answers that host and takes a decision whose `Origin` is that origin,
with the same token and passphrase as at the machine itself (`nova passphrase` sets it first).
Nothing else is widened: the bind stays `127.0.0.1`, and `nova status` lists the origins.

Exit codes: `0` ok, `1` internal error, `2` usage, `3` not found, `4` refused, `5` service
not running or already running, `6` owner decision refused.

## Register a workspace

A workspace is one folder you keep projects in. A project belongs to one workspace and
gathers repos; a repo is your local clone with a GitHub `origin`. An SSH alias for
github.com works, because `ssh -G` decides where a host really goes. Registration writes
through the running service, and every change is recorded with its event.

```sh
node bin/nova.js workspace add ~/src/personal --name personal
node bin/nova.js project add app --workspace personal
node bin/nova.js repo add ~/src/personal/app --project app --account octocat
node bin/nova.js repo show        # inside the clone: its repo, project and workspace
node bin/nova.js init             # a starter nova.yaml in the current repo; exit 4 if one exists
```

A repo without a GitHub `origin` is refused, and a workspace holding projects cannot be
removed.

## `nova.yaml`

A repo's runs, gates and merges come from one file at the top of the clone, and only from a
version of it the owner has approved. Nothing about branches, checks or profiles is built
in: a branch name means what the file's rules say, and an empty `rules: []` means Nova
merges nothing and every PR is the owner's to merge.

```sh
node bin/nova.js config diff      # the working copy against the approved version
node bin/nova.js config show      # the bytes that bind now
node bin/nova.js config approve   # an owner decision, in your terminal
```

`approve` prints the diff, the whole ordered rule list with its merger, profile and method,
the GitHub account the repo runs as, and the git identity; then it asks for the digest it
printed. It refuses without a terminal and under `--json`, because an envelope cannot show
the decision or read the digest back. An approved version binds at once for every PR of the
repo, and the previous version is superseded. Editing the file afterwards is a draft:
`config show` and every run keep using the approved bytes until you approve again.

A file that cannot be applied is refused as a whole, naming each problem with its line: an
unknown key, an unknown profile or check name, a duplicate check name, a rule that names
Nova without a method, or a value outside its range. `poll_seconds` accepts 15 to 900,
`lease_hours` 1 to 72, `waiver_days` 1 to 90.

`nova init` writes the smallest usable file: no checks, no rules, and one profile with an
empty check list, so nothing verifies and nothing merges until you say what should.

## GitHub access

Registering a repo proves Nova can reach it, without any prompt. Two halves are checked and
both must pass; a failure is refused at registration and prints both, so you see which one
is wrong:

- **git** — `git ls-remote origin` in your clone, with your own SSH key or credential
  helper. Over SSH, GitHub's greeting names the git identity.
- **API** — a token of the repo's account, read through `gh auth token`, must read the
  repo; the account's rights (`admin`, `push`) are what the access check records.

The account is the one `--account` names, or the only github.com account `gh` holds. When
`gh` holds several, Nova refuses rather than guesses, and lists them. The token is kept in
the service's memory, fetched again after a 401, and never written: not to the database, a
log, an event or an error message.

## Merge targets and trust

Every branch an approved rule merges into is a target. Nova reads its protection from
GitHub — classic branch protection and rulesets both — and stores the level with the reason
that decided it:

- **L1** — one source requires `nova/verify`, makes the branch be up to date, and cannot be
  bypassed by the account: classic protection with `strict` and `enforce_admins`, or one
  active ruleset with `strict_required_status_checks_policy` and
  `current_user_can_bypass: "never"`.
- **L0** — anything less, with its reason: `not protected`, `nova/verify not required`,
  `not strict`, `admins bypass`, or `unreadable` and the cause. A protection that cannot be
  read is L0 and never L1, and an account without `admin` cannot read classic protection at
  all, so a target it reads is never L1.

```sh
node bin/nova.js target list    # level and reason per target; reads GitHub first
```

Reading is the only thing Nova does here: there is no call that changes a protection
setting. A repo whose GitHub access failed is not asked at all, and the levels it last read
stand; `nova status` shows those without asking again.

Every repo is checked again at service start, and after `nova repo account` names a new one.

```sh
node bin/nova.js repo show      # account, git identity, rights, access result and cause
node bin/nova.js repo account <id> octocat
node bin/nova.js decisions      # what waits for you, with the cause
```

While either half cannot authenticate, that repo's GitHub actions are paused — no push,
status, pull request or merge — and local work goes on. The repo is listed under
`nova decisions` and in `nova status` with the failing half and its cause, and a token that
works again lifts the pause at the next check.

## Specs

The requirements are the owner's own files. A requirement is a `### <REQ> <title> · <domain>`
heading, and each acceptance criterion is a `- <REQ>.<n> <text> Verify: …` line under it, where
the pointer says how it is proven: `auto`, `manual`, `exit <text>`, `check:<name>` or a test id
`T-<id>`. A front-matter `phase:` or a `## Phase <n>` heading sets the phase, and a heading
without a domain has none.

The files are the ones the approved `nova.yaml` lists under `specs:`:

```yaml
specs: [docs/specs/*.md]      # `*` stops at a folder, `**` crosses one
```

```sh
node bin/nova.js spec list [<path>]            # every requirement and AC, with id, phase, domain and Verify
node bin/nova.js spec diff [<path>]            # working copies against the versions that bind
node bin/nova.js spec show <path> [--digest]   # the approved bytes of any version
node bin/nova.js spec approve <path>           # an owner decision, in your terminal
```

`approve` shows the diff from the previously approved version and asks for the digest it
printed. It refuses a file whose ids another file of the same project already declares, an AC
with no Verify pointer, and a `check:` pointer that names no check of the approved
`nova.yaml` — each problem printed with its line, and nothing recorded.

An approval files the bytes under their sha256, so `spec show --digest` still answers after the
file changed, was removed, or its branch was rewritten. Editing a spec file afterwards is a
draft: it is listed as `draft changes` and nothing about it binds until it is approved.

## Tasks

A task is one unit of work an agent can be handed: a repo, an objective, the requirement ids it
serves (or a maintenance reason instead), the branch it comes from, the branch it merges into,
optionally the tasks that must complete first and the paths it may touch.

```sh
node bin/nova.js task create --objective "add a parser" --req FR-201 --source feature/parser --target develop
node bin/nova.js task create --objective "upgrade deps" --maintenance "security update" --source chore/deps --target develop
node bin/nova.js task list [--state <S>] [--ready] [--project <slug>]
node bin/nova.js task show <key>          # state, branches, and every transition with actor, route and time
node bin/nova.js task approve <key>       # an owner decision, in your terminal
node bin/nova.js task cancel <key>        # an owner decision, in your terminal
```

A task is refused when anything it names is not there — an unknown project, repo or
requirement id, a target branch the remote does not have, an allowed path outside the profile
the repo's first matching rule names — and the refusal names the field. The source branch's tip
is stored as the task's baseline, or nothing when the branch does not exist yet.

Every state change goes through one table: the states are PROPOSED, READY, IN_PROGRESS,
SUBMITTED, VERIFYING, REVIEW, VERIFIED and COMPLETED, with CHANGES_REQUESTED, NEEDS_APPROVAL,
BLOCKED and CANCELLED as exceptions, and a move the table does not hold is refused with
nothing changed. A task citing only approved requirement ids becomes READY as soon as nothing
it depends on is open; a maintenance task waits for your approval; cancelling is yours alone.
Each move is one event, so `task show` is the whole history of how a task got where it is.

### Claim, work, release

An agent takes a task by claiming it. The claim grants one lease — a random id, lasting the
repo's `lease_hours` — and prints the package it works from:

```sh
node bin/nova.js task claim APP-12 --agent claude           # lease id and package
node bin/nova.js task context APP-12 --lease <id>           # the package again; renews the lease
node bin/nova.js task note APP-12 --lease <id> "half done"  # the holder's note; renews too
node bin/nova.js task note APP-12 "a remark from you"       # no lease: the owner's note
node bin/nova.js task submit APP-12 --lease <id> --commit <sha> [--summary <text>]
node bin/nova.js task release APP-12 --lease <id>           # give it back
```

The lease id is the holder's whole proof: a call naming one that is not the task's — another
task's, one already released, one that ran out — is refused and changes nothing. So it is in
the claim's answer and in the context the holder asks for, and nowhere else: `task show`, a
list, a timeline, an event and the log say who holds the task and until when, never the id.
Two claims cannot both land, so exactly one lease exists — also across two connections. A note
without a lease is the owner's, and only the terminal writes one. Releasing, or a lease that
runs out and is swept on the service's own cycle, returns the task to the state the claim took
it from — READY or CHANGES_REQUESTED, never the other — and keeps its notes. The sweep reads
each lease again before it acts, so one renewed or claimed again is never revoked, and a task
it cannot put back is named in the log while the leases after it are still returned.

The package is the task, the full text of each cited requirement and its acceptance criteria at
the approved version, the config digest, the profile with its check names (never their commands
or test files), the allowed paths, the target branch, the latest failure once runs record one,
and the notes. It says an agent must not push or merge and that allowed paths are checked after
submission. Its core is hashed as canonical JSON and stored beside the inputs it was built
from, so the same inputs give the same hash on any harness; notes are outside that hash, and a
note added under the lease is in the next package. A claim is refused when a cited requirement
no longer has an approved version — approve a spec version that declares it again, or cancel
the task and create one that cites what binds — and nothing about the refused claim is written.

A holder may add at most 100 notes to one task, because every package carries all of them; the
refusal names the limit. Your own notes are not limited by that count.

Every move out of IN_PROGRESS is still one transition of the state table: a release and an
expiry each record one event, saying where the task went back to and why.

## MCP

`nova mcp` speaks MCP over stdin and stdout, and a harness such as Claude Code or pi starts it
as a server. It holds no state of its own: every tool makes one call to the running service
with `X-Nova-Client: mcp`, so it needs no database handle and every answer is the service's.
Nothing but the protocol is written to stdout, and the process lives until the harness closes
its input.

```json
{ "mcpServers": { "nova": { "command": "nova", "args": ["mcp"] } } }
```

The server offers exactly eight tools, all of them an agent's work and none of them an owner's:

| Tool | Does |
|---|---|
| `nova_ready` | the tasks an agent may start: key, objective, requirement ids, target |
| `nova_claim` | take a task; answers the lease id and the context package |
| `nova_context` | the package again with the lease, which renews it |
| `nova_note` | add a note with the lease you hold, for the next holder |
| `nova_submit` | submit a commit for verification |
| `nova_release` | give the task back |
| `nova_status` | state, pull request, failures used and the last failed gates |
| `nova_propose` | propose a task through the same validation `task create` uses |

Each result is one text block holding the API envelope — `{ "ok": true, "data": … }` or
`{ "ok": false, "error": { code, message, hint } }` — and a refusal sets `isError`, so an
agent reads why and corrects itself instead of losing the session. An argument can fill the
call's body but never choose a different operation, and a member the tool's schema does not
name is refused rather than ignored.

No approval, cancellation, waiver or other owner decision is made here. A tool name that
spells one — `task.approve`, `task_approve`, `nova_task_approve`, `decision_prepare` — is sent
to the service, which refuses it and records the attempt against the agent route; a name that
is no operation at all is refused before it leaves the server.

Every tool answers within ten seconds. The service bounds a call that reaches a remote, and
the request carries a deadline a second shorter than the client's own timeout: a write that
would land after the caller gave up is refused instead, so a slow remote leaves no task
half-created. With no service running every tool fails with `SERVICE` and writes nothing.

## Verification runner

A run starts from the repo's bare clone under `clones/<repo-id>.git` — created on first use,
with the clone's URL as `origin` and your working copy as `local` — and fetches before it looks
at anything. The head is checked out detached into `runs/<run-id>/wt`. When the head already
contains the target's tip, it is the merge result; otherwise a merge commit is made with the
head first and the tip second, by `Nova <nova@localhost>`, which is the shape GitHub's own
"update branch" gives. A conflict is not a checkout to run in: the run reports every
conflicting path and no check runs. Neither is a head that shares no commit with the target:
that is a verdict about the change rather than a failure of the runner, so the run fails the
merge gate naming it, sends the task back with a change requested, and — because there is no
new run for it — stays put instead of being queued again on every cycle.

The profile's checks then run in their declared order in that checkout, each with its setup and
its command in one timeout. A check gets its declared variables, `PATH`, `HOME`, `LANG`,
`TMPDIR` and the `NOVA_*` names — not the service's environment, so no token is passed on — and
`NOVA_REPORT` names the file it may write. Output is kept bounded, and every non-empty declared
value is replaced by `***` before a byte is stored, even when a value was written in two parts.
Exit 0 is PASS and any other exit is FAIL; a timeout, a command that cannot start — a missing
program included — and a cancellation are INCONCLUSIVE, never a pass. Either way the stop
reaches the check's whole process group, SIGTERM first and SIGKILL ten seconds later, and
nothing a check started in that group outlives it. A process a check puts in a session of its
own — `setsid` — is not reached by that signal: it can outlive the run, and the run then
reports the folder it could not remove instead of leaving it silently; the next start's
recovery removes it once the process is gone. The group itself is written down in the run's
folder when the check starts, so a service that is killed outright — which runs no cleanup at
all — ends that group at the next start, before any run is queued again; a record whose process
is gone, or whose pid now names another process, is dropped without a signal.

Logs and reports are stored as blobs, the evidence is handed over before the cleanup, and the
worktree and `runs/<run-id>` are removed afterwards, whatever happened. What was verified is
read back from the merge commit by its sha — `git -C <clone> show <merge>:nova.yaml` — never
from the checkout, which a check may have changed. A folder a check made read-only is made
writable to empty it, and a link it made is removed without being followed. A stopping service
cancels the run it was on and ends the check's group; a crash leaves one folder per run, which
the next start removes — after ending the check groups still recorded there — once it has
pruned the clone's worktrees.

Git calls made over a checkout read no user or system config and run no hook, no signing key
and no configured filter, because a repository's content must not decide what Nova's own
checkout and merge do. A check can reach the clone from its worktree, so before every phase
Nova puts the clone's config back to what it writes and removes hooks, repository-local
attributes, an alternates file, the pack caches (a commit-graph, a reverse index, a bitmap, the
multi-pack-index), the `shallow` boundary file and every replacement ref it holds, loose or
packed. The same calls are also told to ignore what a file could put in place of an object —
no replacement ref, no graft, no commit-graph, no multi-pack-index — so a write that lands
between the reset and the call changes nothing either.

What a run checks out is proved before it is checked out: its commits, and the files of the
head's, the target's and every common ancestor's trees (a history where each side merged the
other has several), are read back and hashed to the id each is stored under. Files only older
history holds are never read by a run, so they are not proved. A file a check wrote under
another object's name is removed and fetched again; one the remote no longer holds fails the
run by its id, so nothing is judged on content that was not submitted. That proof covers the
objects of a run, not the clone: a check runs as your user and can still damage it (an emptied
object costs a refetch, a corrupted pack is not repaired), and a read of a merge result made
outside a run is a plain git read that trusts the object it finds. Isolation between runs is a
later layer. The calls that reach `origin`, the refetch included, are the owner's: they use
your SSH or credential setup with every prompt turned off.

## Submission and evidence

`task submit` names the lease, one commit id and optionally a summary. The commit id must be a full
object id — 40 or 64 hexadecimal characters — because a short id is ambiguous, a ref name is
something else the caller meant to say, and a value starting with `-` would be an option to
git. The id must also name a commit object itself: an annotated tag's own id is reachable and
git peels a tag to the commit it names, which would record a name that was never the head of
anything, so it is refused like any other id that is not a commit.
Nova fetches that commit into the repo's bare clone from your working copy, so a commit on
no branch at all is reachable and nothing has to be pushed; a commit your copy does not hold is
refused with the task and the lease exactly as they were.
A working copy that is a shallow clone is refused the same way, because its missing history
cannot be compared with the target; complete it with `git fetch --unshallow` and submit again.

A submission takes the repo's clone for one short turn: the local fetch from your working copy
and the rows written after it. A run of the same repo takes its own turns there for the
checkout, while its fetch of `origin` is a turn of its own, so a slow or unreachable remote
delays the runs queued behind it and never a submission.

The lease is proven once before the fetch and again inside the transaction that records the
submission, because a release, a fresh claim — or the lease running out — can happen while the
fetch runs; the transaction reads the clock again for that last one. A submission that names a
lease its caller no longer holds writes nothing: no submission, no run, no state change. The write itself is one transaction — the pull request row, the submission, the end of
the lease, the task's move to SUBMITTED and the run queued for it — and the call returns as
soon as it commits. A caller that gave up before then, measured by the deadline it sent, leaves
nothing half-made behind.

Verification happens afterwards in the service's workers: as many as `--parallel`, one run per
pull request at a time, with a newer head cancelling a run that has not started yet. Taking a
run moves the task to VERIFYING and records the approved config it will use; the checks and
their commands come from the approved `nova.yaml` only, never from the working copy. A queued
run whose approved config cannot be read at all — a damaged blob, a repo row that is gone — is
cancelled and logged instead of stopping the worker that took it, so one damaged pull request
never keeps the others from being judged. A check that fails, times out or cannot start fails
the checks gate, and a merge that conflicts fails with its paths; so does a commit that shares
no history with the target. Either sends the task
back to CHANGES_REQUESTED; a run where every gate passed is VERIFIED, or REVIEW when the
profile asks for the owner's review. A profile with no checks records NOT_RUN and cannot verify
anything.

The evidence of a run is written once, by the service: one row per gate and per check, holding
the command, its exit code, the artifacts it left with their sha256, and the head, target tip,
merge result, spec and config digests it was about. The schema refuses an update or a delete,
and the columns of the run that say what was judged are frozen as soon as its evidence exists.
The rows and the outcome commit together, or not at all: a run whose head, task or approved
config moved while it ran drops its outcome instead of moving a task it no longer describes,
and a run that could not reach a merge result returns its task to SUBMITTED with nothing
recorded, so the next cycle or the next start tries again. A stopping service cancels the run
it is on and puts it back in the queue with no evidence; a run still marked running at the next
start is settled the same way. A run the service cannot finish — its own work throws, or the
write that would record the verdict does — is marked interrupted in a transaction of its own
and its task returns to SUBMITTED, with the problem logged; a store that cannot even record
that leaves the row for the next start's recovery.

### Reports per test

A check that declares `report: junit` or `report: go-test-json` has its report read per test.
The list of results is written to the blob store and the evidence row holds its sha256, as
`[{name, state, acs}]`: the full name, whether the test passed, failed or did not run, and the
acceptance criteria its name links. A name links a criterion when it holds that criterion's id,
or a test id the criterion cites, as a whole token: `FR-101.10` does not link `FR-101.1`, two ids
in one name each link their own, an id on a `describe` reaches its cases, and a Go name keeps its
`/` and `_`. Only a criterion of a requirement the task cites is linked, read from the spec
version the run recorded for each path, and only from a check its Verify pointers allow — `auto`
or a whole-pointer test id from any check, `check:<name>` from that check alone, and a criterion
proven only by a manual step or an exit test from none. A check that names no report keeps
`tests_blob` empty.

The report is written by the code under verification, so it is read as untrusted input: one pass
that never backtracks, at most 8 MB, 2,000 tests and 64 levels of nesting, a name kept to 400
characters for storage and marked when it was cut so no id is linked across the cut, and only the
five predefined entities and numeric references are decoded — a document type declaration defines
nothing. A missing, empty, cut-short or malformed report does not change the check's result,
because its exit code is what decides that; the check's note says the report is incomplete and
why, and no test it did name as passed is stored with criteria, so a criterion proven only by a
test the cut hid never reads as covered. Names and messages taken from a report are masked by the
same declared values as the check's output before anything is stored.

`nova_status` reports the state, the failure count and, when the last run failed, one summary
per failing gate read from that run's evidence. The next claim's package carries the same
`last_failure`, so a new holder starts from what was actually judged.
## State directory

`$NOVA_HOME`, default `${XDG_DATA_HOME:-~/.local/share}/nova`:

| Path | Holds |
|---|---|
| `nova.db` | the database; only the service opens it |
| `nova.sock` | the API socket, mode 0600 |
| `nova.lock` | a small database the running service holds an OS lock on, so a second start exits 5 |
| `log/service.log` | JSON lines, rotated at 10 MB keeping 3 files |
| `blobs/sha256/ab/<hex>` | content-addressed bytes: approved configs and specs, packages, logs, reports |
| `clones/<repo-id>.git` | one bare clone per repo: `origin` is the clone's URL, `local` your working copy |
| `runs/<run-id>/wt`, `out` | one run's checkout and check outputs; removed once its evidence is stored |

A test build reads `NOVA_GITHUB_API` only when `NOVA_TEST=1`, and then only a loopback URL, so
the suite never calls GitHub itself.

The directory is created 0700 and the socket is set 0600. A service refuses to start when
the directory or a socket path left by an earlier run is looser than that, because a state
directory that was open may already have leaked; a socket path with the right mode that
nobody answers on is removed and replaced. The lock is released by the kernel when the
process ends, however it ends, so a crash never leaves anything that blocks the next start.
