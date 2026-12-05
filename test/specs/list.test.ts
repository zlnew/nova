import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { specDiff, specList } from '../../src/specs/approved.ts';
import { findSpecFiles, pathGlobMatches } from '../../src/specs/paths.ts';
import { SPEC_PATH, approveConfig, approveSpec, isRefused, specSandbox } from './helpers.ts';

const REQUIREMENTS = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
- FR-101.2 IF two requirements share an id, Nova SHALL refuse. Verify: check:unit; manual

## Phase 2

### FR-102 Approve a version
- FR-102.1 Nova SHALL store the sha256 of what it approved. Verify: exit E1
`;

test('FR-101.1 the spec files an approved nova.yaml lists are read into requirements and ACs', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, REQUIREMENTS);

    const listing = specList(box.db, box.env, box.repoId);
    assert.equal(listing.repo, 'acme/app');
    assert.deepEqual(
      listing.files.map((file) => file.path),
      [SPEC_PATH],
    );
    const [file] = listing.files;
    assert.equal(file?.digest, sha256Hex(REQUIREMENTS));
    assert.equal(file?.approved_digest, null);
    assert.equal(file?.changed, true);
    assert.deepEqual(file?.problems, []);

    assert.deepEqual(
      file?.requirements.map((requirement) => [requirement.id, requirement.phase, requirement.domain, requirement.title]),
      [
        ['FR-101', 1, 'business-rule', 'Read requirements from files'],
        ['FR-102', 2, null, 'Approve a version'],
      ],
    );
    assert.deepEqual(
      file?.requirements.flatMap((requirement) => requirement.acs.map((ac) => [ac.id, ac.text, [...ac.verify]])),
      [
        ['FR-101.1', 'WHEN Nova reads a spec folder, it SHALL list every requirement.', ['auto']],
        ['FR-101.2', 'IF two requirements share an id, Nova SHALL refuse.', ['check:unit', 'manual']],
        ['FR-102.1', 'Nova SHALL store the sha256 of what it approved.', ['exit E1']],
      ],
    );

    // One file can be asked for on its own, once it is approved the listing says so.
    approveSpec(box, SPEC_PATH);
    const one = specList(box.db, box.env, box.repoId, SPEC_PATH);
    assert.deepEqual(
      one.files.map((entry) => [entry.path, entry.changed, entry.approved_digest]),
      [[SPEC_PATH, false, sha256Hex(REQUIREMENTS)]],
    );
    assert.throws(
      () => specList(box.db, box.env, box.repoId, 'docs/specs/absent.md'),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 3,
    );
    assert.throws(
      () => specList(box.db, box.env, box.repoId, 'notes/why.md'),
      (error: unknown) => isRefused(error) && /is not one of the spec files/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('a spec glob matches a path the way the contract says: `*` stops at a folder', () => {
  assert.equal(pathGlobMatches('docs/specs/*.md', 'docs/specs/requirements.md'), true);
  assert.equal(pathGlobMatches('docs/specs/*.md', 'docs/specs/deep/requirements.md'), false);
  assert.equal(pathGlobMatches('docs/specs/**', 'docs/specs/deep/requirements.md'), true);
  // `**` matches any characters, and the `/` after it is still a character to match.
  assert.equal(pathGlobMatches('docs/specs/**/*.md', 'docs/specs/deep/requirements.md'), true);
  assert.equal(pathGlobMatches('docs/specs/**/*.md', 'docs/specs/requirements.md'), false);
  assert.equal(pathGlobMatches('**/*.md', 'docs/specs/requirements.md'), true);
  assert.equal(pathGlobMatches('docs/*', 'docs/specs/requirements.md'), false);
  assert.equal(pathGlobMatches('?.md', 'a.md'), true);
  assert.equal(pathGlobMatches('docs/specs/*.md', 'docs/specs/requirements.txt'), false);
  // A pattern of many stars is bounded: matching it stays fast, and it still says no.
  assert.equal(pathGlobMatches(`${'*'.repeat(40)}x`, 'docs/specs/requirements.md'), false);

  const box = specSandbox();
  try {
    box.write('docs/specs/requirements.md', '');
    box.write('docs/specs/deep/detail.md', '');
    box.write('elsewhere/detail.md', '');
    mkdirSync(join(box.clone, 'node_modules/pkg'), { recursive: true });
    box.write('node_modules/pkg/readme.md', '');
    assert.deepEqual(findSpecFiles(box.clone, ['docs/specs/*.md']), ['docs/specs/requirements.md']);
    assert.deepEqual(findSpecFiles(box.clone, ['docs/specs/**']), ['docs/specs/deep/detail.md', 'docs/specs/requirements.md']);
    assert.deepEqual(findSpecFiles(box.clone, ['**/*.md']), [
      'docs/specs/deep/detail.md',
      'docs/specs/requirements.md',
      'elsewhere/detail.md',
    ]);

    // A file whose folder the config stops listing, and its approved version, are both still read.
    approveConfig(box, { specs: ['docs/specs/**'] });
    approveSpec(box, 'docs/specs/deep/detail.md');
    approveConfig(box, { specs: ['elsewhere/*.md'] });
    const diff = specDiff(box.db, box.env, box.repoId);
    assert.deepEqual(
      diff.files.map((file) => [file.path, file.approved_digest === null]),
      [
        ['docs/specs/deep/detail.md', false],
        ['elsewhere/detail.md', true],
      ],
    );
  } finally {
    box.close();
  }
});

test('a glob whose wildcard crosses a folder still leads the walk to the file', () => {
  const box = specSandbox();
  try {
    box.write('docs/a/x/b.md', '### FR-1 One\n- FR-1.1 One. Verify: auto\n');
    approveConfig(box, { specs: ['docs/a**b.md'] });
    assert.deepEqual(findSpecFiles(box.clone, ['docs/a**b.md']), ['docs/a/x/b.md']);
    assert.deepEqual(
      specList(box.db, box.env, box.repoId).files.map((file) => file.path),
      ['docs/a/x/b.md'],
    );
  } finally {
    box.close();
  }
});
