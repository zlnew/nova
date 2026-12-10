/**
 * Text out of a record, on its way into a report.
 *
 * A report is written from strings the owner did not write: a commit message, a file name, an
 * agent's own summary, a requirement title out of somebody's spec file. None of it may decide
 * the shape of the page. So every field goes through here first: control characters that would
 * end a line or drive a terminal are dropped, every run of whitespace becomes one space, and the
 * characters a Markdown renderer passes through as HTML become entities. A field is then exactly
 * one line of text and nothing else, whatever it holds.
 *
 * A multi-line field — an agent's summary — is flattened the same way rather than quoted or
 * indented into a block. A block would still carry a heading or a list item a value wrote; one
 * line cannot.
 */

/** Control characters a report never carries: they would end a line or drive a terminal. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Every run of whitespace, including the non-breaking space a value may hold. */
const SPACE = /[\s\u00a0]+/g;

/** The character maps a value's HTML is written with. */
const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function characters(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * One field as one line of Markdown.
 *
 * `&` and `<` are escaped because a Markdown renderer passes raw HTML through, and that is the
 * only way a value could become markup. `>` is left alone: it is a blockquote only at the start
 * of a line, and no field is written at the start of one — every list item, heading and sentence
 * carries its own prefix — so escaping it would only spoil the arrows and test names that hold it.
 */
export function plain(value: unknown): string {
  return characters(value)
    .replace(CONTROL, '')
    .replace(SPACE, ' ')
    .replace(/&/g, ENTITIES['&'] as string)
    .replace(/</g, ENTITIES['<'] as string)
    .trim();
}

/** The same field written into an HTML element, as text and never as markup. */
export function htmlText(value: unknown): string {
  return characters(value)
    .replace(CONTROL, '')
    .replace(SPACE, ' ')
    .replace(/&/g, ENTITIES['&'] as string)
    .replace(/</g, ENTITIES['<'] as string)
    .replace(/>/g, ENTITIES['>'] as string)
    .replace(/"/g, ENTITIES['"'] as string)
    .replace(/'/g, ENTITIES["'"] as string)
    .trim();
}

/** A count of things the report bounded, said in words on the line that bounded them. */
export function andMore(total: number, shown: number): string {
  const rest = total - shown;
  return rest <= 0 ? '' : ` and ${String(rest)} more`;
}
