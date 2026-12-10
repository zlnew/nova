import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNovaError } from '../../src/store/errors.ts';
import { resolveStateLayout } from '../../src/service/home.ts';

test('FR-701.1 NOVA_HOME names the state directory and wins over every default', () => {
  const layout = resolveStateLayout({
    env: { NOVA_HOME: '/state/nova', XDG_DATA_HOME: '/xdg', HOME: '/home/owner' },
    cwd: '/work',
  });
  assert.equal(layout.home, '/state/nova');
});

test('FR-701.1 the default state directory sits under XDG_DATA_HOME', () => {
  const layout = resolveStateLayout({ env: { XDG_DATA_HOME: '/xdg', HOME: '/home/owner' }, cwd: '/work' });
  assert.equal(layout.home, '/xdg/nova');
});

test('FR-701.1 without XDG_DATA_HOME the state directory sits under ~/.local/share', () => {
  const layout = resolveStateLayout({ env: { HOME: '/home/owner' }, cwd: '/work' });
  assert.equal(layout.home, '/home/owner/.local/share/nova');
});

test('a relative NOVA_HOME resolves against the current directory', () => {
  const layout = resolveStateLayout({ env: { NOVA_HOME: 'state' }, cwd: '/work/repo' });
  assert.equal(layout.home, '/work/repo/state');
});

test('every path of the state directory hangs off NOVA_HOME', () => {
  const layout = resolveStateLayout({ env: { NOVA_HOME: '/state/nova' }, cwd: '/' });
  assert.equal(layout.database, '/state/nova/nova.db');
  assert.equal(layout.socket, '/state/nova/nova.sock');
  assert.equal(layout.lock, '/state/nova/nova.lock');
  assert.equal(layout.logDirectory, '/state/nova/log');
  assert.equal(layout.logFile, '/state/nova/log/service.log');
  assert.equal(layout.blobs, '/state/nova/blobs');
  assert.equal(layout.clones, '/state/nova/clones');
  assert.equal(layout.runs, '/state/nova/runs');
});

test('without HOME or NOVA_HOME the state directory cannot be resolved', () => {
  assert.throws(
    () => resolveStateLayout({ env: {}, cwd: '/' }),
    (error: unknown) => {
      assert.ok(isNovaError(error));
      assert.equal(error.code, 'INTERNAL');
      assert.match(error.message, /NOVA_HOME/);
      assert.ok(error.hint !== undefined && error.hint.includes('NOVA_HOME'));
      return true;
    },
  );
});
