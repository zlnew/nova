/**
 * Submitting a commit for verification.
 *
 * A submission names the task, the lease its holder was given and one commit id. The commit is
 * fetched into the service's bare clone from the owner's working copy — which is the only place
 * an agent's work exists — and must turn out to be a commit the clone now holds. Anything else
 * is refused with nothing written: not a ref name, not a short id, not an id the owner's copy
 * does not have, and not an argument that could be read as a git option.
 *
 * The lease is checked twice: once before the fetch, so a caller that lost the task is told so
 * at once, and again inside the transaction that records the submission, because a release, a
 * fresh claim or a lease running out can happen while the fetch runs. The second check reads
 * the clock again rather than the one the first read, so a lease that expired during the fetch
 * is refused like one that was released. Only the second check decides, and a lease that is no
 * longer held writes nothing — not a submission, not a run, not a task state.
 *
 * Everything that follows the fetch is one transaction: the pull request row, the submission,
 * the end of the lease, the task's move to SUBMITTED and the run that is queued for it. A
 * caller that gave up before the write leaves no half-made submission behind. The call returns
 * as soon as that transaction commits; verification runs later, in the service's workers.
 */
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import { conflictError, refusedError } from '../core/errors.ts';
import { faultPoint } from '../core/fault.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { ensureBareClone, fetchSubmission, isShallowCopy } from '../runner/clone.ts';
import { cloneLocks, type CloneLocks } from '../runner/lock.ts';
import { bareClonePath } from '../runner/paths.ts';
import { enqueueRun, findManagedPr, prOf, type ManagedPrRow } from '../runner/queue.ts';
import type { StateLayout } from '../service/home.ts';
import type { DatabaseSync } from 'node:sqlite';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import { clearLease, requireHeldLease } from './leases.ts';
import { transition } from './states.ts';
import type { TaskRow } from './store.ts';

/** The longest submission summary the service records. */
export const MAX_SUBMISSION_SUMMARY = 4000;

/** A full object id: a sha1 or a sha256, and nothing that could name a ref or an option. */
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Control characters a summary may not hold; a newline and a tab are text, the rest is not. */
const SUMMARY_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** How a git call that reads the owner's working copy runs. */
export interface SubmitGit {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SubmitInput {
  readonly key: string;
  readonly lease_id: string;
  /** The commit the caller wants verified, as it typed it. */
  readonly commit: string;
  readonly summary?: string | undefined;
  /** `terminal` or `mcp`, as the transition records it. */
  readonly route: string;
  /** The instant the call started, which the first lease check reads; a test fixes it. */
  readonly now?: Date | undefined;
  /** The clock the transaction reads again; defaults to the system clock. */
  readonly clock?: (() => Date) | undefined;
  readonly env: DecisionEnv;
  readonly layout: StateLayout;
  readonly git: SubmitGit;
  readonly locks?: CloneLocks | undefined;
  /** Epoch ms after which the caller has given up; absent when it named none. */
  readonly deadline?: number | undefined;
}

export interface Submitted {
  readonly state: 'SUBMITTED';
}

/**
 * The commit id a submission names, or a refusal.
 *
 * Only a full object id is accepted. A short id is ambiguous, a ref name is something else the
 * caller meant to say, and a value that starts with `-` would be an option to git; refusing all
 * three here means the fetch below only ever receives hex.
 */
function commitOf(value: string): string {
  const commit = value.trim().toLowerCase();
  if (!FULL_COMMIT.test(commit)) {
    throw refusedError(
      'A submission names one full commit id: 40 or 64 hexadecimal characters.',
      'Pass the id git printed for the commit, not a ref name, a short id or a branch.',
    );
  }
  return commit;
}

/** The summary a submission carries, bounded and free of control characters. */
function summaryOf(value: string | undefined): string | null {
  if (value === undefined) return null;
  const summary = value.trim();
  if (summary === '') return null;
  if (summary.length > MAX_SUBMISSION_SUMMARY) {
    throw refusedError(
      `A submission summary is at most ${String(MAX_SUBMISSION_SUMMARY)} characters; that one is ${String(summary.length)}.`,
      'Write what fits in the summary, and leave the rest for the report.',
    );
  }
  if (SUMMARY_CONTROL.test(summary)) {
    throw refusedError('A submission summary may not hold control characters.', 'Write plain text, with newlines between paragraphs.');
  }
  return summary;
}

/**
 * Refuses to go on once the caller's deadline has passed.
 *
 * The fetch can take as long as the owner's copy needs; a submission written after the caller
 * was told it failed is one nobody would see, so the service stops instead of finishing.
 */
function assertBeforeDeadline(deadline: number | undefined): void {
  if (deadline === undefined || Date.now() <= deadline) return;
  throw refusedError(
    'The request ran out of time before the submission was written, so nothing was written.',
    'Call again; the lease is still yours and a slow fetch leaves no half-made submission behind.',
  );
}

/** The repo a task's commits live in, as the clone layer needs it. */
function repoOf(db: DatabaseSync, task: TaskRow): { id: string; local_path: string; remote_url: string } {
  const row = db.prepare('SELECT id, local_path, remote_url FROM repos WHERE id = ?').get(task.repo_id);
  if (row === undefined) {
    throw refusedError(
      `Task ${task.key} points at a repo that is no longer registered.`,
      'Register the repo again before submitting to it.',
    );
  }
  const record = row as Record<string, unknown>;
  return { id: String(record['id']), local_path: String(record['local_path']), remote_url: String(record['remote_url']) };
}

/** The pull request a task's submission belongs to, created on the first submission. */
function prFor(
  db: DatabaseSync,
  task: TaskRow,
  rule: { rule_index: number; merger: string; profile: string; method: string | null },
  head: string,
  now: Date,
): ManagedPrRow {
  const existing = db
    .prepare('SELECT * FROM managed_prs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(task.id);
  const at = now.toISOString();

  if (existing !== undefined) {
    const pr = prOf(existing as Record<string, unknown>);
    db.prepare(
      `UPDATE managed_prs SET source = ?, target = ?, rule_index = ?, merger = ?, profile = ?, method = ?,
                             state = 'queued', head_sha = ? WHERE id = ?`,
    ).run(task.source, task.target, rule.rule_index, rule.merger, rule.profile, rule.method ?? '', head, pr.id);
    const updated = findManagedPr(db, pr.id) as ManagedPrRow;
    return updated;
  }

  const id = ulid(now.getTime());
  db.prepare(
    `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                              state, head_sha, adopted, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?)`,
  ).run(
    id,
    task.repo_id,
    task.source,
    task.target,
    task.id,
    rule.rule_index,
    rule.merger,
    rule.profile,
    rule.method ?? '',
    head,
    at,
  );
  return findManagedPr(db, id) as ManagedPrRow;
}

/**
 * Records one submission and queues its run.
 *
 * The fetch happens outside the transaction, so a slow owner copy never holds the database; the
 * lease is read again inside it, and what the submission records commits together. The run is
 * queued after that commit, not inside it: a submission whose run is missing is a state the next
 * start settles by queueing the run, and a submission and a run written in one transaction would
 * be a state a crash could never leave.
 */
export async function submitTask(db: DatabaseSync, input: SubmitInput): Promise<Submitted> {
  // Read again inside the transaction: the fetch can outlast the lease (see below).
  const clock = (): Date => input.clock?.() ?? input.now ?? new Date();
  const now = clock();
  const leaseId = input.lease_id.trim();
  const commit = commitOf(input.commit);
  const summary = summaryOf(input.summary);

  // A caller that has lost the task is told before anything reaches the owner's copy, and a
  // caller that has already given up is answered before any work starts.
  const task = requireHeldLease(db, input.key, leaseId, now);
  assertBeforeDeadline(input.deadline);
  const repo = repoOf(db, task);
  const locks = input.locks ?? cloneLocks;
  const clone = bareClonePath(input.layout.clones, repo.id);

  await locks.withClone(clone, async () => {
    const shallow = await isShallowCopy({
      localPath: repo.local_path,
      env: input.git.env,
      ...(input.git.timeoutMs === undefined ? {} : { timeoutMs: input.git.timeoutMs }),
      ...(input.git.signal === undefined ? {} : { signal: input.git.signal }),
    });
    if (shallow) {
      throw refusedError(
        `The working copy ${repo.local_path} is a shallow clone, so its history cannot be compared with the target.`,
        'Complete it with "git fetch --unshallow" in that copy, then submit the same commit again.',
      );
    }

    // A submission must not need the remote: the clone is seeded from the owner's working copy,
    // and the run that follows fetches the target itself.
    await ensureBareClone({
      clonesDir: input.layout.clones,
      repoId: repo.id,
      remoteUrl: repo.remote_url,
      localPath: repo.local_path,
      seed: 'local',
      env: input.git.env,
      ...(input.git.timeoutMs === undefined ? {} : { timeoutMs: input.git.timeoutMs }),
      ...(input.git.signal === undefined ? {} : { signal: input.git.signal }),
    });
    const fetched = await fetchSubmission({
      clone,
      localPath: repo.local_path,
      commit,
      env: input.git.env,
      ...(input.git.timeoutMs === undefined ? {} : { timeoutMs: input.git.timeoutMs }),
      ...(input.git.signal === undefined ? {} : { signal: input.git.signal }),
    });
    if (!fetched.fetched) {
      throw refusedError(
        `The commit ${commit} cannot be reached from ${repo.local_path}: ${fetched.cause}.`,
        'Commit the work in the clone the repo was registered with, then submit a commit id it holds.',
      );
    }
  });

  assertBeforeDeadline(input.deadline);

  // The run is queued in a second transaction, after this one commits: a submission that is
  // recorded and whose run is missing is a state recovery settles, and a record and a run
  // written together would be a state a crash could never leave.
  const toQueue: Array<{ readonly prId: string; readonly digest: string; readonly at: Date }> = [];

  withTx(db, (tx) => {
    // The fetch is where a release, a fresh claim or the end of the lease slips in, so the
    // holder is proven again inside the transaction that would record the submission, against
    // the clock as it is now and not as it was before the fetch.
    const at = clock();
    const held = requireHeldLease(tx, input.key, leaseId, at);
    assertBeforeDeadline(input.deadline);

    const approved = approvedConfig(tx, input.env, held.repo_id);
    if (approved === undefined) {
      throw refusedError(
        `No nova.yaml version is approved for the repo of task ${held.key}.`,
        'Approve one in your terminal with "nova config approve", then claim the task again.',
      );
    }
    const rule = matchRule(approved.config, held.source, held.target);
    const pr = prFor(tx, held, rule, commit, at);
    tx.prepare('UPDATE tasks SET pr_id = ? WHERE id = ?').run(pr.id, held.id);

    tx.prepare('INSERT INTO submissions (id, task_id, commit_sha, summary, agent, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      ulid(at.getTime()),
      held.id,
      commit,
      summary,
      held.lease_holder ?? 'agent',
      at.toISOString(),
    );

    const outcome = transition(tx, {
      key: held.key,
      to: 'SUBMITTED',
      by: 'agent',
      actor: `agent:${held.lease_holder ?? 'agent'}`,
      route: input.route,
      now: at,
      // The lease id is the holder's proof: the event says which commit was submitted, never
      // which id it was told.
      data: { commit, agent: held.lease_holder, summary },
      apply: (inner, current) => clearLease(inner, current, leaseId),
    });
    if (outcome.task.state !== 'SUBMITTED') {
      throw conflictError(
        `Task ${held.key} did not stay submitted.`,
        'Read it again with "nova task show" and submit once more.',
      );
    }
    toQueue.push({ prId: pr.id, digest: approved.version.digest, at });
  });

  // The submission is recorded and its task waits for a run that is not queued yet: a stop here
  // is row 8 of the recovery table, and the next start queues exactly one run for it.
  faultPoint('K08');

  const next = toQueue[0];
  if (next !== undefined) enqueueRun(db, { pr_id: next.prId, head: commit, config_digest: next.digest, now: next.at });

  return { state: 'SUBMITTED' };
}
