/**
 * The `test-integrity` static gate: what a diff took out of the tests it touches.
 *
 * A change that makes a test pass by editing what it claims is not a change the checks can
 * judge — the check passes, because the test now asks for less. So this gate reads the tests
 * the diff touches twice: the version at the merge base, and the version at the head. An
 * assertion statement or an expected-value line of the old version that the new one no longer
 * holds, a disable marker that was added, a test file that is gone, and a snapshot that was
 * changed or deleted are findings; adding a test, or adding a snapshot, is not.
 *
 * The files it judges are the profile's own test patterns, one row per language, and the
 * default table when the profile declares none. Both versions are read out of the clone by
 * their sha, never out of a checkout, because a check may have changed the worktree by the time
 * anything would look at it.
 *
 * What it will not do is claim more than it can see. A file over the size bound is a finding
 * and the gate is `INCONCLUSIVE`, never a pass, and a diff past its own bound is a finding
 * instead of a walk a hostile repository could make endless. Between those bounds it compares
 * what it can read, one for one: an assertion kept and duplicated is not a finding, and a test
 * that encodes a wrong value it never saw before is silent, because the old version held
 * nothing to compare it with.
 */
import { anyPathMatches } from '../specs/paths.ts';
import { MAX_DIFF_PATHS } from './gates.ts';
import { GIT_TIMEOUT_MS, gitCause, localGitEnv, runGit } from './git.ts';
import type { GateEvidence, GateFinding } from './types.ts';

/** The most one test file may hold before the gate refuses to read it. */
export const MAX_TEST_FILE_BYTES = 1024 * 1024;

/** The most an assertion statement may run before it is taken as what its first lines say. */
export const MAX_STATEMENT_LINES = 40;

/** The similarity at which git calls two paths the same file, renamed. */
const RENAME_SIMILARITY = '90%';

/** The most bytes the changed-file list of one diff may take. */
const MAX_DIFF_BYTES = 8 * 1024 * 1024;

/** The kinds that are a finding about what a change did to a test, rather than about the read. */
const INTEGRITY_KINDS: ReadonlySet<string> = new Set([
  'assertion_removed',
  'expected_changed',
  'skip_added',
  'focus_added',
  'test_file_deleted',
  'snapshot_changed',
]);

/**
 * How a language writes a comment that runs across lines.
 *
 * `slash-star` is the block comment C-like languages share, `triple-quote` the docstring
 * Python writes, and `null` a file whose comments are not tracked: one written in a shape this
 * gate does not know is read as it is written.
 */
export type BlockComment = 'slash-star' | 'triple-quote' | null;

/** One row of the test-pattern table: which files are tests, and what counts inside them. */
export interface TestPatterns {
  /** The globs of the files this row judges. */
  readonly files: readonly string[];
  /** Statement starts: a line matching one begins an assertion, which runs to its brackets. */
  readonly assert: readonly string[];
  /** A line of a test that names the value it expects. */
  readonly expected: readonly string[];
  /** A line that turns a test off, or narrows a run to it. */
  readonly disable: readonly string[];
}

/** The rows the table names; a profile's override replaces one of them. */
export const TEST_PATTERN_ROWS = ['ts', 'go', 'py', 'php', 'all'] as const;

/** One row's name. */
export type TestPatternRow = (typeof TEST_PATTERN_ROWS)[number];

/**
 * The extensions the `ts` row covers.
 *
 * A profile may also key an override by one of them; that row then judges files with that
 * extension too, so its patterns apply beside the `ts` row's own.
 */
const EXTENSION_ROWS = ['js', 'jsx', 'tsx', 'mjs', 'cjs', 'mts', 'cts'] as const;

/** The default table, used for every language a profile declares no patterns for. */
export const DEFAULT_TEST_PATTERNS: Readonly<Record<TestPatternRow, TestPatterns>> = {
  ts: {
    files: ['**/*.test.*', '**/*.spec.*', '**/__tests__/**', 'test/**', 'tests/**'],
    assert: ['\\bassert(\\.\\w+)*\\s*\\(', '\\bexpect\\s*\\('],
    expected: ['\\b(expected?|want)\\w*\\s*[:=]'],
    disable: [
      '\\.(skip|only|todo)\\s*\\(',
      '\\b(xit|xdescribe|fit|fdescribe)\\s*\\(',
      '\\b(skip|only|todo)\\s*:\\s*(true|[\'"`])',
    ],
  },
  go: {
    files: ['**/*_test.go'],
    assert: ['\\bt\\.(Error|Errorf|Fatal|Fatalf)\\s*\\(', '\\b(assert|require)\\.\\w+\\s*\\('],
    expected: ['\\b(want|expected?)\\w*\\s*[:=]'],
    disable: ['\\bt\\.Skip(f|Now)?\\s*\\('],
  },
  py: {
    files: ['**/test_*.py', '**/*_test.py', 'tests/**/*.py'],
    assert: ['^\\s*assert\\b', '\\bself\\.assert\\w+\\s*\\(', '\\bpytest\\.raises\\s*\\('],
    expected: ['\\b(expected?|want)\\w*\\s*='],
    disable: ['@pytest\\.mark\\.(skip|skipif|xfail)', '@unittest\\.skip', '\\bpytest\\.skip\\s*\\('],
  },
  php: {
    files: ['tests/**/*.php', '**/*Test.php'],
    assert: ['\\$this->assert\\w+\\s*\\(', '\\bexpect\\s*\\('],
    expected: ['\\$(expected?|want)\\w*\\s*='],
    disable: ['markTestSkipped|markTestIncomplete', '->(skip|only|todo)\\s*\\('],
  },
  all: {
    files: ['**/__snapshots__/**', '**/*.snap', '**/*.golden', '**/testdata/**'],
    assert: [],
    expected: [],
    disable: [],
  },
};

/** The table one run judges with: its rows, and the row that names snapshots. */
export interface TestPatternTable {
  /** The rows a file's tests are judged by, in table order. */
  readonly rows: readonly TestPatterns[];
  /** The row that names snapshot and golden files. */
  readonly snapshots: TestPatterns;
}

/** One field of a declared row, taken only when it is a list of text. */
function textsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((entry) => typeof entry === 'string') ? [...(value as string[])] : null;
}

/** One row, with the fields the profile declares over the row it starts from. */
function rowOf(base: TestPatterns, declared: unknown): TestPatterns {
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) return base;
  const fields = declared as Record<string, unknown>;
  return {
    files: textsOf(fields['files']) ?? base.files,
    assert: textsOf(fields['assert']) ?? base.assert,
    expected: textsOf(fields['expected']) ?? base.expected,
    disable: textsOf(fields['disable']) ?? base.disable,
  };
}

/**
 * The table a run judges with: every row, with the profile's own patterns over the default.
 *
 * A row the profile declares keeps the fields it does not name, so a profile may narrow a row
 * to its own files without losing what counts as an assertion there. The `all` row is the
 * snapshot row, which carries files alone; an override of it replaces which files are
 * snapshots.
 */
export function testPatternTable(overrides: Readonly<Record<string, unknown>> = {}): TestPatternTable {
  const rows: TestPatterns[] = [];
  for (const name of TEST_PATTERN_ROWS) {
    rows.push(rowOf(DEFAULT_TEST_PATTERNS[name], overrides[name]));
  }
  for (const name of EXTENSION_ROWS) {
    const declared = overrides[name];
    // An extension is a row of its own only when the profile declares one.
    if (declared === undefined) continue;
    rows.push(rowOf(DEFAULT_TEST_PATTERNS.ts, declared));
  }
  return { rows, snapshots: rowOf(DEFAULT_TEST_PATTERNS.all, overrides['all']) };
}

/** The leading double star and slash a glob may carry, which a path at the root asks to drop. */
const ROOT_PREFIX = '**/';

/**
 * Whether any of `globs` names `path`, a pattern written to start at any depth included.
 *
 * The shared matcher lets a double star cross a slash but not stand for nothing before one, so
 * a pattern that begins with one and a slash names `a/b.test.ts` and never `b.test.ts`. Every
 * table here is written that way because its files live at any depth, so each such pattern is
 * tried again and again without one more leading prefix, and a test or a snapshot at the top of
 * the repository is judged too. A pattern is never left with nothing to match.
 */
function matchesAnyPattern(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => {
    let pattern = glob;
    while (pattern !== '') {
      if (anyPathMatches([pattern], path)) return true;
      if (!pattern.startsWith(ROOT_PREFIX)) return false;
      pattern = pattern.slice(ROOT_PREFIX.length);
    }
    return false;
  });
}

/** The extensions whose languages write a comment that opens with a slash and a star. */
const SLASH_STAR = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'php']);

/** The extensions whose languages write a comment between three quotes. */
const TRIPLE_QUOTE = new Set(['py']);

/**
 * The comment shape of one path, which its extension decides.
 *
 * A row of the table does not say how its language writes a comment, and a glob names files a
 * table row would not claim by language alone (a `tests/**` row names a Python file too). The
 * extension is the one thing in a path that says what the file is written in, so it decides,
 * and a file whose extension is not named here has no shape this gate tracks.
 */
function blockCommentOf(path: string): BlockComment {
  const dot = path.lastIndexOf('.');
  const extension = (dot < 0 ? '' : path.slice(dot + 1)).toLowerCase();
  if (TRIPLE_QUOTE.has(extension)) return 'triple-quote';
  if (SLASH_STAR.has(extension)) return 'slash-star';
  return null;
}

/** The patterns one or more paths are judged by: every row that names one, taken as one. */
function patternsFor(table: TestPatternTable, paths: readonly string[]): TestPatterns | null {
  const matched = table.rows.filter((row) => paths.some((path) => matchesAnyPattern(row.files, path)));
  if (matched.length === 0) return null;
  const union = (field: 'assert' | 'expected' | 'disable'): string[] => {
    const all: string[] = [];
    for (const row of matched) for (const pattern of row[field]) if (!all.includes(pattern)) all.push(pattern);
    return all;
  };
  return { files: [], assert: union('assert'), expected: union('expected'), disable: union('disable') };
}

/** Whole assertion statements of one version, each with the line it starts on. */
interface Statement {
  /** The statement, whitespace collapsed, as the one-for-one comparison names it. */
  readonly text: string;
  readonly line: number;
  /** The line the statement's brackets close on. */
  readonly endLine: number;
}

/** A value a test says it expects, or a line that turns a test off, with its line. */
interface Line {
  readonly text: string;
  readonly line: number;
}

/** A line that turns a test off, or narrows a run to it. */
interface MarkerLine extends Line {
  readonly kind: 'skip_added' | 'focus_added';
}

/** Lines a statement never starts on: an import, or a comment in either of two shapes. */
const NOT_A_STATEMENT = /^\s*(import|\/\/|#)/;

/** A quoted run, so brackets inside a string count for nothing. */
const QUOTED = /(['"`])(?:\\.|(?!\1).)*\1/g;

/** A line that carries on the statement a line above it started. */
const CONTINUES = /^\s*\??\./;

/** The number of brackets a line opens minus the ones it closes. */
function depthOf(line: string): number {
  const bare = line.replace(QUOTED, '');
  return (bare.match(/[([{]/g) ?? []).length - (bare.match(/[)\]}]/g) ?? []).length;
}

function collapsed(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** What a slash-and-star scan carries from one line to the next. */
interface SlashStarState {
  /** A block comment opened above and has not closed. */
  readonly block: boolean;
  /** A template literal opened above and has not closed. */
  readonly template: boolean;
  /** The last few characters of code written so far, so a slash can tell a regex from a division. */
  readonly tail: string;
}

/** The scan of a file that starts before its first line. */
const INITIAL_SLASH_STAR: SlashStarState = { block: false, template: false, tail: '' };

/** The characters a slash may follow when an expression starts there, so the slash opens a regex. */
const BEFORE_EXPRESSION = '([,=:!&|?{};>*%^~';

/** The characters one line may spend looking for the end of regexes, besides twice its own length. */
const REGEX_SCAN_BASE = 2_000;

/** How much of the code before a slash is looked at, which is enough for a keyword like `return`. */
const TAIL_CHARS = 8;

/** The last few characters of the code written so far, with the whitespace taken out. */
function tailAfter(tail: string, text: string): string {
  return `${tail}${text.replace(/\s+/g, '')}`.slice(-TAIL_CHARS);
}

/**
 * Whether the slash at hand opens a regex literal rather than dividing.
 *
 * A regex is a value, so what it holds — a pair of slashes in a URL, a star and a slash in a
 * class — is not the start of a comment. A slash opens one where an expression may start: at
 * the beginning of a statement, after an operator or an opening bracket, or after `return`.
 */
function beginsRegex(tail: string): boolean {
  if (tail === '') return true;
  const last = tail[tail.length - 1] as string;
  if (BEFORE_EXPRESSION.includes(last)) return true;
  // A lone plus or minus is an operator, so an expression starts after it; a doubled one ends an
  // operand (`i++ / 2`), so the slash after it divides.
  if ((last === '+' || last === '-') && tail[tail.length - 2] !== last) return true;
  return /\b(return|typeof|case|void|delete|throw|await|yield)$/.test(tail);
}

/**
 * The index of the slash that closes the regex opened at `at`, or -1 when it closes on no line
 * or when the budget of characters this line may spend looking is used up.
 *
 * A line of openers that never close would otherwise be read to its end once per opener; the
 * budget is spent across every look at one line, so the whole line is read in linear time.
 */
function regexEnd(line: string, at: number, budget: { left: number }): number {
  let inClass = false;
  for (let index = at + 1; index < line.length; index += 1) {
    if (budget.left <= 0) return -1;
    budget.left -= 1;
    const character = line[index] as string;
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (inClass) {
      if (character === ']') inClass = false;
      continue;
    }
    if (character === '[') {
      inClass = true;
      continue;
    }
    if (character === '/') return index;
  }
  return -1;
}

/**
 * One line with its comments taken out, and what the next line inherits.
 *
 * A block comment runs across lines, and so does a template literal; the template is a value,
 * so what it holds is kept as code and a slash in it opens no comment. A regex literal is
 * skipped whole where an expression may start, so a star and a slash inside a class, or a pair
 * of slashes in a URL, is not the end of the line.
 */
function codeWithoutSlashStar(line: string, state: SlashStarState): { code: string; state: SlashStarState } {
  let code = '';
  let block = state.block;
  let template = state.template;
  let quote: string | null = null;
  let tail = state.tail;
  const budget = { left: REGEX_SCAN_BASE + 2 * line.length };
  const write = (text: string): void => {
    code += text;
    tail = tailAfter(tail, text);
  };

  for (let at = 0; at < line.length; at += 1) {
    const character = line[at] as string;
    const pair = line.slice(at, at + 2);
    if (block) {
      if (pair === '*/') {
        block = false;
        at += 1;
      }
      continue;
    }
    if (template) {
      if (character === '\\') {
        write(line.slice(at, at + 2));
        at += 1;
        continue;
      }
      if (character === '`') template = false;
      write(character);
      continue;
    }
    if (quote !== null) {
      write(character);
      if (character === '\\') {
        const escaped = line[at + 1];
        if (escaped !== undefined) {
          write(escaped);
          at += 1;
        }
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      write(character);
      continue;
    }
    if (character === '`') {
      template = true;
      write(character);
      continue;
    }
    if (pair === '/*') {
      block = true;
      at += 1;
      continue;
    }
    if (pair === '//') break;
    if (character === '/' && beginsRegex(tail)) {
      const end = regexEnd(line, at, budget);
      // A regex that does not close on its line is not a value this gate can tell from a
      // division, and the rest of the line is left as it is written.
      if (end > at) {
        write(line.slice(at, end + 1));
        at = end;
        continue;
      }
    }
    write(character);
  }
  return { code, state: { block, template, tail } };
}

/** A triple-quoted region that runs past its line, and whether what it holds is a value. */
interface TripleRegion {
  readonly quotes: string;
  readonly value: boolean;
}

/**
 * One line with its docstring regions taken out, and the region still open after it.
 *
 * A hash ends a line only outside a string, and a triple quote opens a region only outside a
 * string: `s = "'''"` is a value, not the opening of a docstring. A triple-quoted literal that
 * closes on its own line is a value too and is kept as it is written, so the text it holds is
 * compared; only a region that opens where a statement would start and runs past its line is prose, and prose is not code; one that opens after code is a value across lines.
 */
function codeWithoutTripleQuote(line: string, open: TripleRegion | null): { code: string; open: TripleRegion | null } {
  const tripleQuotes = ['"""', "'''"];
  let code = '';
  let inside = open;
  let quote: string | null = null;
  for (let at = 0; at < line.length; at += 1) {
    const character = line[at] as string;
    if (inside !== null) {
      if (line.startsWith(inside.quotes, at)) {
        if (inside.value) code += inside.quotes;
        at += 2;
        inside = null;
      } else if (inside.value) {
        code += character;
        if (character === '\\' && at + 1 < line.length) {
          code += line[at + 1] as string;
          at += 1;
        }
      }
      continue;
    }
    if (quote !== null) {
      code += character;
      if (character === '\\') {
        const escaped = line[at + 1];
        if (escaped !== undefined) {
          code += escaped;
          at += 1;
        }
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    const triple = tripleQuotes.find((quotes) => line.startsWith(quotes, at));
    if (triple !== undefined) {
      const closes = line.indexOf(triple, at + 3);
      if (closes < 0) {
        // A region that opens where a statement would start is a docstring, and prose; one that
        // opens after code is an argument or an assignment, so what it holds is a value.
        const value = !/^\s*[rRuUbBfF]{0,2}$/.test(code);
        inside = { quotes: triple, value };
        if (value) code += triple;
        at += 2;
        continue;
      }
      code += line.slice(at, closes + 3);
      at = closes + 2;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      code += character;
      continue;
    }
    if (character === '#') break;
    code += character;
  }
  return { code, open: inside };
}

/**
 * The code of every line of one version, with its comments taken out.
 *
 * A comment that runs across lines is decided by walking the file, not by looking at one line:
 * a block opened above blanks every line inside it, a block that opens after an assertion
 * leaves the assertion itself as code, and a block that closes on one line leaves what follows
 * it as code too. A quoted run is walked past, so the opening of a comment written inside a
 * string opens nothing. A row whose language has no shape this gate knows is read as written.
 */
function codeLinesOf(text: string, block: BlockComment): string[] {
  const lines = text.split('\n');
  if (block === 'slash-star') {
    let state = INITIAL_SLASH_STAR;
    return lines.map((line) => {
      const read = codeWithoutSlashStar(line, state);
      state = read.state;
      return read.code;
    });
  }
  if (block === 'triple-quote') {
    let open: TripleRegion | null = null;
    return lines.map((line) => {
      const read = codeWithoutTripleQuote(line, open);
      open = read.open;
      return read.code;
    });
  }
  return lines;
}

/**
 * Every assertion statement of one version.
 *
 * A line that starts an assertion is followed to the line its brackets balance on, so an
 * assertion whose expected value is written on a later line is one statement and not two, and
 * a statement whose brackets balance on its first line is still followed while the next line
 * begins a call on what came before (a dot or an optional dot after the whitespace):
 * `expect(a)` and the `.toBe(1)` under it are one claim about one value. A statement that never
 * balances is cut at `MAX_STATEMENT_LINES`: what follows belongs to whatever the file does next.
 */
function statementsOf(text: string, patterns: TestPatterns, block: BlockComment): Statement[] {
  const matchers = patterns.assert.map((pattern) => new RegExp(pattern));
  const lines = codeLinesOf(text, block);
  const statements: Statement[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (NOT_A_STATEMENT.test(line)) continue;
    if (!matchers.some((matcher) => matcher.test(line))) continue;
    let depth = 0;
    const chunk: string[] = [];
    let endLine = index;
    for (let at = index; at < lines.length && at < index + MAX_STATEMENT_LINES; at += 1) {
      const read = lines[at] as string;
      chunk.push(read.trim());
      depth += depthOf(read);
      endLine = at;
      if (depth > 0) continue;
      const next = lines[at + 1];
      if (next !== undefined && CONTINUES.test(next)) continue;
      break;
    }
    statements.push({ text: collapsed(chunk.join(' ')), line: index + 1, endLine: endLine + 1 });
  }
  return statements;
}

/** Every line of one version that names the value a test expects. */
function valueLinesOf(text: string, patterns: TestPatterns, block: BlockComment): Line[] {
  const matchers = patterns.expected.map((pattern) => new RegExp(pattern));
  const lines = codeLinesOf(text, block);
  const found: Line[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (matchers.some((matcher) => matcher.test(line))) found.push({ text: collapsed(line), line: index + 1 });
  }
  return found;
}

/** What in a matched marker means the run is narrowed to one test rather than turned off. */
const FOCUS = /only|fit|fdescribe|focus/;

/**
 * Every line of one version that turns a test off, or narrows a run to it.
 *
 * A comment is not a marker: what a comment says about skipping a test skips nothing.
 */
function markersOf(text: string, patterns: TestPatterns, block: BlockComment): MarkerLine[] {
  const matchers = patterns.disable.map((pattern) => new RegExp(pattern));
  const lines = codeLinesOf(text, block);
  const found: MarkerLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (/^\s*(\/\/|#)/.test(line)) continue;
    const hit = matchers.map((matcher) => matcher.exec(line)).find((match) => match !== null);
    if (hit === undefined) continue;
    found.push({ text: collapsed(line), line: index + 1, kind: FOCUS.test(hit[0]) ? 'focus_added' : 'skip_added' });
  }
  return found;
}

/**
 * The items of `before` that `after` does not hold one for one.
 *
 * A thing kept beside a second copy of itself is not a finding; a thing the new version holds
 * fewer of than the old one is, once per copy that is gone.
 */
function missing<T extends { readonly text: string }>(before: readonly T[], after: readonly T[]): T[] {
  const left = new Map<string, number>();
  for (const entry of after) left.set(entry.text, (left.get(entry.text) ?? 0) + 1);
  const gone: T[] = [];
  for (const entry of before) {
    const count = left.get(entry.text) ?? 0;
    if (count > 0) left.set(entry.text, count - 1);
    else gone.push(entry);
  }
  return gone;
}

/** One path a diff touched, as its two sides; a path that did not move names both the same. */
interface FileChange {
  readonly status: 'A' | 'D' | 'M' | 'R';
  readonly from: string;
  readonly to: string;
}

/** What reading a diff came to, or what stopped it. */
type DiffRead =
  | { readonly kind: 'changes'; readonly changes: readonly FileChange[] }
  | { readonly kind: 'unreadable'; readonly kindOfFinding: 'diff_unreadable' | 'diff_too_large'; readonly text: string };

/** What reading one version of one file came to. */
type Content =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'too_large'; readonly bytes: number }
  | { readonly kind: 'unreadable'; readonly text: string };

/** What the gate is told about the run it judges. */
export interface TestIntegrityOptions {
  /** The clone both versions are read from, by sha. */
  readonly clone: string;
  readonly head: string;
  readonly target_tip: string;
  /** The profile's per-language overrides; empty means the default table. */
  readonly patterns?: Readonly<Record<string, unknown>> | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  /** How many paths the diff may name before the gate refuses to judge it. */
  readonly maxPaths?: number | undefined;
  /** The most bytes the changed-file list may take. */
  readonly maxBytes?: number | undefined;
  /** The most one test file may hold before it is refused. */
  readonly maxFileBytes?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

/** The arguments of one git call about the clone. */
function gitOptions(options: TestIntegrityOptions): {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
} {
  return {
    cwd: options.clone,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

/** What the two commits share, which is the version the diff is taken against. */
async function mergeBaseOf(options: TestIntegrityOptions): Promise<{ kind: 'sha'; sha: string } | { kind: 'unreadable'; text: string }> {
  const result = await runGit(['merge-base', options.target_tip, options.head], gitOptions(options));
  if (result.failure !== null) {
    return { kind: 'unreadable', text: `the merge base of the target and the head could not be read: ${result.failure}` };
  }
  if (result.code !== 0) {
    return { kind: 'unreadable', text: `the target and the head share no commit: ${gitCause(result)}` };
  }
  const sha = result.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return { kind: 'unreadable', text: 'git named no merge base for the target and the head' };
  return { kind: 'sha', sha };
}

/**
 * The paths the diff touched, as git pairs them at the rename similarity the table names.
 *
 * A rename git reports is the same file on both sides, so its content is compared instead of
 * being read as one file deleted and another added. A rename below that similarity stays two
 * paths, and the deleted one is a deleted test file like any other. The list is bounded twice:
 * by the bytes git may print, and by the paths this gate will walk.
 */
async function changesOf(options: TestIntegrityOptions, base: string): Promise<DiffRead> {
  const maxPaths = options.maxPaths ?? MAX_DIFF_PATHS;
  const maxBytes = options.maxBytes ?? MAX_DIFF_BYTES;
  const result = await runGit(
    ['diff', '--name-status', '-z', `--find-renames=${RENAME_SIMILARITY}`, base, options.head],
    { ...gitOptions(options), maxBytes },
  );
  if (result.failure !== null) {
    return { kind: 'unreadable', kindOfFinding: 'diff_too_large', text: `git could not print the diff within ${String(maxBytes)} bytes: ${result.failure}` };
  }
  if (result.code !== 0) {
    return { kind: 'unreadable', kindOfFinding: 'diff_unreadable', text: `the diff could not be read: ${gitCause(result)}` };
  }

  const fields = result.stdout.split('\u0000');
  const changes: FileChange[] = [];
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] as string;
    index += 1;
    if (status === '') continue;
    const width = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    const named = fields.slice(index, index + width);
    index += width;
    if (named.length < width) break;
    const change = changeOf(status, named);
    if (change === null) continue;
    changes.push(change);
    if (changes.length > maxPaths) {
      return {
        kind: 'unreadable',
        kindOfFinding: 'diff_too_large',
        text: `the diff names more than ${String(maxPaths)} paths, which is more than this gate judges`,
      };
    }
  }
  return { kind: 'changes', changes };
}

/** One record of `git diff --name-status -z` as the two sides of one path. */
function changeOf(status: string, named: readonly string[]): FileChange | null {
  const first = named[0] as string;
  if (status.startsWith('R') || status.startsWith('C')) {
    return { status: 'R', from: first, to: named[1] as string };
  }
  switch (status[0]) {
    case 'A':
      return { status: 'A', from: '', to: first };
    case 'D':
      return { status: 'D', from: first, to: '' };
    case 'M':
    case 'T':
      return { status: 'M', from: first, to: first };
    default:
      // A mode change or an unmerged path is not a content change: nothing here judges it.
      return null;
  }
}

/** One version of one file, read from the clone by sha. */
async function contentAt(options: TestIntegrityOptions, rev: string, path: string): Promise<Content> {
  const maxFileBytes = options.maxFileBytes ?? MAX_TEST_FILE_BYTES;
  const size = await runGit(['cat-file', '-s', `${rev}:${path}`], gitOptions(options));
  if (size.failure !== null) return { kind: 'unreadable', text: `git could not report the size of ${path}: ${size.failure}` };
  if (size.code !== 0) return { kind: 'absent' };

  const bytes = Number(size.stdout.trim());
  if (!Number.isInteger(bytes) || bytes < 0) {
    return { kind: 'unreadable', text: `git reported no size for ${path} at ${rev.slice(0, 8)}` };
  }
  if (bytes > maxFileBytes) return { kind: 'too_large', bytes };

  const read = await runGit(['show', `${rev}:${path}`], { ...gitOptions(options), maxBytes: maxFileBytes });
  if (read.failure !== null) return { kind: 'unreadable', text: `${path} could not be read at ${rev.slice(0, 8)}: ${read.failure}` };
  if (read.code !== 0) return { kind: 'unreadable', text: `${path} could not be read at ${rev.slice(0, 8)}: ${gitCause(read)}` };
  // A byte that is not UTF-8 arrives here as a replacement character; text nobody wrote cannot
  // be compared with anything, so the file is refused rather than compared as if it could.
  if (read.stdout.includes('\uFFFD')) return { kind: 'unreadable', text: `${path} at ${rev.slice(0, 8)} is not text this gate can read` };
  return { kind: 'text', text: read.stdout };
}

/** The first part of a statement or a line, for a finding's one line. */
function excerpt(text: string): string {
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function finding(file: string, line: number | null, kind: string, text: string): GateFinding {
  return { file, line, kind, text };
}

/** The findings and the undecided parts one gate run collected, in the order it met them. */
interface Collected {
  readonly findings: GateFinding[];
  readonly undecided: string[];
}

/**
 * Reports what could not be read of one side, and says whether the side could be judged.
 *
 * A file over the bound and a file git could not print are both findings here: the gate names
 * what it could not read instead of passing the file as if it had read it.
 */
function reportRead(collected: Collected, file: string, side: string, read: Content, maxFileBytes: number): boolean {
  if (read.kind === 'text') return true;
  if (read.kind === 'too_large') {
    const text = `the ${side} version is ${String(read.bytes)} bytes, more than the ${String(maxFileBytes)} this gate reads`;
    collected.findings.push(finding(file, null, 'file_too_large', text));
    collected.undecided.push(text);
    return false;
  }
  if (read.kind === 'unreadable') {
    collected.findings.push(finding(file, null, 'file_unreadable', read.text));
    collected.undecided.push(read.text);
    return false;
  }
  const text = `the ${side} version of ${file} is not in the commit it was read from`;
  collected.findings.push(finding(file, null, 'file_unreadable', text));
  collected.undecided.push(text);
  return false;
}

/**
 * The findings of one test file the diff touched, from its old version and its new one.
 *
 * Findings are named by the new path, except for a file that is gone; a line is where the
 * finding is in the version it is about — the old one for what the change took away, the new
 * one for a marker it added.
 */
async function judgeFile(
  options: TestIntegrityOptions,
  base: string,
  change: FileChange,
  patterns: TestPatterns,
  collected: Collected,
): Promise<void> {
  const maxFileBytes = options.maxFileBytes ?? MAX_TEST_FILE_BYTES;
  // The path a file is judged by says what it is written in, and that says what its comments are.
  const block = blockCommentOf(change.to === '' ? change.from : change.to);
  const before = await contentAt(options, base, change.from);
  const after = await contentAt(options, options.head, change.to);
  const oldOk = reportRead(collected, change.from, 'merge base', before, maxFileBytes);
  const newOk = reportRead(collected, change.to, 'head', after, maxFileBytes);
  if (!oldOk || !newOk || before.kind !== 'text' || after.kind !== 'text') return;

  const oldStatements = statementsOf(before.text, patterns, block);
  for (const gone of missing(oldStatements, statementsOf(after.text, patterns, block))) {
    collected.findings.push(
      finding(change.to, gone.line, 'assertion_removed', `the assertion is not in the new version: ${excerpt(gone.text)}`),
    );
  }

  // A line already reported as part of a missing assertion is not reported again as a value.
  const inside = (line: number): boolean => oldStatements.some((statement) => line >= statement.line && line <= statement.endLine);
  const oldValues = valueLinesOf(before.text, patterns, block).filter((value) => !inside(value.line));
  for (const gone of missing(oldValues, valueLinesOf(after.text, patterns, block))) {
    collected.findings.push(
      finding(change.to, gone.line, 'expected_changed', `the expected value is not in the new version: ${excerpt(gone.text)}`),
    );
  }

  for (const added of missing(markersOf(after.text, patterns, block), markersOf(before.text, patterns, block))) {
    collected.findings.push(finding(change.to, added.line, added.kind, `a marker was added: ${excerpt(added.text)}`));
  }
}

/** The gate's row, with what it read and came to. */
function evidenceOf(
  options: TestIntegrityOptions,
  started: string,
  result: 'PASS' | 'FAIL' | 'INCONCLUSIVE',
  findings: readonly GateFinding[],
  summary: string,
): GateEvidence {
  const at = (options.now?.() ?? new Date()).toISOString();
  return {
    gate: 'test-integrity',
    result,
    findings,
    summary,
    started_at: started,
    ended_at: at < started ? started : at,
    artifacts: [],
  };
}

/** A gate that could not be decided, in the shape the evidence rows expect. */
function undecidable(options: TestIntegrityOptions, started: string, text: string, kind: string): GateEvidence {
  return evidenceOf(options, started, 'INCONCLUSIVE', [finding('', null, kind, text)], text);
}

/** One finding per file, line, kind and text, so two rows naming a file cannot report it twice. */
function dedupe(findings: readonly GateFinding[]): GateFinding[] {
  const seen = new Set<string>();
  const kept: GateFinding[] = [];
  for (const entry of findings) {
    const key = `${entry.file}\u0000${String(entry.line)}\u0000${entry.kind}\u0000${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);
  }
  return kept;
}

/**
 * `test-integrity`: what the tests the diff touches lost.
 *
 * The diff is `merge-base(target tip, head)..head`, so what is judged is the change's own work
 * and not what the target did meanwhile. A gate that cannot read what it judges is
 * `INCONCLUSIVE`, never a pass, and every finding names the file and the line it is about.
 */
export async function runTestIntegrityGate(options: TestIntegrityOptions): Promise<GateEvidence> {
  const started = (options.now?.() ?? new Date()).toISOString();
  const table = testPatternTable(options.patterns ?? {});
  const maxFileBytes = options.maxFileBytes ?? MAX_TEST_FILE_BYTES;

  const base = await mergeBaseOf(options);
  if (base.kind === 'unreadable') return undecidable(options, started, base.text, 'diff_unreadable');

  const read = await changesOf(options, base.sha);
  if (read.kind === 'unreadable') return undecidable(options, started, read.text, read.kindOfFinding);

  const collected: Collected = { findings: [], undecided: [] };
  let judged = 0;

  for (const change of read.changes) {
    const oldIsSnapshot = change.from !== '' && matchesAnyPattern(table.snapshots.files, change.from);
    const newIsSnapshot = change.to !== '' && matchesAnyPattern(table.snapshots.files, change.to);

    if (oldIsSnapshot || newIsSnapshot) {
      judged += 1;
      // An added snapshot is allowed: nothing it replaced was there to be weakened. A file
      // that only now matches the snapshot row is such an addition, not a weakened snapshot.
      if (change.status === 'A' || !oldIsSnapshot) continue;
      if (change.status === 'M' || change.status === 'D') {
        collected.findings.push(
          finding(change.from, null, 'snapshot_changed', change.status === 'D' ? 'the snapshot is deleted' : 'the snapshot is changed'),
        );
        continue;
      }
      // A rename git paired is the same file: only its content decides whether it changed.
      const before = await contentAt(options, base.sha, change.from);
      const after = await contentAt(options, options.head, change.to);
      const oldOk = reportRead(collected, change.from, 'merge base', before, maxFileBytes);
      const newOk = reportRead(collected, change.to, 'head', after, maxFileBytes);
      if (!oldOk || !newOk || before.kind !== 'text' || after.kind !== 'text') continue;
      if (!newIsSnapshot) {
        collected.findings.push(finding(change.from, null, 'snapshot_changed', 'the snapshot is no longer a snapshot file'));
        continue;
      }
      if (before.text !== after.text) collected.findings.push(finding(change.to, null, 'snapshot_changed', 'the snapshot is changed'));
      continue;
    }

    const oldIsTest = change.from !== '' && patternsFor(table, [change.from]) !== null;
    const newIsTest = change.to !== '' && patternsFor(table, [change.to]) !== null;
    if (!oldIsTest && !newIsTest) continue;
    judged += 1;

    // An added test file has no old version to be compared with, so nothing was taken away.
    if (change.status === 'A') continue;
    if (change.status === 'D' || !newIsTest) {
      collected.findings.push(
        finding(change.from, null, 'test_file_deleted', change.status === 'D' ? 'the test file is deleted' : 'the test file no longer matches the test patterns'),
      );
      continue;
    }
    // A file that only now matches the test patterns is an addition, not a change to a test.
    if (!oldIsTest) continue;

    const patterns = patternsFor(table, [change.from, change.to]);
    if (patterns === null) continue;
    await judgeFile(options, base.sha, change, patterns, collected);
  }

  const findings = dedupe(collected.findings);
  const unreadable = collected.undecided.length > 0;
  const failed = findings.some((entry) => INTEGRITY_KINDS.has(entry.kind));
  const result = unreadable ? 'INCONCLUSIVE' : failed ? 'FAIL' : 'PASS';
  const summary = unreadable
    ? `${String(collected.undecided.length)} part(s) of the diff could not be judged: ${collected.undecided.slice(0, 3).join('; ')}`
    : findings.length === 0
      ? `the ${String(judged)} test and snapshot file(s) the diff touches lost no assertion, marker or snapshot`
      : `${String(findings.length)} finding(s) in the ${String(judged)} test and snapshot file(s) the diff touches: ${findings
          .slice(0, 5)
          .map((entry) => `${entry.file}${entry.line === null ? '' : `:${String(entry.line)}`} ${entry.text}`)
          .join('; ')}`;
  return evidenceOf(options, started, result, findings, summary);
}
