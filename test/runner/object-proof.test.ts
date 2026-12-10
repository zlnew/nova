/**
 * The objects a checkout reads, and the proof that they are the objects they claim to be.
 *
 * A check runs in a worktree of the clone the next run checks out from, so it can write a file
 * under `objects/` itself: a blob stored under one id whose content is another's, or an empty
 * file where an object belongs. git reads a loose object without checking that its content hashes
 * to the name it was looked up by, so without a proof of its own nova would run a check on
 * content that was never submitted, and record a verdict for it. Each test writes such an object
 * the way a check can and then asks a run what it checked out.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { check, fixture, type Fixture } from './helpers.ts';

const COMMITTED = 'committed bytes\n';
const FORGED = 'forged bytes\n';

/** Where git keeps one loose object of the clone. */
function loosePath(f: Fixture, id: string): string {
  return join(f.bare(), 'objects', id.slice(0, 2), id.slice(2));
}

/** A blob stored under `id` whose content is `body`, the way a check would write it. */
function forge(f: Fixture, id: string, body: string): void {
  const path = loosePath(f, id);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  writeFileSync(path, deflateSync(Buffer.from(`blob ${String(Buffer.byteLength(body))}\u0000${body}`)), {
    mode: 0o444,
  });
}

/** The content of the file the run checked out, read while the checkout is still there. */
interface Checkout {
  readonly content: string;
}

/** Runs `head` and hands back the content of `src/feature.txt` from the checkout it made. */
async function runAndRead(f: Fixture, head: string, targetTip: string) {
  const seen: { content: string | null } = { content: null };
  const result = await f.run({
    head,
    targetTip,
    checks: [check('read', 'cat src/feature.txt')],
    deps: {
      store: (evidence) => {
        const file = join(f.layout.runs, evidence.run_id, 'wt', 'src', 'feature.txt');
        seen.content = existsSync(file) ? readFileSync(file, 'utf8') : null;
      },
    },
  });
  return { result, seen: seen as Checkout & { content: string | null } };
}

test('an object whose content does not hash to its id is replaced before a checkout reads it', async () => {
  const f = fixture();
  try {
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const head = f.commit('feature/x', tip, { 'src/feature.txt': COMMITTED }, 'feature work');

    const first = await f.run({ head: tip, targetTip: tip });
    assert.equal(first.failure, null);

    const blob = f.git(f.bare(), ['rev-parse', `${head}:src/feature.txt`]).trim();
    assert.equal(existsSync(loosePath(f, blob)), true, 'the object is in the clone as a loose file');
    forge(f, blob, FORGED);

    const { result, seen } = await runAndRead(f, head, tip);
    assert.equal(result.failure, null, 'the run could repair the object and go on');
    assert.equal(seen.content, COMMITTED, 'the checkout holds the bytes that were submitted');
    assert.equal(result.checks[0]?.result, 'PASS');
  } finally {
    f.dispose();
  }
});

test('an empty object in the clone is replaced rather than checked out', async () => {
  const f = fixture();
  try {
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const head = f.commit('feature/x', tip, { 'src/feature.txt': COMMITTED }, 'feature work');

    const first = await f.run({ head: tip, targetTip: tip });
    assert.equal(first.failure, null);

    const blob = f.git(f.bare(), ['rev-parse', `${head}:src/feature.txt`]).trim();
    const path = loosePath(f, blob);
    assert.equal(existsSync(path), true);
    rmSync(path, { force: true });
    writeFileSync(path, '', { mode: 0o444 });

    const { result, seen } = await runAndRead(f, head, tip);
    assert.equal(result.failure, null, 'an empty object is repaired by fetching it again');
    assert.equal(seen.content, COMMITTED);
    assert.equal(result.checks[0]?.result, 'PASS');
  } finally {
    f.dispose();
  }
});

test('an object that cannot be repaired fails the run with its id, and no check judges anything', async () => {
  const f = fixture();
  try {
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const head = f.commit('feature/x', tip, { 'src/feature.txt': COMMITTED }, 'feature work');

    const first = await f.run({ head: tip, targetTip: tip });
    assert.equal(first.failure, null);

    const blob = f.git(f.bare(), ['rev-parse', `${head}:src/feature.txt`]).trim();
    // The clone holds a file under the id, and the remote can no longer say what belongs there.
    forge(f, blob, FORGED);
    const upstream = join(f.upstream, 'objects', blob.slice(0, 2), blob.slice(2));
    assert.equal(existsSync(upstream), true, 'the remote holds the object as a loose file');
    rmSync(upstream, { force: true });

    const { result, seen } = await runAndRead(f, head, tip);
    assert.notEqual(result.failure, null, 'a run that cannot prove an object decides nothing');
    assert.match(String(result.failure), new RegExp(blob));
    assert.equal(seen.content, null, 'no checkout was made');
    assert.deepEqual(result.checks, [], 'no check ran on content that was never submitted');
    assert.equal(result.merge, null);
  } finally {
    f.dispose();
  }
});

test('an object only a second merge base holds is proved too, so a forgery there cannot change a merge', async () => {
  const f = fixture();
  try {
    const seed = join(f.root, 'seed');
    const b0 = f.commit('base0', 'main', { 'f.txt': 'Y\n' }, 'base');
    const a1 = f.commit('a', b0, { 'other.txt': 'o\n' }, 'a1');
    const c1 = f.commit('c', b0, { 'f.txt': 'X\n' }, 'c1');

    // Each side merged the other's first commit, so the two have two common ancestors.
    f.git(seed, ['checkout', '--quiet', '-B', 'feature/x', a1]);
    f.git(seed, ['merge', '--quiet', '--no-ff', '-m', 'head takes c1', c1]);
    writeFileSync(join(seed, 'f.txt'), 'HEAD\n');
    f.git(seed, ['commit', '--quiet', '-am', 'head work']);
    const head = f.git(seed, ['rev-parse', 'HEAD']).trim();
    f.git(seed, ['checkout', '--quiet', '-B', 'tgt', c1]);
    f.git(seed, ['merge', '--quiet', '--no-ff', '-m', 'target takes a1', a1]);
    writeFileSync(join(seed, 'f.txt'), 'TARGET\n');
    f.git(seed, ['commit', '--quiet', '-am', 'target work']);
    const tip = f.git(seed, ['rev-parse', 'HEAD']).trim();
    f.git(seed, ['push', '--quiet', 'origin', 'feature/x', 'tgt']);

    const honest = await f.run({ head, targetTip: tip });
    assert.equal(honest.failure, null);
    assert.equal((honest.merge as { kind?: unknown } | null)?.kind, 'conflict', 'the two sides changed f.txt differently');

    // The blob only c1 holds is read through the merge of the two bases. Forged, it makes the
    // virtual ancestor say what the head says, and the conflict goes away.
    const blob = f.git(f.bare(), ['rev-parse', `${c1}:f.txt`]).trim();
    assert.equal(existsSync(loosePath(f, blob)), true, 'the object is in the clone as a loose file');
    forge(f, blob, 'HEAD\n');

    const again = await f.run({ head, targetTip: tip });
    assert.equal((again.merge as { kind?: unknown } | null)?.kind, 'conflict', 'the merge reads the object the remote holds');
  } finally {
    f.dispose();
  }
});
