/**
 * The smallest database a real-GitHub test needs: one repository, one pull request and a chain.
 *
 * The store is the product's own schema, opened with the product's own opener, so a row written
 * here is the row the code under test reads. Nothing else is set up: a test that needs a run, a
 * verdict or a config version writes one itself, and the tests that read a status need none of
 * them.
 */
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent, type EventRow } from '../src/core/events.ts';
import { resolveStateLayout, type StateLayout } from '../src/service/home.ts';
import { openDatabase, withTx } from '../src/store/db.ts';
import { ulid } from '../src/store/id.ts';

/** One repository and one managed pull request, in a state directory of their own. */
export interface Store {
  readonly db: DatabaseSync;
  readonly layout: StateLayout;
  readonly repoId: string;
  readonly pullId: string;
  readonly source: string;
  /** Writes one event, which is what a posted status anchor names, and answers it. */
  anchor(now: Date): EventRow;
  close(): void;
}

export interface StoreInput {
  readonly root: string;
  readonly owner: string;
  readonly name: string;
  readonly account: string;
  /** The pull request's source branch, as the row records it. */
  readonly source: string;
  readonly target: string;
  readonly number: number;
  readonly head: string;
  /** The managed pull request's state, which is where its status line comes from. */
  readonly state: string;
}

export function openStore(input: StoreInput): Store {
  const layout = resolveStateLayout({ env: { NOVA_HOME: input.root }, cwd: input.root });
  const db = openDatabase(layout.database);
  const now = new Date();
  const at = now.toISOString();
  const workspaceId = ulid(now.getTime());
  const projectId = ulid(now.getTime() + 1);
  const repoId = ulid(now.getTime() + 2);
  const pullId = ulid(now.getTime() + 3);

  withTx(db, (tx) => {
    tx.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      workspaceId,
      'gh-suite',
      input.root,
      at,
    );
    tx.prepare('INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      projectId,
      workspaceId,
      'gh-suite',
      'GHS',
      'real-GitHub suite',
      1,
      at,
    );
    tx.prepare(
      `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                          rights_json, access, access_cause, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      repoId,
      projectId,
      join(input.root, 'repo'),
      input.owner,
      input.name,
      `https://github.com/${input.owner}/${input.name}.git`,
      input.account,
      '',
      '{"admin":true,"push":true}',
      'ok',
      'active',
      at,
    );
    tx.prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                               state, head_sha, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, 'nova', 'open', 'merge', ?, ?, ?)`,
    ).run(pullId, repoId, input.number, input.source, input.target, input.state, input.head, at);
    tx.prepare('INSERT INTO targets (repo_id, branch, paused, trust, reason, checked_at, created_at) VALUES (?, ?, 0, ?, NULL, ?, ?)').run(
      repoId,
      input.target,
      'L0',
      at,
      at,
    );
  });

  return {
    db,
    layout,
    repoId,
    pullId,
    source: input.source,
    anchor: (when: Date) =>
      withTx(db, (tx) =>
        appendEvent(tx, {
          actor: 'service',
          route: 'service',
          type: 'suite.anchor',
          subject: `${input.owner}/${input.name}#${String(input.number)}`,
          data: {},
          now: when,
        }),
      ),
    close: () => db.close(),
  };
}
