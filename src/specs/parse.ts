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
 * - `- <REQ>.<k> <text> Verify: <pointer>(; <pointer>)*` is one AC of the requirement above it.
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
/** The id a line means to declare, whether or not it uses the one form the grammar reads. */
const DECLARED_TOKEN = /^([A-Z][A-Z0-9]*-[0-9]+)(?:\.([0-9]+))?(?=$|[^A-Za-z0-9-])/;
/** Markup that can stand before an id and hide it: quotes, bullets, emphasis, code, boxes, cells. */
const LEADING_MARKUP = /^(?:[ \t>*+_~`|#-]|\[[ xX]?\]|[0-9]+[.)])+/;
/** An AC id at the very start of a line, once its markup is set aside. */
const LEADING_AC_ID = /^([A-Z][A-Z0-9]*-[0-9]+\.[0-9]+)(?![A-Za-z0-9-])/;
/** A list item, however it is marked and however deep it is indented. */
const LIST_ITEM = /^([ \t]*)([-*+]|[0-9]+[.)])[ \t]+(.*)$/;
/** The fence around a block of code, whose contents are an example rather than the grammar. */
const FENCE = /^[ \t]*(```|~~~)/;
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

/** The id a line means to declare, with the text after it, when it is written in no valid form. */
function looseDeclaration(text: string): { readonly id: string; readonly criterion: boolean; readonly rest: string } | null {
  const item = LIST_ITEM.exec(text);
  const body = (item === null ? text.trimStart() : (item[3] as string)).trimStart();
  const declared = DECLARED_TOKEN.exec(body);
  if (declared === null) return null;
  const id = declared[2] === undefined ? (declared[1] as string) : `${declared[1]}.${declared[2]}`;
  return { id, criterion: declared[2] !== undefined, rest: body.slice((declared[0] as string).length) };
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

  const lines = text.split(/\r?\n/);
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

  let fence: string | null = null;
  let fenceLine = 0;

  for (let index = front.bodyStart; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const number = index + 1;

    // A fenced block is an example the owner wrote, so nothing inside it is read at all.
    const fenceMark = FENCE.exec(line);
    if (fence !== null) {
      if (fenceMark !== null && fenceMark[1] === fence) fence = null;
      continue;
    }
    if (fenceMark !== null) {
      fence = fenceMark[1] as string;
      fenceLine = number;
      continue;
    }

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

      // A heading that names an AC, or a third-level one that names a requirement, means to
      // declare something; only the one form is read. Other headings are prose.
      const loose = looseDeclaration(body);
      if (loose !== null && (loose.criterion || level === 3)) {
        problems.push({ line: number, message: declarationProblem(loose.id, loose.criterion) });
        if (level <= 3) {
          close();
          // The requirement is kept, so its ACs are still read and nothing is dropped.
          if (!loose.criterion) {
            const title = loose.rest.replace(/^[:.\u2013\u2014\-\s]+/, '').trim();
            if (title === '') problems.push({ line: number, message: `requirement ${loose.id} has no title` });
            remember(requirementIds, loose.id, number, 'requirement', problems);
            open = { id: loose.id, title, domain: null, phase, line: number, textLines: [], acs: [] };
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
      if (pointers.length === 0) {
        problems.push({ line: number, message: `AC ${id} has no Verify pointer` });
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
    // A bare requirement id in prose declares nothing; with a Verify pointer it was meant to.
    const loose = looseDeclaration(line);
    if (loose !== null && (loose.criterion || VERIFY_MARK.test(line))) {
      problems.push({ line: number, message: declarationProblem(loose.id, loose.criterion) });
      continue;
    }
    const hidden = LEADING_AC_ID.exec(line.replace(LEADING_MARKUP, ''));
    if (hidden !== null) {
      problems.push({ line: number, message: declarationProblem(hidden[1] as string, true) });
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
  if (fence !== null) {
    problems.push({ line: fenceLine, message: 'this code fence is never closed, so nothing after it is read' });
  }

  return { requirements, problems };
}

/** The problems as lines to print, each naming the line it is on. */
export function formatProblems(problems: readonly SpecProblem[]): string[] {
  return problems.map((problem) => `line ${problem.line}: ${problem.message}`);
}
