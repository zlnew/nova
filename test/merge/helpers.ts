import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { commitDecision, prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import type { MergeEntry } from '../../src/merge/queue.ts';
import { targetPauseKind, targetResumeKind } from '../../src/registry/decision.ts';
import type { FakeRequest } from '../fake/github.ts';
import { publishBox, type PublishBox, type SubmittedWork, type WorkOptions } from '../publish/helpers.ts';
import { publishSubmission } from '../../src/publish/publish.ts';
import { disclosed, prRow } from '../stale/helpers.ts';

/** The commit check and profiles a merging box approves, with the rule below added. */
const MERGING = {
  checks: { unit: { run: 'test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
  profiles: {
    standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
    narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
    open: { checks: [], owner_review: false, allowed_paths: ['**'] },
  },
};

/**
 * A repo whose approved rule hands merges into `main` to whoever the test names.
 *
 * The method matters: a rule that names Nova must also name how it merges, so the merge call the
 * queue makes is the one the owner wrote down.
 */
export async function mergingBox(
  options: { readonly merger?: 'nova' | 'owner'; readonly method?: 'merge' | 'squash' | 'rebase' | null } = {},
): Promise<PublishBox> {
  const box = await publishBox();
  const merger = options.merger ?? 'nova';
  const method = options.method === undefined ? 'squash' : options.method;
  box.box.approveConfig({
    ...MERGING,
    rules: [
      {
        source: ['feature/*'],
        target: ['main'],
        merger,
        profile: 'standard',
        ...(merger === 'nova' && method !== null ? { method } : {}),
      },
    ],
  });
  box.trust('main', 'L1');
  return box;
}

/** One change submitted, opened, run and disclosed: a pull request whose verdict is verified. */
export async function verifiedWork(
  box: PublishBox,
  expected = 'verified',
  options: Pick<WorkOptions, 'files' | 'task'> = {},
): Promise<SubmittedWork> {
  const work = await box.work(options);
  const published = await publishSubmission(box.deps(), work.claimed);
  assert.equal(published.kind, 'published', JSON.stringify(published));
  const verified = await box.verify(work.claimed);
  assert.equal(
    verified.finished.kind === 'done' ? verified.finished.outcome : verified.finished.kind,
    expected,
    JSON.stringify(verified.finished),
  );
  await disclosed(box, work);
  return work;
}

/**
 * A repo whose two rules hand Nova two targets, so what happens to one cannot hide the other.
 *
 * The second target is made by its task, from the default branch's tip, which is how a branch a
 * rule names comes to exist.
 */
export async function twoTargetBox(): Promise<PublishBox> {
  const box = await publishBox();
  box.box.approveConfig({
    ...MERGING,
    rules: [
      { source: ['feature/*'], target: ['main'], merger: 'nova', profile: 'standard', method: 'squash' },
      { source: ['hotfix/*'], target: ['develop'], merger: 'nova', profile: 'standard', method: 'merge' },
    ],
  });
  box.trust('main', 'L1');
  box.trust('develop', 'L1');
  return box;
}

/**
 * A task whose target branch the task itself makes, on the second target of its repo.
 *
 * The target is pushed to the remote by the create, so the owner's clone reads it before the work
 * starts from it — which is what a person continuing on that branch does.
 */
export async function hotfixTask(box: PublishBox) {
  const task = await box.box.create({ source: 'hotfix/one', target: 'develop', create_target: true });
  box.git(['fetch', '--quiet', 'origin']);
  box.git(['branch', 'develop', 'origin/develop']);
  return task;
}

/** The decision kinds a pause and a resume are made through. */
export function targetKinds(): DecisionKinds {
  return createDecisionKinds([targetPauseKind, targetResumeKind]);
}

/** The environment a target decision reads the approved config through. */
export function decisionEnvOf(box: PublishBox): { readonly blobs: PublishBox['blobs'] } {
  return { blobs: box.blobs };
}

/** Prepares a target decision against the repo the box registered. */
export function preparePause(box: PublishBox, kind: string, branch: string): PreparedChallenge {
  return prepareDecision(
    targetKinds(),
    box.db,
    { kind, subject: branch, input: { repo: box.box.repoId }, now: new Date(box.clock.now()) },
    decisionEnvOf(box),
  );
}

/** Commits a prepared target decision in the terminal route, as the owner's terminal does. */
export function commitPause(box: PublishBox, prepared: PreparedChallenge) {
  return commitDecision(
    targetKinds(),
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: new Date(box.clock.now()) },
    decisionEnvOf(box),
  );
}

/** A loopback proxy a test can hand the service instead of the fake's own URL. */
export interface AnswerProxy {
  readonly url: string;
  close(): Promise<void>;
}

/**
 * A proxy in front of the fake that forwards every call and, for a merge, answers the fault after
 * the fake took it — what a host does whose merge landed and whose answer was lost on the way back.
 */
export async function startLostAnswerProxy(
  upstream: string,
  fault: { readonly status: number; readonly times?: number },
): Promise<AnswerProxy> {
  let left = fault.times ?? Number.POSITIVE_INFINITY;
  const server: Server = createServer((request, response) => {
    void (async (): Promise<void> => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const body = Buffer.concat(chunks).toString('utf8');
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string' && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(name)) {
          headers[name] = value;
        }
      }
      const answer = await fetch(`${upstream}${request.url ?? '/'}`, {
        method: request.method ?? 'GET',
        headers,
        redirect: 'manual',
        ...(body === '' ? {} : { body }),
      });
      const text = Buffer.from(await answer.arrayBuffer());
      const merge = (request.method ?? 'GET') === 'PUT' && (request.url ?? '').endsWith('/merge');
      if (merge && left > 0) {
        left -= 1;
        const payload = JSON.stringify({ message: 'Server Error' });
        response.writeHead(fault.status, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        });
        response.end(payload);
        return;
      }
      const out: Record<string, string> = {};
      answer.headers.forEach((value, name) => {
        if (!['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(name)) out[name] = value;
      });
      out['content-length'] = String(text.length);
      response.writeHead(answer.status, out);
      response.end(text);
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the proxy did not take a port');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** How many queue rows a test has written itself, so two in one millisecond stay distinct. */
let queued = 0;

/** Puts one verified pull request in its target's queue, as the cycle's enqueue step would. */
export function queueEntry(box: PublishBox, work: SubmittedWork, target = 'main'): string {
  const pr = prRow(box.db, work.task.id);
  queued += 1;
  const id = `01JQUEUE${String(box.clock.now())}${String(queued).padStart(4, '0')}`;
  box.db
    .prepare(
      `INSERT INTO merge_queue (id, repo_id, target, pr_id, state, attempt, result_sha, reason, created_at)
       VALUES (?, ?, ?, ?, 'waiting', 'none', NULL, NULL, ?)`,
    )
    .run(id, box.box.repoId, target, String(pr['id']), new Date(box.clock.now()).toISOString());
  return id;
}

/** The queue rows of one box, oldest first. */
export function queueRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM merge_queue ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>;
}

/** Every merge call that reached the fake, whatever it answered. */
export function mergeRequests(box: PublishBox): FakeRequest[] {
  return box.fake.requests.filter((request) => request.method === 'PUT' && request.path.endsWith('/merge'));
}

/** The one entry a cycle wrote for a target, or a failure naming what it wrote instead. */
export function entryOf(entries: readonly MergeEntry[], kind: MergeEntry['kind']): MergeEntry {
  const found = entries.filter((entry) => entry.kind === kind);
  assert.equal(found.length, 1, `expected one ${kind} entry, got ${JSON.stringify(entries)}`);
  return found[0] as MergeEntry;
}
