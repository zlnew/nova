import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { MAX_TEXT_FILE_BYTES, readRepoFile } from '../../src/core/files.ts';

/** A repo root with one file in it, and a way to clean up after. */
function repoWith(write: (root: string) => void): { root: string; close(): void } {
  const root = mkdtempSync(join(tmpdir(), `nova-files-${process.pid}-`));
  try {
    write(root);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return { root, close: () => rmSync(root, { recursive: true, force: true }) };
}

function exitCodeOf(error: unknown): number | undefined {
  return (error as { exitCode?: number }).exitCode;
}

test('a file inside the repo is read as its bytes, their sha256 and its text', () => {
  const repo = repoWith((root) => {
    mkdirSync(join(root, 'docs/specs'), { recursive: true });
    writeFileSync(join(root, 'docs/specs/a.md'), '# a\n');
  });
  try {
    const file = readRepoFile(repo.root, 'docs/specs/a.md');
    assert.equal(file.path, 'docs/specs/a.md');
    assert.equal(file.text, '# a\n');
    assert.deepEqual([...file.bytes], [...Buffer.from('# a\n', 'utf8')]);
    assert.equal(file.digest, sha256Hex(file.bytes));
  } finally {
    repo.close();
  }
});

test('a symlinked folder, and a symlinked file, are refused and never followed', () => {
  const repo = repoWith((root) => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.md'), '# outside\n');
    symlinkSync(outside, join(root, 'docs/specs'), 'dir');
    writeFileSync(join(root, 'direct.md'), '# inside\n');
    symlinkSync(join(outside, 'secret.md'), join(root, 'linked.md'));
  });
  try {
    assert.throws(
      () => readRepoFile(repo.root, 'docs/specs/secret.md'),
      (error: unknown) => exitCodeOf(error) === 4 && /symbolic link/.test(String((error as Error).message)),
    );
    assert.throws(
      () => readRepoFile(repo.root, 'linked.md'),
      (error: unknown) => exitCodeOf(error) === 4 && /symbolic link/.test(String((error as Error).message)),
    );
    // A file that only looks like an ordinary one is still read.
    assert.equal(readRepoFile(repo.root, 'direct.md').text, '# inside\n');
  } finally {
    repo.close();
  }
});

test('a FIFO is refused instead of waited on', () => {
  const repo = repoWith((root) => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    const made = spawnSync('mkfifo', [join(root, 'docs/pipe.md')], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
  });
  try {
    // A reader that opened the FIFO would block here forever, so the read runs in a child
    // whose timeout reports the hang instead of stopping the suite.
    const entry = new URL('../../src/core/files.ts', import.meta.url).pathname;
    const script = `import { readRepoFile } from ${JSON.stringify(entry)};
try {
  readRepoFile(${JSON.stringify(repo.root)}, 'docs/pipe.md');
  console.log('read it');
} catch (error) {
  console.log('refused', error.exitCode, error.message);
}`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(child.signal, null, `the reader blocked on the FIFO: ${child.stdout}${child.stderr}`);
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /^refused 4 .*not a regular file/m);
  } finally {
    repo.close();
  }
});

test('a folder, and a file larger than the limit, are refused', () => {
  const repo = repoWith((root) => {
    mkdirSync(join(root, 'docs/specs'), { recursive: true });
    writeFileSync(join(root, 'docs/specs/big.md'), '');
    truncateSync(join(root, 'docs/specs/big.md'), MAX_TEXT_FILE_BYTES + 1);
  });
  try {
    assert.throws(
      () => readRepoFile(repo.root, 'docs/specs'),
      (error: unknown) => exitCodeOf(error) === 4 && /not a regular file/.test(String((error as Error).message)),
    );
    assert.throws(
      () => readRepoFile(repo.root, 'docs/specs/big.md'),
      (error: unknown) =>
        exitCodeOf(error) === 4 &&
        /larger than 1 MiB/.test(String((error as Error).message)) &&
        new RegExp(String(MAX_TEXT_FILE_BYTES + 1)).test(String((error as Error).message)),
    );
    assert.throws(
      () => readRepoFile(repo.root, 'docs/specs/big.md', { maxBytes: 8 }),
      (error: unknown) => exitCodeOf(error) === 4 && /larger than 8 bytes/.test(String((error as Error).message)),
    );
  } finally {
    repo.close();
  }
});

test('text that is not valid UTF-8 is refused, never replaced', () => {
  const repo = repoWith((root) => {
    writeFileSync(join(root, 'bad.md'), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
  });
  try {
    assert.throws(
      () => readRepoFile(repo.root, 'bad.md'),
      (error: unknown) => exitCodeOf(error) === 4 && /not valid UTF-8/.test(String((error as Error).message)),
    );
  } finally {
    repo.close();
  }
});

test('a missing file is not found, and a path out of the repo is refused', () => {
  const repo = repoWith((root) => {
    writeFileSync(join(root, 'here.md'), '# here\n');
  });
  try {
    assert.throws(
      () => readRepoFile(repo.root, 'absent.md'),
      (error: unknown) => exitCodeOf(error) === 3 && /There is no absent\.md/.test(String((error as Error).message)),
    );
    assert.throws(
      () => readRepoFile(repo.root, '../here.md'),
      (error: unknown) => exitCodeOf(error) === 4 && /outside the repo/.test(String((error as Error).message)),
    );
    assert.throws(() => readRepoFile(repo.root, '/etc/passwd'), (error: unknown) => exitCodeOf(error) === 2);
  } finally {
    repo.close();
  }
});
