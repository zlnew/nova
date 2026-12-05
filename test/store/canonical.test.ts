import assert from 'node:assert/strict';
import { describe, it, test } from 'node:test';
import {
  GENESIS_PREV_HASH,
  canonicalBytes,
  canonicalHash,
  canonicalJson,
  eventHash,
  sha256Hex,
} from '../../src/core/canonical.ts';

/** The fixed vectors of the canonical-JSON contract. */
const VECTORS = [
  {
    name: 'nested object',
    value: { b: 1, a: [true, null, 'x'], c: { é: 'ü', A: 2 } },
    canonical: '{"a":[true,null,"x"],"b":1,"c":{"A":2,"é":"ü"}}',
    sha: '0b11e9f83c0f1092bdb83f0f1bfe6457458995352040e630e11ebdbbcf68eb0c',
  },
  {
    name: 'package core',
    value: { task: 'NV-1', requirements: [] },
    canonical: '{"requirements":[],"task":"NV-1"}',
    sha: 'dcd3ed8405049e5a27b773ac577b49e1a6854c9d09a9265076413f1da3489ef0',
  },
] as const;

/** The first recorded event: service start with an empty subject and data. */
const FIRST_EVENT = {
  seq: 1,
  at: '2026-12-05T00:00:00.000Z',
  actor: 'service',
  route: 'service',
  type: 'service.started',
  subject: '',
  data: {},
} as const;

test('NFR-05.1 canonical JSON and the core hash match the fixed test vectors', () => {
  for (const vector of VECTORS) {
    assert.equal(canonicalJson(vector.value), vector.canonical, vector.name);
    assert.equal(canonicalHash(vector.value), vector.sha, vector.name);
  }

  const canonicalEvent =
    '{"actor":"service","at":"2026-12-05T00:00:00.000Z","data":{},"route":"service",' +
    '"seq":1,"subject":"","type":"service.started"}';
  assert.equal(canonicalJson(FIRST_EVENT), canonicalEvent);
  assert.equal(
    eventHash(GENESIS_PREV_HASH, FIRST_EVENT),
    '70cf00f4f3dc8cd5e3f373892ddee479d717c0734015037fef454b891c61b5e6',
  );
  assert.equal(GENESIS_PREV_HASH, '0'.repeat(64));
});

test('NFR-05.1 the event hash chains the previous hash with a newline', () => {
  const prev = 'a'.repeat(64);
  assert.equal(eventHash(prev, FIRST_EVENT), sha256Hex(`${prev}\n${canonicalJson(FIRST_EVENT)}`));
  assert.notEqual(eventHash(prev, FIRST_EVENT), eventHash(GENESIS_PREV_HASH, FIRST_EVENT));
});

describe('core/canonical', () => {
  it('emits no whitespace and no trailing newline', () => {
    const text = canonicalJson({ b: [1, 2], a: { d: true, c: false } });
    assert.equal(text, '{"a":{"c":false,"d":true},"b":[1,2]}');
    assert.equal(/\s/.test(text), false);
  });

  it('sorts keys by UTF-16 code units, not by locale', () => {
    const text = canonicalJson({ Z: 1, a: 2, ä: 3, '😀': 4, '\uFFFD': 5 });
    const keys = Object.keys(JSON.parse(text) as Record<string, unknown>);
    assert.deepEqual(keys, ['Z', 'a', 'ä', '😀', '\uFFFD']);
  });

  it('writes strings exactly as JSON.stringify does', () => {
    const awkward = { s: 'quote " backslash \\ newline \n tab \t control \u0001 é 😀' };
    assert.equal(canonicalJson(awkward), JSON.stringify(awkward));
    assert.equal(canonicalJson('\u0000'), '"\\u0000"');
  });

  it('drops undefined object members and keeps null array slots', () => {
    assert.equal(canonicalJson({ a: 1, b: undefined, c: null }), '{"a":1,"c":null}');
    assert.equal(canonicalJson([1, undefined, 2]), '[1,null,2]');
    assert.equal(canonicalJson({ nested: { keep: undefined, stay: 1 } }), '{"nested":{"stay":1}}');
  });

  it('rejects integers that cannot be written exactly', () => {
    for (const value of [2 ** 53, 1e21, -(2 ** 53)]) {
      assert.throws(() => canonicalJson(value), /integer/i, `rejects ${String(value)}`);
    }
    assert.equal(canonicalJson(Number.MAX_SAFE_INTEGER), '9007199254740991');
  });

  it('accepts integers only', () => {
    assert.equal(canonicalJson(0), '0');
    assert.equal(canonicalJson(-12), '-12');
    assert.equal(canonicalJson(Number.MAX_SAFE_INTEGER), String(Number.MAX_SAFE_INTEGER));
    for (const value of [1.5, -0.25, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.5]) {
      assert.throws(() => canonicalJson(value), /integer/i, `rejects ${String(value)}`);
    }
  });

  it('rejects values JSON cannot represent', () => {
    assert.throws(() => canonicalJson(undefined), /cannot|represent|undefined/i);
    assert.throws(() => canonicalJson({ big: 1n }), /cannot|represent|bigint/i);
    assert.throws(() => canonicalJson({ fn: () => 1 }), /cannot|represent|function/i);
    assert.throws(() => canonicalJson(new Date()), /cannot|represent|Date/i);
  });

  it('encodes output as UTF-8 bytes', () => {
    assert.deepEqual([...canonicalBytes({ é: 'ü' })], [
      0x7b, 0x22, 0xc3, 0xa9, 0x22, 0x3a, 0x22, 0xc3, 0xbc, 0x22, 0x7d,
    ]);
    assert.equal(canonicalHash({ é: 'ü' }), sha256Hex('{"é":"ü"}'));
  });

  it('hashes the empty string to the known sha256', () => {
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('returns lowercase hex of 64 characters', () => {
    const hash = canonicalHash({ a: 1 });
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(sha256Hex('é'), sha256Hex(new TextEncoder().encode('é')));
  });
});
