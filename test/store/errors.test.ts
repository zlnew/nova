import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXIT_CODES,
  NovaError,
  isNovaError,
  toNovaError,
  type NovaErrorCode,
} from '../../src/store/errors.ts';
import {
  CONFLICT,
  DECISION_REFUSED,
  INTERNAL,
  NOT_FOUND,
  REFUSED,
  SERVICE,
  USAGE,
  conflictError,
  decisionRefusedError,
  internalError,
  notFoundError,
  refusedError,
  serviceError,
  usageError,
} from '../../src/core/errors.ts';

/** The codes and exit codes fixed by the CLI contract. */
const EXPECTED_EXITS: ReadonlyArray<readonly [NovaErrorCode, number]> = [
  ['USAGE', 2],
  ['NOT_FOUND', 3],
  ['REFUSED', 4],
  ['CONFLICT', 4],
  ['SERVICE', 5],
  ['DECISION_REFUSED', 6],
  ['INTERNAL', 1],
];

describe('store/errors', () => {
  it('maps every error code to its documented exit code', () => {
    for (const [code, exit] of EXPECTED_EXITS) {
      assert.equal(EXIT_CODES[code], exit, `${code} exits ${exit}`);
    }
    assert.deepEqual(Object.keys(EXIT_CODES).sort(), EXPECTED_EXITS.map(([code]) => code).sort());
  });

  it('carries code, exit code, message and hint', () => {
    const error = new NovaError('NOT_FOUND', 'no such task', { hint: 'run nova task list' });
    assert.equal(error.code, 'NOT_FOUND');
    assert.equal(error.exitCode, 3);
    assert.equal(error.message, 'no such task');
    assert.equal(error.hint, 'run nova task list');
    assert.equal(error.name, 'NovaError');
    assert.ok(error instanceof Error);
    assert.ok(error instanceof NovaError);
  });

  it('defaults the hint to undefined when it is omitted', () => {
    const error = new NovaError('REFUSED', 'not allowed');
    assert.equal(error.hint, undefined);
    assert.equal(error.exitCode, 4);
  });

  it('serializes to the error payload of the JSON envelope', () => {
    const error = new NovaError('USAGE', 'unknown flag --nope', { hint: 'run nova --help' });
    assert.deepEqual(error.toJSON(), {
      code: 'USAGE',
      message: 'unknown flag --nope',
      hint: 'run nova --help',
    });
    const bare = new NovaError('CONFLICT', 'lease held');
    assert.deepEqual(bare.toJSON(), { code: 'CONFLICT', message: 'lease held' });
  });

  it('keeps a cause for debugging without leaking it into the envelope', () => {
    const cause = new Error('sqlite exploded');
    const error = new NovaError('INTERNAL', 'database failure', { cause });
    assert.equal(error.cause, cause);
    assert.deepEqual(Object.keys(error.toJSON()), ['code', 'message']);
  });

  it('narrows only NovaError instances', () => {
    assert.equal(isNovaError(new NovaError('INTERNAL', 'x')), true);
    assert.equal(isNovaError(new Error('plain')), false);
    assert.equal(isNovaError('nope'), false);
  });

  it('wraps unknown failures as INTERNAL exit 1 and passes NovaError through', () => {
    const cause = new Error('kaboom');
    const wrapped = toNovaError(cause);
    assert.equal(wrapped.code, 'INTERNAL');
    assert.equal(wrapped.exitCode, 1);
    assert.equal(wrapped.cause, cause);

    const custom = toNovaError(cause, 'cannot open the database');
    assert.equal(custom.message, 'cannot open the database');

    const passthrough = new NovaError('NOT_FOUND', 'missing');
    assert.equal(toNovaError(passthrough), passthrough);
    assert.equal(toNovaError('a string').exitCode, 1);
  });
});

describe('core/errors', () => {
  const cases: ReadonlyArray<readonly [NovaError, NovaErrorCode, number]> = [
    [usageError('bad input'), 'USAGE', 2],
    [notFoundError('missing'), 'NOT_FOUND', 3],
    [refusedError('refused'), 'REFUSED', 4],
    [conflictError('conflict'), 'CONFLICT', 4],
    [serviceError('down'), 'SERVICE', 5],
    [decisionRefusedError('wrong digest'), 'DECISION_REFUSED', 6],
    [internalError('boom'), 'INTERNAL', 1],
  ];

  it('builds typed errors with the canonical code and exit code', () => {
    for (const [error, code, exitCode] of cases) {
      assert.ok(error instanceof NovaError, `${code} is a NovaError`);
      assert.equal(error.code, code);
      assert.equal(error.exitCode, exitCode);
    }
  });

  it('exposes the codes as constants that match the exit table', () => {
    assert.equal(USAGE, 'USAGE');
    assert.equal(NOT_FOUND, 'NOT_FOUND');
    assert.equal(REFUSED, 'REFUSED');
    assert.equal(CONFLICT, 'CONFLICT');
    assert.equal(SERVICE, 'SERVICE');
    assert.equal(DECISION_REFUSED, 'DECISION_REFUSED');
    assert.equal(INTERNAL, 'INTERNAL');
    for (const constant of [USAGE, NOT_FOUND, REFUSED, CONFLICT, SERVICE, DECISION_REFUSED, INTERNAL]) {
      assert.equal(typeof EXIT_CODES[constant], 'number');
    }
  });

  it('passes a hint through and omits it when absent', () => {
    assert.equal(usageError('bad input', 'run nova --help').hint, 'run nova --help');
    assert.equal(usageError('bad input').hint, undefined);
  });
});
