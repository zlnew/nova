/**
 * Human-mode rendering helpers.
 *
 * Tables and detail blocks only: no banners, no colour, so the same bytes are usable in a
 * log or a pipe.
 */

/** Renders an aligned table, always ending with a newline. */
export function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const render = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => (cell ?? '').padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd();
  return `${[render(headers), ...rows.map(render)].join('\n')}\n`;
}

/** Renders `key: value` lines aligned on the colon, always ending with a newline. */
export function detail(pairs: readonly (readonly [string, string | number | null | undefined])[]): string {
  const width = Math.max(0, ...pairs.map(([key]) => key.length));
  const lines = pairs.map(([key, value]) => `${`${key}:`.padEnd(width + 2)}${orDash(value)}`.trimEnd());
  return `${lines.join('\n')}\n`;
}

/** Ids are ULIDs; people read and type the first 8 characters. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** Human label for a nullable scalar. */
export function orDash(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '-';
  return String(value);
}

/** Counts line used by status. */
export function countsLine(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  return entries.length === 0 ? 'none' : entries.map(([key, value]) => `${key} ${value}`).join(', ');
}

/** Human label for a boolean capability column. */
export function yesNo(value: boolean): string {
  return value ? 'yes' : 'no';
}
