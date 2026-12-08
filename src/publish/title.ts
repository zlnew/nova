/**
 * The title of a pull request Nova opens.
 *
 * The key and the objective come from the task record, and the objective is written by an agent,
 * so it can hold anything: a line break, a control character, thousands of characters. A title is
 * one line of at most 256, and GitHub refuses the whole pull request over a longer one — a
 * disclosure that never opens is worse than a title cut short, so the title is cut here, with an
 * ellipsis on the last character that fits.
 */

/** The longest title GitHub takes. */
export const TITLE_MAX = 256;

/** What a title that had to be cut ends with, so a reader sees it was cut. */
export const TITLE_CUT = '…';

/**
 * The text as one line, with every run of whitespace or control character turned into one space.
 *
 * A title is a line, and a control character in one is either refused or drawn as a box: both
 * read as damage, and the text around them as the words it holds.
 */
export function oneLine(text: string): string {
  return text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim();
}

/**
 * A text cut to the title limit, on a character rather than inside one.
 *
 * Iterating the string yields whole code points, so a character outside the basic plane is kept
 * or left whole and never becomes half of a pair.
 */
function withinLimit(text: string): string {
  if (text.length <= TITLE_MAX) return text;
  const kept: string[] = [];
  let length = 0;
  for (const character of text) {
    if (length + character.length > TITLE_MAX - TITLE_CUT.length) break;
    kept.push(character);
    length += character.length;
  }
  return `${kept.join('').trimEnd()}${TITLE_CUT}`;
}

/** The title of one pull request: the task's key and its objective, on one line. */
export function pullTitle(key: string, objective: string): string {
  return withinLimit(`${key}: ${oneLine(objective)}`);
}

/**
 * A title from a text that was not written for a title.
 *
 * A pull request that belongs to no task has no key and no objective to name it: it is the
 * branches, or a title the caller passed, and either can hold a line break or be longer than
 * GitHub takes. The same bound applies, so the pull request is opened rather than refused.
 */
export function titled(text: string): string {
  return withinLimit(oneLine(text));
}
