/**
 * Canonical JSON and content hashing.
 *
 * Everything Nova freezes as an input or proves as an output is hashed in this
 * one form, so two processes on two platforms agree on the digest:
 *
 * - object members sorted by UTF-16 code units, no whitespace;
 * - strings written as `JSON.stringify` writes them;
 * - integers only (a fractional number, NaN or Infinity is a bug, not data);
 * - members whose value is `undefined` dropped; an `undefined` array slot is
 *   written as `null`, exactly as JSON does;
 * - UTF-8 bytes for hashing.
 */
import { createHash } from 'node:crypto';
import { NovaError } from '../store/errors.ts';

/** The `prev_hash` of the first event in a hash chain. */
export const GENESIS_PREV_HASH = '0'.repeat(64);

function describe(value: unknown): string {
  if (value === undefined) return 'undefined';
  switch (typeof value) {
    case 'function':
      return 'a function';
    case 'bigint':
      return 'a bigint';
    case 'symbol':
      return 'a symbol';
    default:
      break;
  }
  const name = (value as { constructor?: { name?: string } }).constructor?.name;
  return name === undefined ? 'this value' : `a ${name}`;
}

function unsupported(value: unknown): NovaError {
  return new NovaError('INTERNAL', `canonical JSON cannot represent ${describe(value)}`);
}

function encode(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : encode(item))).join(',')}]`;
  }
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new NovaError('INTERNAL', `canonical JSON accepts integers only, got ${String(value)}`);
      }
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw unsupported(value);
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw unsupported(value);

  const record = value as Record<string, unknown>;
  const members: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const member = record[key];
    if (member === undefined) continue;
    members.push(`${JSON.stringify(key)}:${encode(member)}`);
  }
  return `{${members.join(',')}}`;
}

/** Canonical JSON text for `value`. */
export function canonicalJson(value: unknown): string {
  return encode(value);
}

/** Canonical JSON as the UTF-8 bytes that are hashed and stored. */
export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJson(value));
}

/** Lowercase hex sha256 of a string (UTF-8) or of raw bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Lowercase hex sha256 of the canonical form of `value`. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalBytes(value));
}

/** Hash of one chain entry: `sha256(prev_hash + "\n" + canonical(event))`. */
export function eventHash(prevHash: string, event: unknown): string {
  return sha256Hex(`${prevHash}\n${canonicalJson(event)}`);
}
