import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RotatingFile } from '../../src/log/rotate.ts';
import { sandbox, startService } from './helpers.ts';

const TEN_MEGABYTES = 10 * 1024 * 1024;

interface LogLine {
  at: string;
  level: string;
  event: string;
  pid?: number;
}

function lines(path: string): LogLine[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LogLine);
}

test('NFR-11.2 the service writes JSON lines to the state directory log', async () => {
  const box = sandbox();
  const service = await startService(box.home);
  const logFile = join(box.home, 'log', 'service.log');
  try {
    assert.ok(existsSync(logFile));
    const started = lines(logFile);
    assert.ok(started.length >= 1);
    assert.equal(started[0]?.event, 'service.started');
    assert.equal(started[0]?.pid, service.child.pid);
    assert.match(started[0]?.at ?? '', /^\d{4}-\d\d-\d\dT/);
    assert.match(started[0]?.level ?? '', /^info$/);
  } finally {
    await service.stop();
  }

  try {
    const stopped = lines(logFile);
    assert.ok(
      stopped.some((line) => line.event === 'service.stopped'),
      'a clean stop is logged',
    );
  } finally {
    box.dispose();
  }
});

test('NFR-11.2 the log rotates at ten megabytes and keeps three files', () => {
  const box = sandbox();
  try {
    const path = box.path('log', 'service.log');
    const log = new RotatingFile({ path });
    const record = `${'x'.repeat(1024 * 1024)}\n`;
    for (let index = 0; index < 24; index += 1) log.write(record);
    log.close();

    const rotated = [path, `${path}.1`, `${path}.2`, `${path}.3`].filter((file) => existsSync(file));
    assert.deepEqual(
      rotated.map((file) => file.slice(path.length)),
      ['', '.1', '.2'],
      'three files: the current log and two rotated ones',
    );
    assert.ok(statSync(path).size <= TEN_MEGABYTES);
    assert.ok(statSync(`${path}.1`).size <= TEN_MEGABYTES);
  } finally {
    box.dispose();
  }
});
