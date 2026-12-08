import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bareClonePath } from '../../src/runner/paths.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { prepareDecision, commitDecision, type CommittedPayload } from '../../src/decisions/challenge.ts';
import { prOpenKind } from '../../src/nontask/kind.ts';
import { nonTaskOpHandlers } from '../../src/nontask/ops.ts';
import { PR_OPEN_KIND } from '../../src/nontask/names.ts';
import { claimRun, findManagedPr, runOf, type ClaimedRun, type ManagedPrRow, type RunRow } from '../../src/runner/queue.ts';
import type { PublishDeps, PublishOutcome } from '../../src/publish/publish.ts';
import { publishOutcome } from '../../src/publish/publish.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { publishBox, type PublishBox } from '../publish/helpers.ts';

/** One managed pull request as an operation answers it. */
export interface PrAnswer {
  readonly id: string;
  readonly number: number | null;
  readonly source: string;
  readonly target: string;
  readonly merger: string;
  readonly profile: string;
  readonly method: string | null;
  readonly adopted: boolean;
  readonly state: string;
  readonly head: string | null;
  readonly decision_id: string | null;
}

/** What an ask answers when the owner still has to decide. */
export interface NeedsDecision {
  readonly decision_required: { readonly kind: string; readonly subject: string; readonly input: Record<string, unknown> };
}

export type PrResponse = PrAnswer | NeedsDecision;

/** A pull request the fixtures create is a release: Nova merges it. */
export const NOVA_MERGES = [
  { source: ['release/*'], target: ['main'], merger: 'nova', profile: 'standard', method: 'squash' },
  { source: ['topic/*'], target: ['main'], merger: 'owner', profile: 'standard' },
  { source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' },
];

/** A pull request the fixtures create is the owner's to merge. */
export const OWNER_MERGES = [
  { source: ['topic/*'], target: ['main'], merger: 'owner', profile: 'standard' },
  { source: ['dev/*'], target: ['develop'], merger: 'owner', profile: 'standard' },
];

const UNIT = {
  run: 'test -f src/ok.txt',
  timeout_seconds: 60,
  proves: 'the work adds its file',
  report: 'none',
};

export interface NonTaskBox {
  readonly box: PublishBox;
  readonly kinds: DecisionKinds;
  deps(): PublishDeps;
  context(): ServiceContext;
  /** Opens or adopts through the operation the command line calls. */
  ask(command: 'pr.open' | 'pr.adopt', body: Record<string, unknown>): Promise<PrResponse>;
  /** Commits the decision the operation said was needed. */
  decide(needs: NeedsDecision): CommittedPayload;
  /** Creates a branch on the remote from `main` (or another branch) with one commit. */
  branch(name: string, files: Record<string, string>, options?: { readonly from?: string; readonly message?: string }): string;
  /** Reads the remote into the fake, as every GitHub request does before it is answered. */
  sync(): void;
  /** The service's own clone of the repo, made as a verification or a push would make it. */
  bareClone(): string;
  /** Claims the run the row queued and judges it, as a worker does. */
  verify(prId: string): Promise<{ readonly run: string; readonly outcome: string }>;
  /** Publishes what a settled run came to, as the step after a run does. */
  publish(prId: string): Promise<PublishOutcome>;
  row(prId: string): ManagedPrRow;
  close(): Promise<void>;
}

function contextOf(deps: PublishDeps): ServiceContext {
  return {
    db: deps.db,
    log: memoryLogger(),
    info: serviceInfo({ home: deps.layout.home }),
    publish: deps,
  };
}

function request(op: string, body: unknown): ServiceRequest {
  return { op, client: 'cli', version: '9.9.9', body };
}

/**
 * One repo with a bare remote, a fake GitHub, an approved config and the decision kinds a
 * pull request that belongs to no task needs.
 */
export async function nontaskBox(rules: readonly unknown[] = NOVA_MERGES): Promise<NonTaskBox> {
  const box = await publishBox();
  box.box.approveConfig({
    checks: { unit: UNIT },
    profiles: {
      standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
    rules: [...rules],
  });

  const kinds = createDecisionKinds([prOpenKind]);
  const handlers = nonTaskOpHandlers();
  const deps = (): PublishDeps => box.deps();

  const self: NonTaskBox = {
    box,
    kinds,
    deps,
    context: () => contextOf(box.deps()),
    ask: async (command, body) => {
      const handler = handlers[command] as ServiceHandler | undefined;
      assert.ok(handler !== undefined, `there is a handler for ${command}`);
      return (await handler(request(command, body), contextOf(box.deps()))) as PrResponse;
    },
    decide: (needs) => {
      const prepared = prepareDecision(
        kinds,
        box.db,
        { kind: needs.decision_required.kind, subject: needs.decision_required.subject, input: needs.decision_required.input },
        box.box.env,
      );
      return commitDecision(
        kinds,
        box.db,
        { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest },
        box.box.env,
      );
    },
    branch: (name, files, options = {}) => {
      const from = options.from ?? 'main';
      box.git(['checkout', '--quiet', '-B', name, from]);
      for (const [path, text] of Object.entries(files)) box.box.write(path, text);
      box.git(['add', '-A']);
      box.git([
        '-c',
        'user.name=Owner',
        '-c',
        'user.email=owner@example.com',
        'commit',
        '--quiet',
        '--message',
        options.message ?? `work on ${name}`,
      ]);
      const sha = box.git(['rev-parse', 'HEAD']);
      box.git(['push', '--quiet', 'origin', name]);
      box.sync();
      return sha;
    },
    sync: () => box.sync(),
    bareClone: () => {
      const path = bareClonePath(box.layout.clones, box.box.repoId);
      if (!existsSync(path)) {
        execFileSync('git', ['clone', '--quiet', '--bare', join(box.box.remotes, 'app.git'), path], {
          env: box.box.git.env,
          stdio: 'ignore',
        });
        execFileSync('git', ['-C', path, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git'], {
          env: box.box.git.env,
          stdio: 'ignore',
        });
      }
      return path;
    },
    verify: async (prId) => {
      const pr = findManagedPr(box.db, prId);
      assert.ok(pr !== undefined, 'the row is there');
      const claimed = claimRunFor(box, pr);
      const { finished } = await box.verify(claimed);
      assert.equal(finished.kind, 'done', `the run settled: ${JSON.stringify(finished)}`);
      return { run: claimed.run.id, outcome: finished.kind === 'done' ? finished.outcome : '' };
    },
    publish: (prId) => {
      const pr = findManagedPr(box.db, prId);
      assert.ok(pr !== undefined, 'the row is there');
      const run = newestRun(box, prId);
      return publishOutcome(box.deps(), { run, pr, task: null });
    },
    row: (prId) => {
      const pr = findManagedPr(box.db, prId);
      assert.ok(pr !== undefined, 'the row is there');
      return pr;
    },
    close: () => box.close(),
  };
  return self;
}

/** The run the row queued, claimed the way a worker claims it. */
function claimRunFor(box: PublishBox, pr: ManagedPrRow): ClaimedRun {
  const claimed = claimRun(box.db, { env: box.box.env, now: new Date(box.clock.now()) });
  assert.ok(claimed !== null, `a run is claimed for pull request ${String(pr.number)}`);
  return claimed;
}

/** The newest run of one pull request, as the publish step names it. */
function newestRun(box: PublishBox, prId: string): RunRow {
  const row = box.db.prepare('SELECT * FROM runs WHERE pr_id = ? ORDER BY rowid DESC LIMIT 1').get(prId) as
    | Record<string, unknown>
    | undefined;
  assert.ok(row !== undefined, 'the pull request has a run');
  return runOf(row);
}

export { PR_OPEN_KIND };
