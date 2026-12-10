/**
 * What a prepared decision looks like on a terminal.
 *
 * Plain text, no colour, no wrapping decision: `facts` is flattened into `key: value` lines
 * with nested objects and arrays written as dotted paths, and a multi-line value such as a
 * diff is printed as a block. The digest is shown because the owner types it back; nothing
 * else here is part of what the digest covers.
 */
import type { ShownDecision } from './kinds.ts';

/** A scalar as one line of text. */
function scalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? String(value);
}

function flatten(prefix: string, value: unknown, lines: string[]): void {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${prefix}: []`);
      return;
    }
    for (const [index, item] of value.entries()) flatten(`${prefix}[${index}]`, item, lines);
    return;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : 1));
    if (entries.length === 0) {
      lines.push(`${prefix}: {}`);
      return;
    }
    for (const [key, member] of entries) flatten(prefix === '' ? key : `${prefix}.${key}`, member, lines);
    return;
  }
  if (typeof value === 'string' && value.includes('\n')) {
    lines.push(`${prefix}:`);
    for (const line of value.split('\n')) lines.push(`    ${line}`);
    return;
  }
  lines.push(`${prefix}: ${scalar(value)}`);
}

/** Every fact of a shown document as indented lines. */
export function renderFacts(shown: ShownDecision): string {
  const lines: string[] = [];
  flatten('', shown.facts, lines);
  return lines.map((line) => `  ${line}`).join('\n');
}

/**
 * The whole terminal view of a decision: what it is about, how long it lasts, the digest, and
 * the facts. Ends with a newline; the caller prints the prompt after it.
 */
export function renderDecision(shown: ShownDecision, digest: string, expiresAt: string): string {
  return [
    `Decision: ${shown.kind}`,
    `Subject:  ${shown.subject}`,
    `Expires:  ${expiresAt}`,
    `Digest:   ${digest}`,
    '',
    'What this decides:',
    renderFacts(shown),
    '',
  ].join('\n');
}
