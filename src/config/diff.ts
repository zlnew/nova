/**
 * A unified diff of two texts.
 *
 * Enough of the format to be read by a person and by `patch`: file headers, hunks with three
 * lines of context, and one character in front of each line. Nothing is colourised, and an
 * unchanged text produces no hunks at all, so a caller can use the empty result as "no
 * change" without asking twice.
 */

/** What the two sides of the diff are called in its headers. */
export interface DiffLabels {
  readonly from: string;
  readonly to: string;
}

type OpKind = 'equal' | 'delete' | 'insert';

interface Op {
  readonly kind: OpKind;
  readonly text: string;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  // A final newline ends the last line rather than starting an empty one.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** The longest common subsequence walk, as a list of equal, deleted and inserted lines. */
function operations(before: readonly string[], after: readonly string[]): Op[] {
  const rows = before.length;
  const columns = after.length;
  const width = columns + 1;
  // lengths[i * width + j] is the LCS length of before[i..] and after[j..].
  const lengths = new Int32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        before[i] === after[j]
          ? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (before[i] === after[j]) {
      ops.push({ kind: 'equal', text: before[i] as string });
      i += 1;
      j += 1;
    } else if ((lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0)) {
      ops.push({ kind: 'delete', text: before[i] as string });
      i += 1;
    } else {
      ops.push({ kind: 'insert', text: after[j] as string });
      j += 1;
    }
  }
  for (; i < rows; i += 1) ops.push({ kind: 'delete', text: before[i] as string });
  for (; j < columns; j += 1) ops.push({ kind: 'insert', text: after[j] as string });
  return ops;
}

function consumesOld(kind: OpKind): boolean {
  return kind !== 'insert';
}

function consumesNew(kind: OpKind): boolean {
  return kind !== 'delete';
}

/**
 * A unified diff, ending with a newline; an empty string when the texts are equal.
 *
 * `from` and `to` label the two sides, for example `nova.yaml (approved 1a2b3c4d)`.
 */
export function unifiedDiff(before: string, after: string, labels: DiffLabels, context = 3): string {
  const ops = operations(splitLines(before), splitLines(after));
  const changed = ops.map((op, index) => (op.kind === 'equal' ? -1 : index)).filter((index) => index >= 0);
  if (changed.length === 0) return '';

  // Old and new line numbers of the position just before each op, 0-based.
  const oldBefore = new Int32Array(ops.length + 1);
  const newBefore = new Int32Array(ops.length + 1);
  for (const [index, op] of ops.entries()) {
    oldBefore[index + 1] = (oldBefore[index] ?? 0) + (consumesOld(op.kind) ? 1 : 0);
    newBefore[index + 1] = (newBefore[index] ?? 0) + (consumesNew(op.kind) ? 1 : 0);
  }

  // Change groups closer than the context they would share become one hunk.
  const groups: Array<readonly [number, number]> = [];
  let start = changed[0] as number;
  let end = start;
  for (const index of changed.slice(1)) {
    if (index - end - 1 <= context * 2) {
      end = index;
    } else {
      groups.push([start, end]);
      start = index;
      end = index;
    }
  }
  groups.push([start, end]);

  const out: string[] = [`--- ${labels.from}`, `+++ ${labels.to}`];
  for (const [first, last] of groups) {
    const from = Math.max(0, first - context);
    const to = Math.min(ops.length - 1, last + context);
    let oldCount = 0;
    let newCount = 0;
    for (let index = from; index <= to; index += 1) {
      const kind = (ops[index] as Op).kind;
      if (consumesOld(kind)) oldCount += 1;
      if (consumesNew(kind)) newCount += 1;
    }
    const oldStart = (oldBefore[from] ?? 0) + (oldCount === 0 ? 0 : 1);
    const newStart = (newBefore[from] ?? 0) + (newCount === 0 ? 0 : 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let index = from; index <= to; index += 1) {
      const op = ops[index] as Op;
      const sign = op.kind === 'equal' ? ' ' : op.kind === 'delete' ? '-' : '+';
      out.push(`${sign}${op.text}`);
    }
  }
  return `${out.join('\n')}\n`;
}
