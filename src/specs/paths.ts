/**
 * Repo-relative paths and the globs that name spec files.
 *
 * A config lists its spec files as repo-relative globs, so the same two characters mean what
 * the contract says: `*` matches any run of characters except `/`, `**` matches any run
 * including `/`, and `?` matches one character. There are no braces and nothing is expanded
 * twice.
 *
 * Matching never backtracks: a table of "does the rest of the pattern match the rest of the
 * path" is filled in once, so a pattern of many stars is no slower than a plain one. Building a
 * regular expression from an owner's glob would let a config file stall every read of it.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { repoRelativeSegments } from '../core/files.ts';

/** One element of a glob: a run of stars, one character, or itself. */
type Token =
  | { readonly kind: 'any' }
  | { readonly kind: 'segment' }
  | { readonly kind: 'one' }
  | { readonly kind: 'character'; readonly value: string };

/**
 * A glob as its elements. A run of stars is one element: `**` may cross a `/`, a single `*`
 * may not, and a longer run is a `**` like any other.
 */
function tokensOf(pattern: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index] as string;
    if (character === '*') {
      let stars = 0;
      while (pattern[index] === '*') {
        stars += 1;
        index += 1;
      }
      tokens.push({ kind: stars >= 2 ? 'any' : 'segment' });
      continue;
    }
    if (character === '?') {
      tokens.push({ kind: 'one' });
      index += 1;
      continue;
    }
    tokens.push({ kind: 'character', value: character });
    index += 1;
  }
  return tokens;
}

/**
 * True when a repo-relative path matches one glob, as C§1 defines the characters.
 *
 * The match is a table: whether the rest of the pattern matches the rest of the path is filled
 * in from the end, one pattern element per row, so the work is bounded by the product of the
 * two lengths and no input can make it backtrack. A `*` cannot consume a `/`, a `**` can,
 * `?` is one character, and the whole path must be consumed, not a part of it.
 */
export function pathGlobMatches(pattern: string, path: string): boolean {
  const tokens = tokensOf(pattern);
  // next[j] is 1 when the tokens after this one match path[j..].
  let next = new Uint8Array(path.length + 1);
  next[path.length] = 1;

  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index] as Token;
    const row = new Uint8Array(path.length + 1);
    for (let at = path.length; at >= 0; at -= 1) {
      const rest = at < path.length ? next[at + 1] === 1 : false;
      const here = at < path.length ? path[at] : '';
      switch (token.kind) {
        case 'character':
          row[at] = here === token.value && rest ? 1 : 0;
          break;
        case 'one':
          row[at] = rest ? 1 : 0;
          break;
        case 'segment':
          row[at] = next[at] === 1 || (here !== '' && here !== '/' && row[at + 1] === 1) ? 1 : 0;
          break;
        case 'any':
          row[at] = next[at] === 1 || (here !== '' && row[at + 1] === 1) ? 1 : 0;
          break;
      }
    }
    next = row;
  }
  return next[0] === 1;
}

/** True when any of the globs matches the path. */
export function anyPathMatches(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => pathGlobMatches(glob, path));
}

/**
 * The work containment walks may spend before they refuse, counted in glob positions visited.
 *
 * A pair of short globs settles in a few thousand. One step costs the length of both globs and
 * is taken once per character they tell apart, so the count covers all three; a ceiling on
 * pairs alone would not, and a glob of many different characters would run for minutes.
 */
const MAX_GLOB_WORK = 4_000_000;

/** Work left to the walks that share it, so many checks for one caller are bounded together. */
export interface GlobBudget {
  left: number;
}

export function globBudget(): GlobBudget {
  return { left: MAX_GLOB_WORK };
}

/** Stands for every character that neither glob names, so the alphabet stays finite. */
const OTHER_CHARACTER = '\u0000';

/** The set of positions one glob may be at before it has read anything. */
function startStates(length: number): Uint8Array {
  const states = new Uint8Array(length + 1);
  states[0] = 1;
  return states;
}

/** Adds the positions a star reaches by matching nothing, in one forward pass. */
function skipStars(tokens: readonly Token[], states: Uint8Array): Uint8Array {
  const closed = Uint8Array.from(states);
  for (let index = 0; index < tokens.length; index += 1) {
    if (closed[index] !== 1) continue;
    const token = tokens[index] as Token;
    if (token.kind === 'any' || token.kind === 'segment') closed[index + 1] = 1;
  }
  return closed;
}

/** Where a glob can be after one character, from a set of positions. */
function advance(tokens: readonly Token[], states: Uint8Array, character: string): Uint8Array {
  const moved = new Uint8Array(tokens.length + 1);
  for (let index = 0; index < tokens.length; index += 1) {
    if (states[index] !== 1) continue;
    const token = tokens[index] as Token;
    switch (token.kind) {
      case 'character':
        if (token.value === character) moved[index + 1] = 1;
        break;
      case 'one':
        // A `?` is one character, a `/` included, so it carries the same for every one.
        moved[index + 1] = 1;
        break;
      case 'segment':
        if (character !== '/') moved[index] = 1;
        break;
      case 'any':
        moved[index] = 1;
        break;
    }
  }
  return skipStars(tokens, moved);
}

/** Whether the glob has finished, which is acceptance. */
function accepted(states: Uint8Array, tokens: readonly Token[]): boolean {
  return states[tokens.length] === 1;
}

function statesLeft(states: Uint8Array): boolean {
  for (const value of states) if (value === 1) return true;
  return false;
}
function stateKey(states: Uint8Array): string {
  return states.join('');
}

/**
 * Every character either glob tells apart, plus one that neither names.
 *
 * Two characters that no glob in the pair mentions behave the same way for both globs, so one
 * of them stands for all of them and the walk stays finite.
 */
function alphabetOf(outer: readonly Token[], inner: readonly Token[]): string[] {
  const symbols = new Set<string>(['/', OTHER_CHARACTER]);
  for (const token of [...outer, ...inner]) if (token.kind === 'character') symbols.add(token.value);
  return [...symbols];
}

/**
 * True when every path the inner glob matches is also matched by the outer one.
 *
 * This is containment of two languages, not a comparison of patterns: the walk carries both
 * globs through every character they tell apart, so `src/*` does not contain `src/**` (the
 * latter reaches `src/a/b`), `src/?` does not contain `src/*` (the latter reaches `src/ab`),
 * and `docs/*.md` contains `docs/a.md` but not `docs/**.md`. Equal globs contain each other.
 *
 * Equal globs, and an inner glob that is one plain path, are answered directly. Otherwise the
 * walk is a breadth-first search over pairs of position sets that spends from a budget, so a
 * pattern built to be slow settles or refuses in bounded work. Containment that cannot be shown
 * is refused: a caller that narrows permissions must not be handed a yes it cannot prove.
 */
export function pathGlobContains(outer: string, inner: string, budget: GlobBudget = globBudget()): boolean {
  if (outer === inner) return true;
  if (!inner.includes('*') && !inner.includes('?')) return pathGlobMatches(outer, inner);

  const outerTokens = tokensOf(outer);
  const innerTokens = tokensOf(inner);
  const symbols = alphabetOf(outerTokens, innerTokens);
  const step = innerTokens.length + outerTokens.length + 2;

  const seen = new Set<string>();
  let wave: Array<[Uint8Array, Uint8Array]> = [
    [skipStars(innerTokens, startStates(innerTokens.length)), skipStars(outerTokens, startStates(outerTokens.length))],
  ];

  while (wave.length > 0) {
    const next: Array<[Uint8Array, Uint8Array]> = [];
    for (const [innerStates, outerStates] of wave) {
      const key = `${stateKey(innerStates)}|${stateKey(outerStates)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // A string the inner glob accepts and the outer one does not is the whole counter-example.
      if (accepted(innerStates, innerTokens) && !accepted(outerStates, outerTokens)) return false;

      for (const symbol of symbols) {
        budget.left -= step;
        if (budget.left < 0) return false;
        const innerNext = advance(innerTokens, innerStates, symbol);
        if (!statesLeft(innerNext)) continue;
        next.push([innerNext, advance(outerTokens, outerStates, symbol)]);
      }
    }
    wave = next;
  }

  return true;
}

function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

/** Adds the pattern elements a wildcard reaches by matching nothing. */
function closeOverSkips(tokens: readonly Token[], states: Uint8Array): void {
  for (let index = 0; index < tokens.length; index += 1) {
    if (states[index] !== 1) continue;
    const token = tokens[index] as Token;
    if (token.kind === 'any' || token.kind === 'segment') states[index + 1] = 1;
  }
}

/**
 * Whether a pattern can consume `prefix` and still have something left to match below it.
 *
 * The same table the matcher uses, stopped at the end of the prefix: a wildcard may sit on a
 * folder boundary and carry on across it, so `docs/a**b.md` still leads the walk into
 * `docs/a/x/`, while a plain `*` that cannot consume the `/` ends the descent.
 */
function reachesBelow(tokens: readonly Token[], prefix: string): boolean {
  const width = tokens.length + 1;
  let states = new Uint8Array(width);
  states[0] = 1;
  closeOverSkips(tokens, states);

  for (const character of prefix) {
    const next = new Uint8Array(width);
    for (let index = 0; index < tokens.length; index += 1) {
      if (states[index] !== 1) continue;
      const token = tokens[index] as Token;
      if (token.kind === 'any' || (token.kind === 'segment' && character !== '/')) next[index] = 1;
      else if (token.kind === 'one') next[index + 1] = 1;
      else if (token.kind === 'character' && token.value === character) next[index + 1] = 1;
    }
    states = next;
    closeOverSkips(tokens, states);
  }

  // A folder is descended into only while the pattern still has an element left to match.
  for (let index = 0; index < tokens.length; index += 1) if (states[index] === 1) return true;
  return false;
}

/**
 * Whether `directory` can hold a file a glob matches. Walking only the folders a glob can
 * name keeps a read of a large clone proportional to the spec folder, not to the clone.
 */
function couldHoldSpec(globs: readonly string[], directory: readonly string[]): boolean {
  const prefix = `${directory.join('/')}/`;
  return globs.some((glob) => reachesBelow(tokensOf(glob), prefix));
}

/** Folders that hold installed or built files, never the owner's writing. */
const CLOSED_UNLESS_NAMED = new Set(['node_modules', 'vendor', 'dist', 'build', 'target']);

/** Whether some glob names this folder by name rather than through a wildcard. */
function namedLiterally(globs: readonly string[], name: string): boolean {
  return globs.some((glob) => segmentsOf(glob).includes(name));
}

/**
 * Every file under `root` that one of the globs matches, as repo-relative paths, sorted.
 *
 * Only folders a glob can still name are opened, and symlinks are never followed, so a read is
 * proportional to the spec folder rather than to the clone. A dot-folder, or one holding
 * installed or built files, is opened only when a glob names it: `**` would otherwise walk a
 * repository's own history and its dependencies.
 */
export function findSpecFiles(root: string, globs: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (directory: readonly string[]): void => {
    let entries;
    try {
      entries = readdirSync(join(root, ...directory), { withFileTypes: true });
    } catch {
      // A folder named by a glob that does not exist simply holds no spec file.
      return;
    }
    for (const entry of entries) {
      const child = [...directory, entry.name];
      if (entry.isDirectory()) {
        const closed = entry.name.startsWith('.') || CLOSED_UNLESS_NAMED.has(entry.name);
        if (closed && !namedLiterally(globs, entry.name)) continue;
        if (!couldHoldSpec(globs, child)) continue;
        walk(child);
        continue;
      }
      if (!entry.isFile()) continue;
      const path = child.join('/');
      if (anyPathMatches(globs, path)) found.push(path);
    }
  };

  if (globs.length > 0) walk([]);
  return found.sort();
}

/**
 * One repo-relative path as a client gave it, or a refusal.
 *
 * The path is what a decision shows and what a file is read at, so it is refused unless it
 * stays inside the repo: no absolute path, no `..` and no backslash. The same check guards the
 * reader, so a path that is accepted here cannot be read from anywhere else.
 */
export function assertSpecPath(value: unknown): string {
  return repoRelativeSegments(value).join('/');
}
