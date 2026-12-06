import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase, readSchemaVersion } from '../../src/store/db.ts';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from '../../src/store/migrations.ts';

const AT = '2026-12-05T00:00:00.000Z';

function foreignKeys(db: DatabaseSync, table: string): Array<[string, string]> {
  return (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<Record<string, unknown>>)
    .map((row) => [String(row['table']), String(row['from'])] as [string, string])
    .sort((left, right) => left[0].localeCompare(right[0]) || left[1].localeCompare(right[1]));
}

test('a database written before the run evidence migration keeps its rows and gains the absent columns', () => {
  const root = mkdtempSync(join(tmpdir(), `nova-migrate-${String(process.pid)}-`));
  const file = join(root, 'nova.db');
  try {
    // A state directory as the previous build left it: schema 1 and rows in every table the
    // migration rebuilds.
    const old = new DatabaseSync(file);
    try {
      old.exec('PRAGMA foreign_keys = ON;');
      old.exec(MIGRATIONS[0]?.sql ?? '');
      old.prepare('INSERT INTO schema_migrations (version, name, applied_at, created_at) VALUES (?, ?, ?, ?)').run(
        1,
        '0001_init',
        AT,
        AT,
      );
      old.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run('ws', 'ws', '/tmp/ws', AT);
      old.prepare('INSERT INTO projects (id, workspace_id, slug, prefix, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'prj',
        'ws',
        'app',
        'APP',
        AT,
      );
      old.prepare(
        `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity, access, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('repo', 'prj', '/tmp/repo', 'acme', 'app', 'git@github.com:acme/app.git', 'octocat', 'owner <o@example.test>', 'ok', AT);
      old.prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, rule_index, merger, profile, method, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('pr', 'repo', 7, 'feature/x', 'main', 0, 'nova', 'standard', 'squash', 'queued', AT);
      old.prepare(
        'INSERT INTO tasks (id, key, project_id, repo_id, objective, source, target, state, pr_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('task', 'APP-1', 'prj', 'repo', 'objective', 'feature/x', 'main', 'SUBMITTED', 'pr', AT);
      old.prepare(
        'INSERT INTO runs (id, pr_id, head, target_tip, config_digest, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('run', 'pr', 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(64), 'done', AT);
      old.prepare(
        'INSERT INTO evidence (id, run_id, gate, result, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('ev', 'run', 'checks', 'PASS', AT, AT);
    } finally {
      old.close();
    }

    const db = openDatabase(file);
    try {
      assert.equal(readSchemaVersion(db), LATEST_SCHEMA_VERSION);

      // The rows are the ones that were there.
      assert.equal((db.prepare('SELECT number FROM managed_prs WHERE id = ?').get('pr') as Record<string, unknown>)['number'], 7);
      assert.equal(
        (db.prepare('SELECT target_tip FROM runs WHERE id = ?').get('run') as Record<string, unknown>)['target_tip'],
        'b'.repeat(40),
      );
      assert.equal((db.prepare('SELECT COUNT(*) AS count FROM evidence').get() as Record<string, unknown>)['count'], 1);

      // A pull request without a number and a queued run without a target tip are what the
      // submission path writes.
      db.prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, rule_index, merger, profile, method, state, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('pr2', 'repo', 'feature/y', 'main', 0, 'owner', 'standard', '', 'queued', AT);
      db.prepare('INSERT INTO runs (id, pr_id, head, target_tip, config_digest, state, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)').run(
        'run2',
        'pr2',
        'd'.repeat(40),
        'e'.repeat(64),
        'queued',
        AT,
      );

      // Every reference still points at the table it did before the rebuild.
      assert.deepEqual(foreignKeys(db, 'tasks'), [
        ['decisions', 'approved_decision_id'],
        ['managed_prs', 'pr_id'],
        ['projects', 'project_id'],
        ['repos', 'repo_id'],
      ]);
      assert.deepEqual(foreignKeys(db, 'runs'), [['managed_prs', 'pr_id']]);
      assert.deepEqual(foreignKeys(db, 'evidence'), [['runs', 'run_id']]);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

      // The frozen columns of a judged run, and its own row, are protected.
      assert.throws(
        () => db.prepare('UPDATE runs SET head = ? WHERE id = ?').run('f'.repeat(40), 'run'),
        /frozen/i,
      );
      assert.throws(() => db.prepare('DELETE FROM runs WHERE id = ?').run('run'), /not deleted/i);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
