/**
 * Reading one spec file (C§6).
 *
 * The owner's file is read, never rewritten, and every problem is reported with the line to
 * fix rather than stopping at the first: a file is refused as a whole only when an approval or
 * a listing needs it to be right. The grammar is small and fixed:
 *
 * - `phase:` in the front matter, and a `## Phase <n>` heading, set the phase; the default is 1;
 * - `### <REQ> <title> · <domain>` opens a requirement, the domain being optional prose such as
 *   `business-rule`;
 * - `- <REQ>.<k> <text>` is one AC of the requirement above it, with `Verify: <pointer>(; <pointer>)*`
 *   saying how it is proven; a criterion may write no pointer at all, and then no test proves it.
 *
 * Nothing meant as a declaration is dropped in silence. A file declares the prefixes of its ids
 * (`FR` in `FR-101`); a line that leads with an id of a declared prefix and is not in the one
 * form is a problem, whatever punctuation or markup stands before the id. So are a third-level
 * heading that leads with any id and a line with a `Verify:` marker, which also covers a file
 * with no valid declaration at all. An id of an undeclared prefix, such as `UTF-8`, is prose.
 *
 * A false positive is worse than a missed line here: the patterns are anchored, they contain no
 * nested repetition, and nothing is matched against the whole file at once, so reading an
 * owner's file cannot backtrack without bound.
 */
import { isMap, LineCounter, parseDocument } from 'yaml';
import {
  DEFAULT_PHASE,
  MAX_SPEC_BYTES,
  VERIFY_FORMS,
  type ParsedSpec,
  type SpecAcceptanceCriterion,
  type SpecProblem,
  type SpecRequirement,
} from './model.ts';

/** `[A-Z][A-Z0-9]*-<digits>`, the shape of a requirement id. */
const REQUIREMENT_ID = '[A-Z][A-Z0-9]*-[0-9]+';
const REQUIREMENT_HEADING = new RegExp(`^###[ \\t]+(${REQUIREMENT_ID})(?:[ \\t]+(.*))?$`);
const ACCEPTANCE_LINE = new RegExp(`^-[ \\t]+(${REQUIREMENT_ID})\\.([0-9]+)[ \\t]+(.*)$`);
/** Any heading, with its level and its text. */
const HEADING = /^(#{1,6})[ \t]+(.*)$/;
/** `## Phase <n>`, written as a level-2 heading's text. */
const PHASE_BODY = /^Phase[ \t]+([0-9]+)[ \t]*$/;
/**
 * The id a line leads with. Only what cannot be a word may stand before it: punctuation,
 * spaces, a list number or letter, a ticked checkbox. No two branches may match the same
 * text, or a line without an id costs twice as much for every further piece; an empty box is
 * therefore left to the punctuation branch.
 */
const LEADING_ID =
  /^(?:\[[xX]\]|[0-9]+[.)]|[A-Za-z][.)](?=[ \t])|[^\p{L}\p{N}])*([A-Za-z][A-Za-z0-9]*)-([0-9]+)(?:\.([0-9]+))?(?![A-Za-z0-9-])/u;
/** A third-level heading, the level requirements are declared at, however it is spaced. */
const THIRD_LEVEL = /^[ \t]{0,3}###(?!#)/;
/** An HTML tag; `<FR-1.1>` is not one, so it stays readable. */
const HTML_TAG = /<\/?[A-Za-z][A-Za-z0-9]*(?:[ \t][^<>]*)?\/?>/g;
const HTML_ENTITY = /&(?:[A-Za-z]+|#[0-9]+|#x[0-9A-Fa-f]+);/g;
/** Marks that change how text looks, or cannot be seen, without changing what it says. */
const INVISIBLE_MARKS = /[\\*_`~]|\p{Cf}/gu;
/** The dashes a hyphen is easily replaced by. */
const OTHER_DASHES = /[\u2010-\u2015\u2212]/g;
const CODE_SPAN = /`[^`]*`/g;
/**
 * The Verify marker anywhere on a line, however it is dressed: emphasised, spaced before the
 * colon, or in another case. A marker is never a pointer: it says how a criterion is proven, so
 * a line that carries one is read for it or refused, never approved with no pointer.
 */
const VERIFY_NAMED = /(?:^|[^A-Za-z0-9])Verify[*_]*[ \t]*:/i;
/** The colon written as an entity, which a reader sees as a colon. */
const COLON_ENTITY = /&(?:colon|#0*58|#x0*3a);/gi;
/** A code fence: up to three spaces, then the mark and what follows it. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** The Verify marker and the pointers after it, on the AC's own line. */
const VERIFY_MARK = /[ \t]Verify:[ \t]*(.*)$/;
const MIDDLE_DOT = '·';
const DOMAIN = /^[a-z]+(-[a-z]+)*$/;
const CHECK_NAME = /^[a-z][a-z0-9-]*$/;
const TEST_ID = /^T-[A-Z0-9-]+$/;

/** A requirement as it is being read. */
interface OpenRequirement {
  readonly id: string;
  readonly title: string;
  readonly domain: string | null;
  readonly phase: number;
  readonly line: number;
  readonly textLines: string[];
  readonly acs: SpecAcceptanceCriterion[];
}

/** The paths a requirement id was declared at, in file order. */
function remember(
  seen: Map<string, number>,
  id: string,
  line: number,
  kind: 'requirement' | 'AC',
  problems: SpecProblem[],
): void {
  const first = seen.get(id);
  if (first !== undefined) {
    problems.push({ line, message: `${kind} id ${id} is already declared at line ${first}` });
    return;
  }
  seen.set(id, line);
}

/** The first line of a YAML error, without the position the caller adds itself. */
function yamlMessage(message: string): string {
  const firstLine = message.split('\n')[0] ?? message;
  return firstLine.replace(/[ \t]+at line [0-9]+, column [0-9]+:$/, '').trim();
}

/** The phase the front matter declares, and the line the body starts on. */
function readFrontMatter(
  lines: readonly string[],
  problems: SpecProblem[],
): { phase: number | undefined; bodyStart: number } {
  if ((lines[0] ?? '').trim() !== '---') return { phase: undefined, bodyStart: 0 };

  let close = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] as string).trim() === '---') {
      close = index;
      break;
    }
  }
  if (close === -1) {
    problems.push({ line: 1, message: 'the front matter has no closing "---"' });
    return { phase: undefined, bodyStart: lines.length };
  }

  const counter = new LineCounter();
  // The front matter starts on line 2 of the file, so a line it reports is one short.
  const offset = 1;
  const document = parseDocument(lines.slice(1, close).join('\n'), { lineCounter: counter, uniqueKeys: true });
  const refusals = [...document.errors, ...document.warnings];
  for (const failure of refusals) {
    problems.push({ line: (failure.linePos?.[0]?.line ?? 1) + offset, message: yamlMessage(failure.message) });
  }
  // YAML the reader refused or warned about is not read for settings: it already is a problem.
  if (refusals.length > 0) return { phase: undefined, bodyStart: close + 1 };

  const data: unknown = document.toJS();
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    problems.push({
      line: lineOfKey(document, counter, null, offset),
      message: 'the front matter must be a mapping of keys to values',
    });
    return { phase: undefined, bodyStart: close + 1 };
  }

  const record = data as Record<string, unknown>;
  if (!Object.hasOwn(record, 'phase')) return { phase: undefined, bodyStart: close + 1 };

  const phase = record['phase'];
  if (typeof phase !== 'number' || !Number.isInteger(phase) || phase < 1) {
    problems.push({
      line: lineOfKey(document, counter, 'phase', offset),
      message: `phase must be a whole number of 1 or more, not ${JSON.stringify(phase)}`,
    });
    return { phase: undefined, bodyStart: close + 1 };
  }
  return { phase, bodyStart: close + 1 };
}

/** The line a front-matter key is written on, or the first line of the block. */
function lineOfKey(
  document: ReturnType<typeof parseDocument>,
  counter: LineCounter,
  key: string | null,
  offset: number,
): number {
  const contents = document.contents;
  if (contents === null) return 1 + offset;
  const pair =
    key !== null && isMap(contents)
      ? contents.items.find((item) => String((item.key as { value?: unknown } | null | undefined)?.value) === key)
      : undefined;
  const range = ((pair?.key ?? contents) as { range?: [number, number, number] | null }).range ?? null;
  return range === null ? 1 + offset : counter.linePos(range[0]).line + offset;
}

/** `title · domain`, as a requirement heading writes it. */
function splitTitle(heading: string): { title: string; domain: string | null } {
  const at = heading.lastIndexOf(MIDDLE_DOT);
  if (at === -1) return { title: heading.trim(), domain: null };
  const tail = heading.slice(at + MIDDLE_DOT.length).trim();
  if (!DOMAIN.test(tail)) return { title: heading.trim(), domain: null };
  return { title: heading.slice(0, at).trim(), domain: tail };
}

/** Why one pointer is not a Verify pointer, or undefined when it is. */
function pointerProblem(pointer: string): string | undefined {
  if (pointer === 'auto' || pointer === 'manual') return undefined;
  if (pointer.startsWith('exit ') && pointer.slice('exit '.length).trim() !== '') return undefined;
  if (pointer.startsWith('check:')) {
    return CHECK_NAME.test(pointer.slice('check:'.length)) ? undefined : `the check name in "${pointer}" is not a check name`;
  }
  if (TEST_ID.test(pointer)) return undefined;
  return `has a Verify pointer that is not one of ${VERIFY_FORMS}: ${JSON.stringify(pointer)}`;
}

/** The pointers after `Verify:`, split the only way the grammar allows. */
function pointersOf(after: string): string[] {
  return after
    .split(';')
    .map((pointer) => pointer.trim())
    .filter((pointer) => pointer !== '');
}

/** The two messages a declaration that is not in the one valid form gets. */
function declarationProblem(id: string, criterion: boolean): string {
  return criterion
    ? `AC ${id} must be declared by a "- " bullet at the left margin, under its requirement heading`
    : `requirement ${id} must be declared by a "### ${id} <title> · <domain>" heading`;
}

/** The line without its closed HTML comments: what a comment holds is deliberately hidden. */
function withoutComments(line: string): string {
  let kept = '';
  let from = 0;
  for (;;) {
    const start = line.indexOf('<!--', from);
    if (start === -1) break;
    const end = line.indexOf('-->', start + 4);
    if (end === -1) break;
    kept += `${line.slice(from, start)} `;
    from = end + 3;
  }
  return kept + line.slice(from);
}

/** The line as a reader sees it, so that dressing an id up does not hide it. */
function asSeen(line: string): string {
  return withoutComments(line)
    .normalize('NFKC')
    .replace(HTML_TAG, ' ')
    .replace(HTML_ENTITY, ' ')
    .replace(INVISIBLE_MARKS, '')
    .replace(OTHER_DASHES, '-');
}

interface LeadingId {
  readonly id: string;
  readonly prefix: string;
  readonly criterion: boolean;
  readonly rest: string;
}

function leadingId(seen: string): LeadingId | null {
  const found = LEADING_ID.exec(seen);
  if (found === null) return null;
  const [matched, prefix, number, criterion] = found as unknown as [string, string, string, string | undefined];
  const id = criterion === undefined ? `${prefix}-${number}` : `${prefix}-${number}.${criterion}`;
  return { id, prefix: prefix.toUpperCase(), criterion: criterion !== undefined, rest: seen.slice(matched.length) };
}

/** Whether the line carries a Verify marker outside inline code, where it is only named. */
function namesVerify(line: string): boolean {
  const outsideCode = line.replace(CODE_SPAN, ' ');
  if (VERIFY_NAMED.test(outsideCode)) return true;
  // The marker as a reader sees it: tags, emphasis of any depth, invisible marks and
  // look-alike characters do not hide it.
  return VERIFY_NAMED.test(asSeen(outsideCode.replace(COLON_ENTITY, ':')));
}

/**
 * What a line that is not in the one form still means to declare: an id, an AC with no id
 * (`'verify'`), or nothing (null).
 */
function meantToDeclare(line: string, prefixes: ReadonlySet<string>): LeadingId | 'verify' | null {
  const seen = asSeen(line);
  const lead = leadingId(seen);
  const verify = namesVerify(line);
  if (lead !== null && (verify || prefixes.has(lead.prefix) || THIRD_LEVEL.test(seen))) return lead;
  return verify ? 'verify' : null;
}

function unreadProblem(unread: LeadingId | 'verify'): string {
  return unread === 'verify'
    ? 'this line has a Verify pointer but is not an AC line'
    : declarationProblem(unread.id, unread.criterion);
}

interface Line {
  readonly line: string;
  readonly number: number;
}

/**
 * The lines the grammar reads. A fenced block is an example the owner wrote, so nothing inside
 * it is read; a fence that is never closed is reported, because it hides the rest of the file.
 */
function outsideFences(lines: readonly string[], bodyStart: number): { read: Line[]; unclosed: number | null } {
  const read: Line[] = [];
  let fence: string | null = null;
  let openedAt = 0;

  for (let index = bodyStart; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const found = FENCE.exec(line);
    const mark = found === null ? '' : (found[1] as string);
    const after = found === null ? '' : (found[2] as string);
    if (fence !== null) {
      // Only the same mark, at least as long and with nothing after it, closes the block.
      if (mark.startsWith(fence) && after.trim() === '') fence = null;
      continue;
    }
    // Backticks later on the line make it inline code rather than a fence.
    if (found !== null && !(mark.startsWith('`') && after.includes('`'))) {
      fence = mark;
      openedAt = index + 1;
      continue;
    }
    read.push({ line, number: index + 1 });
  }
  return { read, unclosed: fence === null ? null : openedAt };
}

/** The id prefixes a file declares requirements and ACs with, in the one form or not. */
function declaredPrefixes(read: readonly Line[]): Set<string> {
  const prefixes = new Set<string>();
  for (const { line } of read) {
    const canonical = (REQUIREMENT_HEADING.exec(line) ?? ACCEPTANCE_LINE.exec(line))?.[1];
    if (canonical !== undefined) prefixes.add(canonical.slice(0, canonical.indexOf('-')));
    const seen = asSeen(line);
    const lead = leadingId(seen);
    if (lead !== null && (namesVerify(line) || THIRD_LEVEL.test(seen))) prefixes.add(lead.prefix);
  }
  return prefixes;
}

function closeRequirement(open: OpenRequirement, requirements: SpecRequirement[]): void {
  requirements.push({
    id: open.id,
    title: open.title,
    domain: open.domain,
    phase: open.phase,
    text: open.textLines.join('\n').trim(),
    line: open.line,
    acs: open.acs,
  });
}

/**
 * Reads one spec file.
 *
 * Returns what the file declares and every problem found, so a caller can refuse an approval
 * with all of them at once, or show a draft's problems beside the requirements that are fine.
 */
export function parseSpec(text: string): ParsedSpec {
  const problems: SpecProblem[] = [];
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_SPEC_BYTES) {
    return {
      requirements: [],
      problems: [{ line: 1, message: `the file is larger than 1 MiB (${bytes} bytes)` }],
    };
  }

  // Every character the patterns' `.` cannot cross ends a line, so none of them can meet one
  // and go back over a long line looking for another way through.
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/);
  const front = readFrontMatter(lines, problems);
  const requirements: SpecRequirement[] = [];
  const requirementIds = new Map<string, number>();
  const acIds = new Map<string, number>();

  let phase = front.phase ?? DEFAULT_PHASE;
  let open: OpenRequirement | null = null;
  const close = (): void => {
    if (open !== null) closeRequirement(open, requirements);
    open = null;
  };

  const { read, unclosed } = outsideFences(lines, front.bodyStart);
  const prefixes = declaredPrefixes(read);

  for (const { line, number } of read) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const level = (heading[1] as string).length;
      const body = heading[2] as string;

      const phaseHeading = level === 2 ? PHASE_BODY.exec(body) : null;
      if (phaseHeading !== null) {
        close();
        phase = Number(phaseHeading[1]);
        continue;
      }

      const requirement = level === 3 ? REQUIREMENT_HEADING.exec(line) : null;
      if (requirement !== null) {
        close();
        const id = requirement[1] as string;
        const { title, domain } = splitTitle(requirement[2] ?? '');
        if (title === '') problems.push({ line: number, message: `requirement ${id} has no title` });
        remember(requirementIds, id, number, 'requirement', problems);
        open = { id, title, domain, phase, line: number, textLines: [], acs: [] };
        continue;
      }

      // A heading that still means to declare something is a problem. Others are prose.
      const unread = meantToDeclare(line, prefixes);
      if (unread !== null) {
        problems.push({ line: number, message: unreadProblem(unread) });
        if (level <= 3) {
          close();
          // The requirement is kept, so its ACs are still read and nothing is dropped.
          if (unread !== 'verify' && !unread.criterion) {
            const title = unread.rest.replace(/^[\]):.\u2013\u2014\-\s]+/, '').trim();
            if (title === '') problems.push({ line: number, message: `requirement ${unread.id} has no title` });
            remember(requirementIds, unread.id, number, 'requirement', problems);
            open = { id: unread.id, title, domain: null, phase, line: number, textLines: [], acs: [] };
          }
        }
        continue;
      }

      // A heading deeper than a requirement is a sub-section of it; the rest end it.
      if (level <= 3) close();
      continue;
    }

    const acceptance = ACCEPTANCE_LINE.exec(line);
    if (acceptance !== null) {
      const requirement = acceptance[1] as string;
      const id = `${requirement}.${acceptance[2] as string}`;
      if (open === null) {
        problems.push({ line: number, message: `AC ${id} is not under a requirement heading` });
        continue;
      }
      const rest = acceptance[3] as string;
      const marker = VERIFY_MARK.exec(rest);
      const text = marker === null ? rest : rest.slice(0, marker.index);
      const pointers = marker === null ? [] : pointersOf(marker[1] as string);

      remember(acIds, id, number, 'AC', problems);
      if (requirement !== open.id) {
        problems.push({ line: number, message: `AC ${id} does not start with the requirement id ${open.id}` });
      }
      // A marker the exact form does not read is not silently dropped: the pointers after it
      // would never be seen, so a check it names could go unchecked.
      if (namesVerify(text)) {
        problems.push({
          line: number,
          message: `AC ${id} has a Verify marker that is not written \`Verify: <pointer>\``,
        });
      }
      for (const pointer of pointers) {
        const why = pointerProblem(pointer);
        if (why !== undefined) problems.push({ line: number, message: `AC ${id} ${why}` });
      }
      open.acs.push({
        id,
        requirement,
        text: text.trim(),
        verify: pointers,
        line: number,
      });
      continue;
    }

    // A declaration written in another form is still a declaration, and it is never dropped.
    const unread = meantToDeclare(line, prefixes);
    if (unread !== null) {
      problems.push({ line: number, message: unreadProblem(unread) });
      continue;
    }

    if (line.trim() === '' || open === null) continue;

    // Prose under the heading is the requirement's own text, before its first AC.
    if (open.acs.length === 0) {
      open.textLines.push(line);
      continue;
    }
    const last = open.acs[open.acs.length - 1] as SpecAcceptanceCriterion;
    problems.push({
      line: number,
      message: `this line follows AC ${last.id} and is not part of it; an AC ends at the end of its line`,
    });
  }
  close();
  if (unclosed !== null) {
    problems.push({ line: unclosed, message: 'this code fence is never closed, so nothing after it is read' });
  }

  return { requirements, problems };
}

/** The problems as lines to print, each naming the line it is on. */
export function formatProblems(problems: readonly SpecProblem[]): string[] {
  return problems.map((problem) => `line ${problem.line}: ${problem.message}`);
}
