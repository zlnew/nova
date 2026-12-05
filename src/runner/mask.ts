/**
 * Keeping a declared value out of what is stored.
 *
 * A check declares env names, the values come from the service's environment, and whatever the
 * check prints or writes into its report ends up in the store as evidence. A value such as a
 * database URL, a password or a token must not travel with it, so every non-empty declared
 * value is replaced by `***` before any byte is kept.
 *
 * The replacement is done on bytes, over the whole kept output rather than stream by stream,
 * so a value split across two writes is still one value: a check that prints half of it, does
 * something else, then prints the rest leaves nothing behind. Matching is longest-first at each
 * position, so a value that is part of a longer one cannot leave a tail of the longer value
 * behind, and the scan walks the output once — the cost grows with the output, never faster.
 *
 * Output is bounded: only the first `limit` bytes are kept. A value cut by that limit leaves a
 * prefix that is still part of the value, and a prefix of a secret is a secret, so the tail
 * that prefixes a value is dropped with the rest.
 */
const MASK = Buffer.from('***', 'utf8');

/** The values to mask, as bytes, longest first so a longer value wins at a position. */
function secretBytes(values: readonly string[]): Buffer[] {
  const seen = new Set<string>();
  const secrets: Buffer[] = [];
  for (const value of values) {
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    secrets.push(Buffer.from(value, 'utf8'));
  }
  return secrets.sort((left, right) => right.length - left.length);
}

/** Replaces every occurrence of every value by `***`. */
export function maskBytes(bytes: Buffer, values: readonly string[]): Buffer {
  const secrets = secretBytes(values);
  if (secrets.length === 0 || bytes.length === 0) return bytes;

  const pieces: Buffer[] = [];
  let start = 0;
  let index = 0;
  while (index < bytes.length) {
    let matched: Buffer | null = null;
    for (const secret of secrets) {
      if (bytes.length - index < secret.length) continue;
      if (bytes.compare(secret, 0, secret.length, index, index + secret.length) === 0) {
        matched = secret;
        break;
      }
    }
    if (matched === null) {
      index += 1;
      continue;
    }
    if (index > start) pieces.push(bytes.subarray(start, index));
    pieces.push(MASK);
    index += matched.length;
    start = index;
  }
  if (pieces.length === 0) return bytes;
  pieces.push(bytes.subarray(start));
  return Buffer.concat(pieces);
}

/** The length of the longest tail of `bytes` that is the beginning but not the whole of a value. */
function trailingPrefix(bytes: Buffer, secrets: readonly Buffer[]): number {
  let longest = 0;
  for (const secret of secrets) {
    const most = Math.min(secret.length - 1, bytes.length);
    for (let length = most; length > longest; length -= 1) {
      if (bytes.compare(secret, 0, length, bytes.length - length, bytes.length) === 0) {
        longest = length;
        break;
      }
    }
  }
  return longest;
}

/**
 * The masked bytes to store, never longer than `limit`.
 *
 * A value replaced by three characters can grow the text, so the limit is applied again after
 * masking; masking has already run, so cutting the end can cut a `***`, never a value.
 */
export function maskedForStore(bytes: Buffer, values: readonly string[], truncated: boolean): Buffer {
  const secrets = secretBytes(values);
  let masked = maskBytes(bytes, values);
  if (truncated && masked.length > 0) {
    const cut = trailingPrefix(masked, secrets);
    if (cut > 0) masked = masked.subarray(0, masked.length - cut);
  }
  return masked;
}

/** One check's output: bounded on the way in, masked and bounded on the way out. */
export interface OutputBuffer {
  /** How many bytes are kept. */
  readonly limit: number;
  /** Adds what a stream wrote; anything over the limit is dropped. */
  push(chunk: Buffer): void;
  /** Whether output was dropped. */
  truncated(): boolean;
  /** The bytes to store: masked, and no longer than the limit. */
  masked(values: readonly string[]): Buffer;
}

/** An empty buffer that keeps at most `limit` bytes of what it is given. */
export function createOutputBuffer(limit: number): OutputBuffer {
  const chunks: Buffer[] = [];
  let size = 0;
  let dropped = false;

  return {
    limit,
    push: (chunk) => {
      if (chunk.length === 0) return;
      const room = limit - size;
      if (room <= 0) {
        dropped = true;
        return;
      }
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size = limit;
        dropped = true;
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    },
    truncated: () => dropped,
    masked: (values) => maskedForStore(Buffer.concat(chunks, size), values, dropped),
  };
}
