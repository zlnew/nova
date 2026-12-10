import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { judgedAfterMerge, landingWiringOf } from '../../src/landing/landing.ts';
import { pollCycle, type PollReport } from '../../src/poller/cycle.ts';
import { createGitHubApi } from '../../src/publish/client.ts';
import { latestDoneRun } from '../../src/runner/current.ts';
import type { TaskRow } from '../../src/tasks/store.ts';
import type { MergeMethod } from '../../src/config/model.ts';
import { mergingBox, verifiedWork } from '../merge/helpers.ts';
import type { PublishBox, SubmittedWork } from '../publish/helpers.ts';
import { prRow } from '../stale/helpers.ts';

export { judgedAfterMerge, mergingBox, verifiedWork };

/** The GitHub api one box's repository is called through, as the owner's own client. */
export function apiOf(box: PublishBox): ReturnType<typeof createGitHubApi> {
  return createGitHubApi({
    env: box.env,
    accounts: box.accounts,
    account: 'octocat',
    repo: { owner: 'acme', name: 'app' },
    limiter: box.limiter,
    clock: box.clock,
  });
}

/** One cycle of the service's poll, with the landing recognition it runs. */
export function pollOf(box: PublishBox): Promise<PollReport> {
  const deps = box.deps();
  return pollCycle(deps, landingWiringOf(deps));
}

/** The commit the newest finished run of one task published. */
export function publishedOf(box: PublishBox, work: SubmittedWork): string {
  const pr = prRow(box.db, work.task.id);
  const run = latestDoneRun(box.db, String(pr['id']));
  assert.ok(run !== undefined, `no finished run for ${work.task.key}`);
  return run.published ?? run.head;
}

/** The pull request number of one task's work, as the fake GitHub holds it. */
export function numberFor(box: PublishBox, work: SubmittedWork): number {
  const pr = prRow(box.db, work.task.id);
  const number = pr['number'];
  assert.equal(typeof number, 'number', `no pull request number for ${work.task.key}`);
  return Number(number);
}

/**
 * Merges one pull request on GitHub, as the owner does it there.
 *
 * The call names the commit the run published, as the owner's click does, so a head that moved
 * under it is refused rather than merged.
 */
export async function ownerMerge(
  box: PublishBox,
  work: SubmittedWork,
  method: MergeMethod = 'squash',
): Promise<string> {
  const answer = await apiOf(box).mergePull(numberFor(box, work), {
    sha: publishedOf(box, work),
    merge_method: method,
  });
  assert.equal(answer.ok && !answer.notModified, true, JSON.stringify(answer));
  return answer.ok && !answer.notModified ? answer.body.sha : '';
}

/** One landing row, as the store holds it. */
export function landingRow(db: DatabaseSync, work: SubmittedWork): Record<string, unknown> {
  const pr = prRow(db, work.task.id);
  const row = db.prepare('SELECT * FROM landings WHERE pr_id = ?').get(String(pr['id'])) as
    | Record<string, unknown>
    | undefined;
  assert.ok(row !== undefined, `no landing recognised for ${work.task.key}`);
  return row;
}

/** Every landing the store recorded, oldest first. */
export function landingRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM landings ORDER BY created_at, pr_id').all() as Array<Record<string, unknown>>;
}

/** The task as it stands. */
export function taskOf(box: PublishBox, work: SubmittedWork): TaskRow & { readonly landing: 'verified' | 'unverified' | null } {
  const row = box.db.prepare('SELECT * FROM tasks WHERE key = ?').get(work.task.key) as Record<string, unknown> | undefined;
  assert.ok(row !== undefined, `no task ${work.task.key}`);
  return {
    ...(row as unknown as TaskRow),
    landing: (row['landing'] === null || row['landing'] === undefined
      ? null
      : String(row['landing'])) as 'verified' | 'unverified',
    state: String(row['state']) as TaskRow['state'],
  };
}

/** The tree one commit holds on the bare remote, as git sees it. */
export function remoteTree(box: PublishBox, commit: string): string {
  return box.git(['-C', `${box.box.remotes}/app.git`, 'rev-parse', `${commit}^{tree}`]);
}

/** The commit the target branch holds on the bare remote. */
export function remoteTip(box: PublishBox, branch = 'main'): string {
  return box.git(['-C', `${box.box.remotes}/app.git`, 'rev-parse', `refs/heads/${branch}`]);
}
