/**
 * Reading a JUnit XML report per test.
 *
 * The report is written by the code under verification, so it is read as an untrusted document.
 * The scanner walks the text once and never backtracks: it finds the next `<`, reads that one
 * tag to its `>` — a `>` inside a quoted attribute value is part of the value — and moves on.
 * Every bound ends the read with a reason instead of growing with the file: bytes, element
 * nesting, the number of tests and the length of a name.
 *
 * Only the five predefined entities and numeric character references are decoded. A document
 * type declaration is skipped without defining anything, so a report cannot expand into more
 * text than it already holds, and an entity this reader does not know stays as it was written.
 *
 * What counts as a test is a `testcase`, wherever it sits: inside a `testsuite`, inside a
 * `testsuites` wrapper, or directly under it, which is where a test outside any suite lands. Its
 * full name is the enclosing suite names and the case name joined by ` > `, the shape a
 * criterion is matched against. A `failure` or `error` child marks it failed, a `skipped` child
 * marks it not run, and a case with neither passed.
 */
import {
  MAX_DEPTH,
  MAX_REPORT_BYTES,
  MAX_TESTS,
  rawName,
  type ParsedTests,
  type ReportedOutcome,
  type ReportedTest,
} from './types.ts';

/** How bad each outcome is, so a case holding two child elements keeps the worse one. */
const OUTCOME_RANK: Readonly<Record<ReportedOutcome, number>> = { passed: 0, skipped: 1, failed: 2 };

/** The five predefined entities of XML; nothing else is expanded. */
const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** One element as the scanner read it. */
interface Tag {
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  /** The attributes, with entities already decoded. */
  readonly attributes: Readonly<Record<string, string>>;
  /** The index just past the tag, where the next scan starts. */
  readonly end: number;
}

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function isNameChar(char: string | undefined): boolean {
  if (char === undefined) return false;
  return (
    (char >= 'a' && char <= 'z') ||
    (char >= 'A' && char <= 'Z') ||
    (char >= '0' && char <= '9') ||
    char === '_' ||
    char === '-' ||
    char === '.' ||
    char === ':'
  );
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isHexDigit(char: string): boolean {
  return isDigit(char) || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F');
}

/** One character reference, or null when the text between `&` and `;` is not one. */
function decodeReference(body: string): string | null {
  if (!body.startsWith('#')) return ENTITIES[body] ?? null;
  const hex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
  const digits = hex ? body.slice(2) : body.slice(1);
  if (digits === '') return null;
  for (const char of digits) {
    if (hex ? !isHexDigit(char) : !isDigit(char)) return null;
  }
  const code = Number.parseInt(digits, hex ? 16 : 10);
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return null;
  // A surrogate half is not a character of its own.
  if (code >= 0xd800 && code <= 0xdfff) return null;
  return String.fromCodePoint(code);
}

/** The longest text an entity or a character reference can take between `&` and `;`. */
const MAX_REFERENCE_CHARS = 12;

/**
 * The five predefined entities and numeric references decoded; every other `&` kept as it is.
 *
 * The `;` that ends a reference is looked for only within the longest legal reference, so a text
 * full of `&` costs the same per character as one without: the scan never walks to the end of
 * the value to find that an entity is not there.
 */
export function decodeEntities(text: string): string {
  let amp = text.indexOf('&');
  if (amp < 0) return text;
  let out = '';
  let index = 0;
  while (amp >= 0) {
    out += text.slice(index, amp);
    const window = text.slice(amp + 1, amp + 1 + MAX_REFERENCE_CHARS);
    const semi = window.indexOf(';');
    const decoded = semi < 0 ? null : decodeReference(window.slice(0, semi));
    if (decoded === null) {
      out += '&';
      index = amp + 1;
    } else {
      out += decoded;
      index = amp + 1 + semi + 1;
    }
    amp = text.indexOf('&', index);
  }
  return out + text.slice(index);
}

/**
 * One tag starting at `start`, which must be a `<`.
 *
 * Answers null when the tag is not closed, which is how a report cut short is recognised: the
 * scan walks forward once and never looks back, so a hostile value cannot make it quadratic.
 */
function readTag(text: string, start: number): Tag | null {
  let index = start + 1;
  const closing = text.charAt(index) === '/';
  if (closing) index += 1;
  const nameStart = index;
  while (isNameChar(text.charAt(index))) index += 1;
  const name = text.slice(nameStart, index);
  if (name === '') return null;

  const attributes: Record<string, string> = {};
  let selfClosing = false;
  while (index < text.length) {
    const char = text.charAt(index);
    if (isSpace(char)) {
      index += 1;
      continue;
    }
    if (char === '/') {
      selfClosing = true;
      index += 1;
      continue;
    }
    if (char === '>') return { name, closing, selfClosing, attributes, end: index + 1 };
    const attrStart = index;
    while (isNameChar(text.charAt(index))) index += 1;
    if (index === attrStart) return null;
    const attrName = text.slice(attrStart, index);
    while (isSpace(text.charAt(index))) index += 1;
    if (text.charAt(index) !== '=') return null;
    index += 1;
    while (isSpace(text.charAt(index))) index += 1;
    const quote = text.charAt(index);
    if (quote !== '"' && quote !== "'") return null;
    index += 1;
    const valueStart = index;
    const close = text.indexOf(quote, index);
    if (close < 0) return null;
    attributes[attrName] = decodeEntities(text.slice(valueStart, close));
    index = close + 1;
  }
  return null;
}

/** Where a `<!` declaration ends, or -1 when the text does not hold its `>`. */
function declarationEnd(text: string, start: number): number {
  // An internal subset may hold `>` as well; it is skipped, never interpreted.
  let index = start + 2;
  let subset = false;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '[') subset = true;
    else if (char === ']') subset = false;
    else if (char === '>' && !subset) return index + 1;
    index += 1;
  }
  return -1;
}

/** One test being read, until its `</testcase>` or its self-closing tag ends it. */
interface OpenCase {
  readonly name: string;
  readonly truncated: boolean;
  outcome: ReportedOutcome;
}

/** One element the scan is inside, so a close can be matched to the open it ends. */
interface OpenElement {
  readonly tag: string;
  /** The suite name the element contributes, or null when it is not a named suite. */
  readonly suite: string | null;
  /** Whether that name was cut at the reader's bound. */
  readonly cut: boolean;
}

/** The named value of an attribute, or null when the attribute is absent or empty. */
function suiteOf(value: string | undefined): { name: string | null; cut: boolean } {
  if (value === undefined || value === '') return { name: null, cut: false };
  const kept = rawName(value);
  return { name: kept.name, cut: kept.truncated };
}

/** The result of a read that stopped because of the document rather than its own bounds. */
function cut(reason: string, tests: readonly ReportedTest[]): ParsedTests {
  return { tests, failed_packages: [], problem: reason };
}

/**
 * Reads one report, answering the tests it named and the reason it named no more.
 *
 * The scan is one pass over the text. Comments, CDATA sections, processing instructions and a
 * document type declaration are skipped; a text node is never accumulated, because nothing in
 * the result is made of one.
 */
export function parseJunit(bytes: Buffer): ParsedTests {
  if (bytes.length > MAX_REPORT_BYTES) {
    return cut(`the report is ${String(bytes.length)} bytes, over the ${String(MAX_REPORT_BYTES)} this reader looks at`, []);
  }
  const text = bytes.toString('utf8');
  const tests: ReportedTest[] = [];
  /** The elements the scan is inside, innermost last. Its length is the depth. */
  const stack: OpenElement[] = [];
  let open: OpenCase | null = null;
  let index = 0;

  const keep = (test: ReportedTest): boolean => {
    if (tests.length >= MAX_TESTS) return false;
    tests.push(test);
    return true;
  };

  /**
   * The name of a case with its enclosing suites, outermost first. A suite name that was cut at
   * the bound ends the name there: what follows a cut would sit beside a half-read name, where
   * an id abutting the cut could be read as whole and a declared value cut in two would not be
   * masked. The name is then flagged cut, as one cut at its own end is.
   */
  const fullName = (name: string): { name: string; truncated: boolean } => {
    const parts: string[] = [];
    for (const entry of stack) {
      if (entry.suite === null) continue;
      parts.push(entry.suite);
      if (entry.cut) return { name: rawName(parts.join(' > ')).name, truncated: true };
    }
    if (name !== '') parts.push(name);
    return rawName(parts.join(' > '));
  };

  while (index < text.length) {
    const lt = text.indexOf('<', index);
    if (lt < 0) break;
    index = lt;

    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4);
      if (end < 0) return cut('the report ends inside a comment', tests);
      index = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', index)) {
      const end = text.indexOf(']]>', index + 9);
      if (end < 0) return cut('the report ends inside a CDATA section', tests);
      index = end + 3;
      continue;
    }
    if (text.startsWith('<?', index)) {
      const end = text.indexOf('?>', index + 2);
      if (end < 0) return cut('the report ends inside a processing instruction', tests);
      index = end + 2;
      continue;
    }
    if (text.startsWith('<!', index)) {
      const end = declarationEnd(text, index);
      if (end < 0) return cut('the report ends inside a declaration', tests);
      index = end;
      continue;
    }

    const tag = readTag(text, index);
    if (tag === null) return cut('the report ends in the middle of a tag, so it was cut short', tests);
    index = tag.end;

    if (tag.closing) {
      // A close ends the innermost open only when it names it. A report that closes something it
      // never opened therefore cannot end the suite around it.
      const innermost = stack[stack.length - 1];
      if (innermost === undefined || innermost.tag !== tag.name) continue;
      stack.pop();
      if (tag.name === 'testcase' && open !== null) {
        const kept = keep({ name: open.name, outcome: open.outcome, truncated: open.truncated });
        open = null;
        if (!kept) return cut(`the report names more than ${String(MAX_TESTS)} tests; the rest was not read`, tests);
      }
      continue;
    }

    if (!tag.selfClosing) {
      if (stack.length >= MAX_DEPTH) {
        return cut(`the report nests deeper than ${String(MAX_DEPTH)} elements, so it was not read`, tests);
      }
      const suite = tag.name === 'testsuite' ? suiteOf(tag.attributes['name']) : { name: null, cut: false };
      stack.push({ tag: tag.name, suite: suite.name, cut: suite.cut });
    }

    if (tag.name === 'testcase') {
      // A case that was never closed still holds its own children; it is kept, then replaced.
      if (open !== null) {
        const kept = keep({ name: open.name, outcome: open.outcome, truncated: open.truncated });
        if (!kept) return cut(`the report names more than ${String(MAX_TESTS)} tests; the rest was not read`, tests);
      }
      const named = tag.attributes['name'] ?? '';
      const full = fullName(named);
      open = { name: full.name, truncated: full.truncated, outcome: 'passed' };
      if (tag.selfClosing) {
        const kept = keep({ name: open.name, outcome: open.outcome, truncated: open.truncated });
        open = null;
        if (!kept) return cut(`the report names more than ${String(MAX_TESTS)} tests; the rest was not read`, tests);
      }
      continue;
    }
    // A suite contributes its name through the stack entry pushed above.
    if (tag.name === 'testsuite') continue;
    if (open !== null && (tag.name === 'failure' || tag.name === 'error' || tag.name === 'skipped')) {
      const outcome: ReportedOutcome = tag.name === 'skipped' ? 'skipped' : 'failed';
      if (OUTCOME_RANK[outcome] > OUTCOME_RANK[open.outcome]) open.outcome = outcome;
    }
  }

  if (open !== null) {
    // A case still open when the text ended never finished: it is kept as not run, never as a pass.
    const kept = keep({ name: open.name, outcome: 'skipped', truncated: open.truncated });
    if (!kept) return cut(`the report names more than ${String(MAX_TESTS)} tests; the rest was not read`, tests);
  }
  if (stack.length > 0) return cut('the report ends before its elements were closed, so it was cut short', tests);
  if (tests.length === 0) return cut('the report holds no test result', tests);
  return { tests, failed_packages: [], problem: null };
}
