/**
 * Changed spec files in the list of what waits for the owner (FR-103.2).
 *
 * A draft is not a decision by itself: it is a file the owner may read and compare, so it is
 * listed as "draft changes" — the kind the notification step never tells about. Its subject is
 * the repo the file belongs to, which is what a spec approval needs as its subject; the path is
 * carried in the cause and the entry's own field, never in `path`, which is the local clone.
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import {
  REPO_ID,
  SPEC_PATH,
  SPEC_TEXT_V2,
  startableBox,
} from './startable-fixture.ts';

test('[FR-103.2] a changed spec file is its own item, named by its repo and its path', () => {
  const box = startableBox();
  try {
    assert.equal(
      needsDecisions(box.db, box.env).filter((item) => item.kind === 'draft changes').length,
      0,
      'an approved working copy is not a draft',
    );

    writeFileSync(join(box.home, 'app', SPEC_PATH), SPEC_TEXT_V2, 'utf8');
    const items = needsDecisions(box.db, box.env).filter((item) => item.kind === 'draft changes');
    assert.equal(items.length, 1, 'the changed file is listed once');
    const item = items[0];
    assert.ok(item !== undefined);
    assert.equal(item.subject, REPO_ID, 'the subject is the repo a spec approval needs');
    assert.equal(item.repo, 'acme/app');
    assert.equal(item.path, join(box.home, 'app'), 'path stays the local clone, not the spec file');
    assert.match(item.cause, new RegExp(SPEC_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the cause names the spec file');
    assert.equal(item.spec_path, SPEC_PATH, 'and the entry carries the path in its own field');
  } finally {
    box.dispose();
  }
});

test('[FR-103.2] a repo with no approved config does not break the list', () => {
  const box = startableBox();
  try {
    const at = '2026-12-05T09:00:00.000Z';
    box.db
      .prepare(
        `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                            rights_json, access, access_cause, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'RP0000000000000000000002',
        'PJ0000000000000000000001',
        join(box.home, 'empty'),
        'acme',
        'empty',
        'git@github.com:acme/empty.git',
        'octocat',
        'octocat <octocat@example.com>',
        '{}',
        'ok',
        null,
        'inactive',
        at,
      );

    const items = needsDecisions(box.db, box.env);
    assert.ok(Array.isArray(items), 'the list still answers');
    assert.equal(items.filter((item) => item.kind === 'draft changes').length, 0, 'the repo with no config adds no draft');
  } finally {
    box.dispose();
  }
});
