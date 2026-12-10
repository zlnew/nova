import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { commitDecision, prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { publishOutcome, publishSubmission } from '../../src/publish/publish.ts';
import { findRun, type RunRow } from '../../src/runner/queue.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { taskReviewKind } from '../../src/tasks/kind.ts';
import { TASK_REVIEW_KIND } from '../../src/tasks/names.ts';
import type { StatusRecord } from '../fake/state.ts';
import { publishBox, type PublishBox, type SubmittedWork } from '../publish/helpers.ts';
import { commitIn } from '../submit/helpers.ts';
import type { TaskSandbox } from '../tasks/helpers.ts';

export const VERIFY_CONTEXT = 'nova/verify';

/** The requirement ids the tasks these tests create cite: the specs their evidence is about. */
export const CITED = ['FR-101'];

/** A repo whose approved profile asks the owner to look at a passing change. */
export async function reviewBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.box.approveConfig({
    checks: { unit: { run: 'test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: true, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
  box.trust('main', 'L1');
  return box;
}

/** A repo that verifies a passing change without asking the owner. */
export async function verifyingBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.trust('main', 'L1');
  return box;
}

/** One submitted change with its pull request opened and its run settled to the state named. */
export async function settledRun(
  box: PublishBox,
  expected: string,
  options: { readonly files?: Record<string, string> | undefined } = {},
): Promise<SubmittedWork> {
  const work = await box.work(options.files === undefined ? {} : { files: options.files });
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  const verified = await box.verify(work.claimed);
  assert.equal(
    verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
    expected,
    JSON.stringify(verified.finished),
  );
  return work;
}

/** A passing change whose pull request is open and verified, with nothing merged in yet. */
export function passingRun(box: PublishBox): Promise<SubmittedWork> {
  return settledRun(box, 'verified');
}

/** The disclosure step of one run, as the worker and the poll cycle both run it. */
export async function disclosed(box: PublishBox, work: SubmittedWork): Promise<void> {
  const settled = await publishOutcome(box.deps(), work.claimed);
  assert.equal(settled.kind, 'status', JSON.stringify(settled));
}

/**
 * Moves the target: commits on `main` in the owner's copy and pushes it to the remote.
 *
 * A run queued after this one merges the new tip into the head, which is what makes the evidence
 * an earlier run wrote stale.
 */
export function targetCommit(
  box: PublishBox,
  files: Record<string, string> = { 'target.txt': 'work on the target\n' },
  message = 'work on the target',
): string {
  box.git(['fetch', '--quiet', 'origin']);
  box.git(['checkout', '--quiet', '-B', 'main', 'origin/main']);
  const commit = commitIn(box.box, files, message);
  box.git(['push', '--quiet', 'origin', 'main']);
  box.sync();
  return commit;
}

/**
 * Puts a commit nobody in Nova made on a branch, by force: the branch moving under a run.
 */
export function foreignCommit(
  box: PublishBox,
  branch: string,
  files: Record<string, string> = { 'other.txt': 'somebody else\n' },
): string {
  box.git(['fetch', '--quiet', 'origin']);
  box.git(['checkout', '--quiet', '-B', 'main', 'origin/main']);
  const commit = commitIn(box.box, files, 'work by somebody else');
  box.git(['push', '--quiet', '--force', 'origin', `${commit}:refs/heads/${branch}`]);
  box.sync();
  return commit;
}

/**
 * Installs a `pre-receive` hook in the bare remote every push of this repo goes through.
 *
 * It is how a test makes the remote itself answer: refuse the push, or hold it open long enough
 * for something else to happen while it is in flight.
 */
export function remoteHook(box: PublishBox, script: string): void {
  const hooks = join(box.box.remotes, 'app.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'pre-receive'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

/**
 * Takes the bare remote away, so every call to it finds no repository, and answers the undo.
 *
 * This is what a host that is not there looks like from git: a call that never got an answer,
 * rather than a refusal anything could be concluded from.
 */
export function hideRemote(box: PublishBox): () => void {
  const from = join(box.box.remotes, 'app.git');
  const to = `${from}.hidden`;
  renameSync(from, to);
  return () => renameSync(to, from);
}

/** The path a hook writes when it has the push in its hands. */
export function pushMarker(box: PublishBox): string {
  return join(box.box.root, 'push-in-flight');
}

/** The tip one branch holds on the bare remote, as git sees it. */
export function remoteTip(box: PublishBox, branch: string): string {
  return execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-parse', `refs/heads/${branch}`], {
    encoding: 'utf8',
    env: box.box.git.env,
  }).trim();
}

/** A commit's parents, in the order git holds them. */
export function parentsOf(box: PublishBox, commit: string): string[] {
  const line = execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-list', '--parents', '-n', '1', commit], {
    encoding: 'utf8',
    env: box.box.git.env,
  }).trim();
  return line.split(/\s+/).slice(1);
}

/** The `nova/verify` statuses the fake GitHub holds for one commit, oldest first. */
export function verifyStatuses(box: PublishBox, sha: string): StatusRecord[] {
  return (box.repo.statuses.get(sha) ?? []).filter((status) => status.context === VERIFY_CONTEXT);
}

/** Every `nova/verify` status the fake GitHub holds, whatever commit it is on. */
export function allVerifyStatuses(box: PublishBox): StatusRecord[] {
  const all: StatusRecord[] = [];
  for (const statuses of box.repo.statuses.values()) {
    for (const status of statuses) if (status.context === VERIFY_CONTEXT) all.push(status);
  }
  return all;
}

/** The newest `nova/verify` status one commit carries, or undefined. */
export function newestStatus(box: PublishBox, sha: string): StatusRecord | undefined {
  const statuses = verifyStatuses(box, sha);
  return statuses[statuses.length - 1];
}

/** The stored pull request row of one task. */
export function prRow(db: DatabaseSync, taskId: string): Record<string, unknown> {
  const row = db.prepare('SELECT * FROM managed_prs WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
  assert.ok(row !== undefined, `no pull request row for task ${taskId}`);
  return row;
}

/** The stored pull request row as the currency check names it. */
export function currencyPr(db: DatabaseSync, taskId: string): { id: string; repo_id: string; head_sha: string | null } {
  const row = prRow(db, taskId);
  return {
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    head_sha: row['head_sha'] === null || row['head_sha'] === undefined ? null : String(row['head_sha']),
  };
}

/** One run row as the modules read it. */
export function runRow(db: DatabaseSync, runId: string): RunRow {
  const row = findRun(db, runId);
  assert.ok(row !== undefined, `no run ${runId}`);
  return row;
}

/** The decision kinds an owner review goes through. */
export function reviewKinds(): DecisionKinds {
  return createDecisionKinds([taskReviewKind]);
}

/** Prepares a review, as `nova task review` does before the owner is asked. */
export function prepareReview(box: PublishBox, key: string, input: Record<string, unknown>): PreparedChallenge {
  return prepareDecision(
    reviewKinds(),
    box.db,
    { kind: TASK_REVIEW_KIND, subject: key, input, now: new Date(box.clock.now()) },
    box.box.env,
  );
}

/** Commits a prepared review in the terminal route, as the owner's terminal does. */
export function commitReview(box: PublishBox, prepared: PreparedChallenge, note?: string) {
  return commitDecision(
    reviewKinds(),
    box.db,
    {
      challenge_id: prepared.challenge_id,
      route: 'terminal',
      typed: prepared.digest,
      ...(note === undefined ? {} : { note }),
      now: new Date(box.clock.now()),
    },
    box.box.env,
  );
}

/** Approves a spec file holding exactly this text, as an approval of a new version does. */
export function approveSpecText(box: TaskSandbox, path: string, text: string): void {
  box.write(path, text);
  const prepared = prepareDecision(
    box.kinds,
    box.db,
    { kind: SPEC_APPROVE_KIND, subject: box.repoId, input: { path }, now: box.now },
    box.env,
  );
  commitDecision(
    box.kinds,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: box.now },
    box.env,
  );
}
