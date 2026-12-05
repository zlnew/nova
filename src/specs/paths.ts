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
import { refusedError, usageError } from '../core/errors.ts';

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

function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

/**
 * Whether `directory` can hold a file a glob matches. Walking only the folders a glob can
 * name keeps a read of a large clone proportional to the spec folder, not to the clone.
 */
function couldHoldSpec(globs: readonly string[], directory: readonly string[]): boolean {
  for (const glob of globs) {
    const parts = segmentsOf(glob);
    let index = 0;
    let possible = true;
    for (const segment of directory) {
      if (parts[index] === '**') return true;
      if (index >= parts.length || !pathGlobMatches(parts[index] as string, segment)) {
        possible = false;
        break;
      }
      index += 1;
    }
    // Folders are descended into only while the glob still has a segment left to fill.
    if (possible && index < parts.length) return true;
  }
  return false;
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
 * stays inside the repo: no absolute path, no `..` and no backslash.
 */
export function assertSpecPath(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError('A spec file is named by its path inside the repo.', 'Pass "docs/specs/requirements.md", relative to the repo root.');
  }
  const path = value.trim().replace(/^\.\//, '');
  const segments = segmentsOf(path);
  if (path.startsWith('/') || path.includes('\\') || segments.length === 0) {
    throw usageError(`"${value}" is not a path inside the repo.`, 'Pass a path relative to the repo root, such as "docs/specs/requirements.md".');
  }
  if (segments.includes('..')) {
    throw refusedError(
      `"${value}" points outside the repo.`,
      'Name a spec file inside the repo, such as "docs/specs/requirements.md".',
    );
  }
  return segments.join('/');
}
