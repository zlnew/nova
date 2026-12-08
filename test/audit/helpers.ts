/**
 * A state directory, a fake GitHub and the audit that compares them.
 *
 * The rows are written directly, because what audit reads is the store and what GitHub holds: a
 * task, a lease and a verification run would say nothing an anchor does not. Two steps are not
 * faked, because they are what the audit is about: a status is posted through the same code the
 * service posts with, or its row and GitHub's answer are written as one act, and a restore point
 * is recorded through the decision machinery the owner uses.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../../src/core/canonical.ts';
import { appendEvent, readChainHead, type ChainHead } from '../../src/core/events.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { createGitHubApi, type GitHubApi } from '../../src/publish/client.ts';
import { VERIFY_CONTEXT } from '../../src/poller/names.ts';

import { createLimiter } from '../../src/publish/limiter.ts';
import { restoreRecordKind } from '../../src/audit/restore.ts';
import { runAudit, type AuditDeps, type AuditReport } from '../../src/audit/audit.ts';
import { auditReader } from '../../src/audit/ops.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase, withTx } from '../../src/store/db.ts';
import { fakeGh } from '../fake/gh.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import type { FakeRepo, StatusRecord } from '../fake/state.ts';
import { pathWith } from '../registry/helpers.ts';

/** The instant every seeded record starts from. */
export const AT = Date.parse('2026-12-05T00:00:00.000Z');

/** A description in the form the service posts, anchored at one event. */
export function line(trust: string, start: string, anchor: ChainHead): string {
  return `${trust} ${start} #${String(anchor.seq)}:${anchor.hash.slice(0, 12)}`;
}

export interface PostInput {
  /** The head the status is posted to. */
  readonly sha: string;
  /** The event the anchor names; the chain head when absent. */
  readonly at?: ChainHead | undefined;
  readonly state?: 'pending' | 'success' | 'failure' | undefined;
  readonly start?: string | undefined;
  /** Who GitHub says posted it; the fake's own account is `octocat`. */
  readonly creator?: string | undefined;
  /** The description to post instead of a generated one, for a hand-posted line. */
  readonly description?: string | undefined;
  /**
   * False leaves the store's row out, as a line somebody posted by hand: GitHub holds it, and
   * nothing in the store says Nova did.
   */
  readonly record?: boolean | undefined;
}

export interface RestoreInput {
  readonly seq?: number | undefined;
  readonly before?: string | undefined;
  /** When the owner commits the decision; the audit dates anchors against it. */
  readonly at?: Date | undefined;
}

export interface AuditBox {
  readonly db: DatabaseSync;
  readonly root: string;
  readonly repoId: string;
  /** The fake repository whose statuses the audit reads. */
  readonly remote: FakeRepo;
  readonly blobsRoot: string;
  readonly fake: FakeGitHub;
  /** The GitHub client the service would use, for a status posted through the real code. */
  api(): GitHubApi;
  /** Advances the fake's clock, which is when GitHub dates the next status. */
  advance(ms: number): void;
  /** Records one event and returns where it landed. */
  event(type?: string): ChainHead;
  /** Records one event at a chosen instant, so a restore point can be dated. */
  eventAt(at: Date, type?: string): ChainHead;
  /** Posts one status and, unless told otherwise, records the row that says Nova posted it. */
  post(input: PostInput): StatusRecord;
  /** Makes the fake hold a commit, which a status is only accepted on. */
  commit(sha: string): void;
  /** Records a managed pull request whose head the audit will read. */
  managedPull(head: string): void;
  /** Leaves the chain where a backup taken at `seq` ends, as restoring that copy does. */
  restoreCopy(seq: number): void;
  /** Records a restore point through the owner's decision machinery. */
  restore(input?: RestoreInput): { seq: number; hash: string };
  /** Files bytes in the blob store and names them from a row. */
  blob(bytes: string, options?: { readonly named?: boolean | undefined }): string;
  /** Runs an edit with the append-only triggers off, then commits it. */
  tamper(mutate: (tx: DatabaseSync) => void): void;
  audit(): Promise<AuditReport>;
  close(): Promise<void>;
}

export interface AuditBoxOptions {
  /** The chain's length; six events unless a test needs another. */
  readonly events?: number | undefined;
  /** False leaves the blob store out of the audit, as a caller without one. */
  readonly blobs?: boolean | undefined;
}

export async function auditBox(options: AuditBoxOptions = {}): Promise<AuditBox> {
  const root = mkdtempSync(join(tmpdir(), `nova-audit-${String(process.pid)}-`));
  const db = openDatabase(':memory:');

  let clock = AT;
  const advance = (ms: number): void => {
    clock += ms;
  };

  const fake = await startFakeGitHub({ clock: () => new Date(clock) });
  const token = fake.state.account('octocat', { token: 'ghp_plantedAUDIT1' });
  const remote = fake.state.repo({ owner: 'acme', name: 'app' });
  fake.state.grant(remote, 'octocat', { admin: true, push: true });

  const bin = pathWith(fakeGh(root, { octocat: token }).bin);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NOVA_TEST: '1',
    NOVA_GITHUB_API: fake.url,
    PATH: bin,
  };

  const repoId = 'repo-1';
  const at = new Date(AT).toISOString();
  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run('ws-1', 'personal', join(root, 'ws'), at);
  db.prepare(
    'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('proj-1', 'ws-1', 'app', 'APP', null, 1, at);
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                        rights_json, access, access_cause, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    repoId,
    'proj-1',
    join(root, 'app'),
    'acme',
    'app',
    'git@github.com:acme/app.git',
    'octocat',
    'octocat <octocat@example.com>',
    JSON.stringify({ admin: true, push: true }),
    'ok',
    null,
    'active',
    at,
  );

  const accounts = new GitHubAccounts({ env });
  const limiter = createLimiter();
  const blobsRoot = join(root, 'blobs');

  const eventAt = (when: Date, type = 'task.updated'): ChainHead => {
    const row = withTx(db, (tx) =>
      appendEvent(tx, { actor: 'owner', route: 'terminal', type, subject: 'APP-1', data: {}, at: when.toISOString(), now: when }),
    );
    return { seq: row.seq, hash: row.hash };
  };

  let eventClock = AT;
  for (let index = 0; index < (options.events ?? 6); index += 1) {
    eventAt(new Date(eventClock));
    eventClock += 60_000;
  }

  const box: AuditBox = {
    db,
    root,
    repoId,
    remote,
    blobsRoot,
    fake,
    advance,
    api: () =>
      createGitHubApi({
        env,
        accounts,
        account: 'octocat',
        repo: { owner: 'acme', name: 'app' },
        limiter,
      }),
    event: (type) => {
      eventClock += 60_000;
      return eventAt(new Date(eventClock), type);
    },
    eventAt,

    post: (input) => {
      const anchor = input.at ?? readChainHead(db);
      assert.ok(anchor !== null, 'a status needs an event to anchor to');
      const state = input.state ?? 'success';
      const start = input.start ?? (state === 'success' ? 'verified' : state === 'failure' ? 'failed' : 'queued');
      const description = input.description ?? line('L1', start, anchor);
      const status = remote.status({
        sha: input.sha,
        state,
        context: VERIFY_CONTEXT,
        description,
        ...(input.creator === undefined ? {} : { creator: input.creator }),
      });
      if (input.record !== false) {
        db.prepare(
          `INSERT INTO statuses (id, repo_id, sha, github_id, state, description, chain_seq, chain_hash, outcome, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?)`,
        ).run(
          `status-${String(status.id)}`,
          repoId,
          input.sha,
          String(status.id),
          state,
          description,
          anchor.seq,
          anchor.hash,
          new Date(clock).toISOString(),
        );
      }
      return status;
    },

    commit: (sha) => {
      remote.commit({ sha, parents: [], tree: `tree-${sha.slice(0, 8)}` });
    },

    managedPull: (head) => {
      db.prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, rule_index, merger, profile, method, state,
                                  head_sha, adopted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).run(`pr-${head.slice(0, 8)}`, repoId, 7, 'feature/x', 'develop', 0, 'nova', 'standard', 'squash', 'verified', head, at);
    },

    restoreCopy: (seq) => {
      box.tamper((tx) => {
        tx.prepare('DELETE FROM events WHERE seq > ?').run(seq);
      });
    },

    restore: (input = {}) => {
      const kinds = createDecisionKinds([restoreRecordKind]);
      const now = input.at ?? new Date(clock);
      const prepared = prepareDecision(kinds, db, {
        kind: restoreRecordKind.name,
        subject: 'state directory',
        input: {
          ...(input.seq === undefined ? {} : { seq: input.seq }),
          ...(input.before === undefined ? {} : { before: input.before }),
          head: readChainHead(db)?.seq ?? 0,
        },
        now,
      });
      const committed = commitDecision(kinds, db, {
        challenge_id: prepared.challenge_id,
        route: 'terminal',
        typed: prepared.digest,
        now,
      });
      const row = db.prepare('SELECT last_seq, last_hash FROM restores WHERE decision_id = ?').get(committed.decision_id) as
        | Record<string, unknown>
        | undefined;
      assert.ok(row !== undefined, 'the restore decision recorded no restore point');
      return { seq: Number(row['last_seq']), hash: String(row['last_hash']) };
    },

    blob: (bytes, blobOptions = {}) => {
      const digest = createBlobStore(blobsRoot).put(Buffer.from(bytes, 'utf8'));
      if (blobOptions.named !== false) {
        db.prepare(
          'INSERT INTO challenges (id, kind, subject, shown_blob, digest, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
        ).run(`challenge-${digest.slice(0, 8)}`, 'spec.approve', 'docs/specs/app.md', digest, digest, at, at);
      }
      return digest;
    },

    tamper: (mutate) => {
      withTx(db, (tx) => {
        const triggers = tx
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events'")
          .all() as Array<Record<string, unknown>>;
        for (const trigger of triggers) tx.exec(`DROP TRIGGER ${String(trigger['name'])}`);
        mutate(tx);
        for (const trigger of triggers) tx.exec(String(trigger['sql']));
      });
    },

    audit: async () => {
      const deps: AuditDeps = {
        db,
        read: auditReader({ env, accounts, limiter }, db),
        ...(options.blobs === false ? {} : { blobsRoot }),
      };
      return runAudit(deps);
    },

    close: async () => {
      db.close();
      await fake.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  return box;
}

/** Writes a file where a blob would be, for a store whose content does not match its name. */
export function damageBlob(box: AuditBox, digest: string): void {
  const path = join(box.blobsRoot, 'sha256', digest.slice(0, 2), digest);
  mkdirSync(join(box.blobsRoot, 'sha256', digest.slice(0, 2)), { recursive: true });
  writeFileSync(path, 'bytes that are not the ones the name says\n');
}

/** The digest of text, for a test that needs a name without a store. */
export function digestOf(text: string): string {
  return sha256Hex(Buffer.from(text, 'utf8'));
}

/** The events the audit reported at, for a test that asserts on what was found. */
export function subjects(report: AuditReport, kind: string): string[] {
  return report.findings.filter((finding) => finding.kind === kind).map((finding) => finding.subject);
}

/** A status line whose anchor names no event of this chain. */
export function forgedLine(seq: number, hash: string): string {
  return line('L1', 'verified', { seq, hash });
}
