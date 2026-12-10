import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { createBlobStore } from '../../src/store/blobs.ts';

function scratch(): { root: string; dispose(): void } {
  const root = mkdtempSync(join(tmpdir(), `nova-blobs-${process.pid}-`));
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test('a blob is filed under its sha256, and its bytes are the ones read back', () => {
  const box = scratch();
  try {
    const store = createBlobStore(join(box.root, 'blobs'));
    const bytes = Buffer.from('version: 1\ndefault_profile: standard\n', 'utf8');
    const digest = store.put(bytes);

    assert.equal(digest, sha256Hex(bytes));
    assert.equal(store.path(digest), join(box.root, 'blobs', 'sha256', digest.slice(0, 2), digest));
    assert.equal(existsSync(store.path(digest)), true);
    assert.deepEqual(readFileSync(store.path(digest)), bytes);
    assert.deepEqual(store.get(digest), bytes);

    // The same bytes are one address: writing them twice keeps one file and one name.
    assert.equal(store.put(bytes), digest);
    assert.deepEqual(store.get(digest), bytes);
  } finally {
    box.dispose();
  }
});

test('a blob whose bytes do not match the name it is filed under is refused', () => {
  const box = scratch();
  try {
    const store = createBlobStore(join(box.root, 'blobs'));
    const digest = store.put(Buffer.from('the approved bytes', 'utf8'));

    writeFileSync(store.path(digest), 'not the approved bytes');
    assert.throws(
      () => store.get(digest),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 1,
    );

    rmSync(store.path(digest));
    assert.throws(
      () => store.get(digest),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 1,
    );

    assert.throws(() => store.get('not-a-digest'), /digest/i);
  } finally {
    box.dispose();
  }
});

test('storing the approved bytes again repairs a damaged blob and leaves no temporary file', () => {
  const box = scratch();
  try {
    const store = createBlobStore(join(box.root, 'blobs'));
    const bytes = Buffer.from('the approved bytes', 'utf8');
    const digest = store.put(bytes);

    writeFileSync(store.path(digest), 'the appro');
    assert.equal(store.put(bytes), digest);
    assert.deepEqual(store.get(digest), bytes);
    assert.deepEqual(readdirSync(dirname(store.path(digest))), [digest]);
  } finally {
    box.dispose();
  }
});
