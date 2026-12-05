import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_LOG_KEEP_FILES,
  DEFAULT_LOG_MAX_BYTES,
  RotatingFile,
} from '../../src/log/rotate.ts';
import { sandbox, type Sandbox } from '../store/helpers.ts';

function files(box: Sandbox, name: string): string[] {
  return [name, `${name}.1`, `${name}.2`, `${name}.3`, `${name}.4`].filter((file) => existsSync(box.path(file)));
}

test('the documented limits are ten megabytes and three files', () => {
  assert.equal(DEFAULT_LOG_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(DEFAULT_LOG_KEEP_FILES, 3);
});

test('the log rotates when the next record would pass the limit', () => {
  const box = sandbox();
  try {
    const log = new RotatingFile({ path: box.path('service.log'), maxBytes: 60, keepFiles: 3 });
    for (let index = 0; index < 6; index += 1) log.write(`record-${index}-0123456789\n`);
    log.close();

    const current = readFileSync(box.path('service.log'), 'utf8');
    assert.match(current, /record-5-0123456789/);
    assert.ok(statSync(box.path('service.log')).size <= 60);
    assert.ok(files(box, 'service.log').length >= 2, 'rotation must archive the previous file');

    const all = files(box, 'service.log').map((file) => readFileSync(box.path(file), 'utf8')).join('');
    assert.match(all, /record-0-0123456789/);
  } finally {
    box.dispose();
  }
});

test('rotation keeps the newest records and drops the oldest file', () => {
  const box = sandbox();
  try {
    const log = new RotatingFile({ path: box.path('service.log'), maxBytes: 12, keepFiles: 3 });
    for (let index = 0; index < 12; index += 1) log.write(`r${index}\n`);
    log.close();

    assert.deepEqual(files(box, 'service.log'), ['service.log', 'service.log.1', 'service.log.2']);
    assert.equal(readFileSync(box.path('service.log'), 'utf8'), 'r11\n');
    assert.equal(readFileSync(box.path('service.log.1'), 'utf8'), 'r8\nr9\nr10\n');
    assert.equal(readFileSync(box.path('service.log.2'), 'utf8'), 'r4\nr5\nr6\nr7\n');
  } finally {
    box.dispose();
  }
});

test('a record larger than the limit is written whole and rotated on the next write', () => {
  const box = sandbox();
  try {
    const log = new RotatingFile({ path: box.path('service.log'), maxBytes: 16, keepFiles: 3 });
    log.write(`${'x'.repeat(64)}\n`);
    log.write('after\n');
    log.close();

    assert.equal(readFileSync(box.path('service.log'), 'utf8'), 'after\n');
    assert.equal(readFileSync(box.path('service.log.1'), 'utf8'), `${'x'.repeat(64)}\n`);
  } finally {
    box.dispose();
  }
});

test('the first write creates the file and its directory', () => {
  const box = sandbox();
  try {
    const path = join(box.root, 'log', 'service.log');
    const log = new RotatingFile({ path });
    log.write('one\n');
    log.close();
    assert.equal(readFileSync(path, 'utf8'), 'one\n');
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    box.dispose();
  }
});

test('writing after close is refused instead of silently dropping the record', () => {
  const box = sandbox();
  try {
    const log = new RotatingFile({ path: box.path('service.log'), maxBytes: 1024, keepFiles: 3 });
    log.write('one\n');
    log.close();
    log.close();
    assert.throws(() => log.write('two\n'), /closed/);
  } finally {
    box.dispose();
  }
});
