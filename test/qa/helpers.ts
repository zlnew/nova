import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { createTask } from '../../src/tasks/create.ts';
import { writeFileSync } from 'node:fs';
import { connectMcp, dataOf, type McpProcess } from '../mcp/helpers.ts';
import { startService, waitFor, type ServiceChild } from '../process/helpers.ts';
import { submitFixture, type SubmitFixture } from '../submit/fixture.ts';
import { configText } from '../tasks/helpers.ts';

export type Checks = Record<string, { run: string; setup?: string; timeout_seconds?: number; env?: string[] }>;

const IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];

export function git(env: Record<string, string>, ...args: string[]): string {
  return execFileSync('git', [...IDENTITY, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).trim();
}

/** Checks, or checks that name files under the fixture's scratch folder. */
export type ChecksFor = Checks | ((root: string) => Checks);

/** Approves a config declaring these checks, and adds `extra` more tasks, before the service owns the store. */
export async function prepared(wanted: ChecksFor, extra = 0): Promise<{ fixture: SubmitFixture; keys: string[] }> {
  const fixture = await submitFixture();
  const checks = typeof wanted === 'function' ? wanted(fixture.box.root) : wanted;
  const db = openDatabase(fixture.database);
  const env = { blobs: createBlobStore(join(fixture.home, 'blobs')) };
  const declared = Object.fromEntries(
    Object.entries(checks).map(([name, check]) => [name, { timeout_seconds: 60, proves: 'qa', report: 'none', ...check }]),
  );
  writeFileSync(
    join(fixture.clone, 'nova.yaml'),
    configText({
      checks: declared,
      profiles: {
        standard: { checks: Object.keys(checks), owner_review: false, allowed_paths: ['**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false, allowed_paths: ['**'] },
      },
    }),
  );
  const kinds = createDecisionKinds([configApproveKind]);
  const now = new Date();
  const shown = prepareDecision(kinds, db, { kind: CONFIG_APPROVE_KIND, subject: fixture.repoId, now }, env);
  commitDecision(kinds, db, { challenge_id: shown.challenge_id, route: 'terminal', typed: shown.digest, now }, env);
  const keys = [fixture.taskKey];
  for (let index = 0; index < extra; index += 1) {
    const task = await createTask(db, {
      repo: fixture.repoId,
      cwd: fixture.clone,
      objective: `more work ${String(index)}`,
      req_ids: ['FR-101'],
      // Each task works on a branch of its own: two live tasks may not share one.
      source: `feature/more-${String(index)}`,
      target: 'main',
      actor: 'owner',
      route: 'terminal',
      now,
      env,
      git: { env: fixture.env, timeoutMs: 30_000 },
    });
    keys.push(task.key);
  }
  db.close();
  return { fixture, keys };
}

export interface Rig {
  readonly fixture: SubmitFixture;
  readonly keys: string[];
  readonly mcp: McpProcess;
  service: ServiceChild;
  restart(signal: NodeJS.Signals): Promise<void>;
  claim(key?: string, agent?: string): Promise<string>;
  submit(lease: string, commit: string, key?: string): Promise<CallToolResult>;
  settled(key?: string, states?: string[]): Promise<Record<string, unknown>>;
  rows(sql: string, ...params: string[]): Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function rig(checks: ChecksFor, options: { extra?: number; parallel?: number; env?: Record<string, string> } = {}): Promise<Rig> {
  const { fixture, keys } = await prepared(checks, options.extra ?? 0);
  const env = { ...fixture.env, ...(options.env ?? {}) };
  // `--no-notify`: a fixture service finds work for the owner on every cycle, and none of it
  // belongs on the screen of whoever runs the suite.
  const args = ['--ui-port', '0', '--parallel', String(options.parallel ?? 2), '--no-notify'];
  let service = await startService(fixture.home, { env, args });
  const mcp = await connectMcp(fixture.home, env);
  const self: Rig = {
    fixture,
    keys,
    mcp,
    get service() {
      return service;
    },
    set service(value) {
      service = value;
    },
    restart: async (signal) => {
      await service.stop(signal);
      service = await startService(fixture.home, { env, args });
    },
    claim: async (key = fixture.taskKey, agent = 'claude') => String(dataOf(await mcp.call('nova_claim', { task: key, agent }))['lease_id']),
    submit: (lease, commit, key = fixture.taskKey) => mcp.call('nova_submit', { task: key, lease_id: lease, commit }),
    settled: async (key = fixture.taskKey, states = ['VERIFIED', 'CHANGES_REQUESTED']) => {
      let last: Record<string, unknown> = {};
      await waitFor(
        async () => {
          last = dataOf(await mcp.call('nova_status', { task: key }));
          return states.includes(String(last['state']));
        },
        40_000,
        `${key} in ${states.join('/')}`,
      );
      return last;
    },
    rows: (sql, ...params) => {
      const db: DatabaseSync = openDatabase(fixture.database);
      try {
        return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      } finally {
        db.close();
      }
    },
    close: async () => {
      await mcp.close();
      await service.stop();
      await fixture.dispose();
    },
  };
  return self;
}

export function accepted(result: CallToolResult): void {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
}

/** Moves the remote's `main` by one commit holding these files, and answers its id. */
export function moveTarget(fixture: SubmitFixture, files: Record<string, string>): string {
  const seed = join(fixture.box.root, 'seed');
  git(fixture.env, '-C', seed, 'checkout', '--quiet', 'main');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(seed, name), text);
  git(fixture.env, '-C', seed, 'add', '-A');
  git(fixture.env, '-C', seed, 'commit', '--quiet', '--message', 'moved');
  git(fixture.env, '-C', seed, 'push', '--quiet', join(fixture.box.root, 'remotes', 'app.git'), 'main');
  return git(fixture.env, '-C', seed, 'rev-parse', 'HEAD');
}
