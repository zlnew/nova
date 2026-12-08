/**
 * The pages the UI listener serves.
 *
 * Server-rendered strings with one inline stylesheet: no script, no external request, no build
 * step (FR-804.4, NFR-13.2). Everything that comes from the database is escaped here, because
 * it carries text the owner does not control in advance, such as a diff or a branch name.
 */
import type { ShownDecision } from '../decisions/kinds.ts';
import { renderFacts } from '../decisions/render.ts';

/** The characters that would end an attribute or open a tag. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escapes text and stops once it has spent `budget` bytes, saying how much it left out.
 *
 * A report or a note is written by code nobody reviews before it is stored, so it is shown as
 * the text it is and never as markup. It can also be longer than a page may weigh, so the whole
 * string is escaped here, a character at a time: what comes back is complete escaped text and
 * never a half-written entity.
 */
export function escapedWithin(text: string, budget: number): { readonly html: string; readonly left: number } {
  const parts: string[] = [];
  let used = 0;
  let seen = 0;
  for (const character of text) {
    const escaped = ESCAPES[character] ?? character;
    // A character outside ASCII weighs at most four bytes, which is what it costs here.
    const cost = character.charCodeAt(0) < 128 ? escaped.length : 4;
    if (used + cost > budget) return { html: parts.join(''), left: [...text].length - seen };
    parts.push(escaped);
    used += cost;
    seen += 1;
  }
  return { html: parts.join(''), left: 0 };
}

/** The longest one value may be in a row, before it is cut and marked as cut. */
export const MAX_TEXT = 200;

/** Text from a record, cut to one readable line and escaped. */
export function text(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return escapeHtml(flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT)}…` : flat);
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 52rem; padding: 2rem 1rem 4rem; }
  nav { border-bottom: 1px solid #8884; font-size: 0.9rem; margin: 0 0 1.5rem; padding-bottom: 0.75rem; }
  nav a { margin-right: 1rem; }
  h1 { font-size: 1.4rem; margin: 0 0 0.25rem; }
  h2 { font-size: 1.1rem; margin: 1.5rem 0 0.25rem; }
  .subject { font-family: ui-monospace, monospace; margin: 0 0 1rem; }
  .meta { color: #666; font-size: 0.9rem; margin: 0 0 1rem; }
  .row { margin: 0.15rem 0; overflow-wrap: anywhere; }
  .label { font-weight: 600; margin-right: 0.5rem; }
  code, pre { font-family: ui-monospace, monospace; }
  pre { background: #00000010; border-radius: 6px; overflow-x: auto; padding: 1rem; white-space: pre-wrap; word-break: break-word; }
  form { border-top: 1px solid #8884; margin-top: 1.5rem; padding-top: 1.5rem; }
  label { display: block; font-weight: 600; margin: 0.75rem 0 0.25rem; }
  input, select { box-sizing: border-box; font: inherit; padding: 0.4rem; width: 100%; }
  button { font: inherit; margin-top: 1.25rem; padding: 0.5rem 1rem; }
  .notice { border-left: 4px solid currentColor; padding-left: 1rem; }
`;

/** The views every page links to, so a reader is never stuck on one of them. */
const NAV = [
  ['/decisions', 'Needs your decision'],
  ['/workspaces', 'Workspaces'],
  ['/tasks', 'Tasks'],
  ['/reports', 'Reports'],
] as const;

function nav(): string {
  return `<nav>${NAV.map(([path, name]) => `<a href="${path}">${name}</a>`).join('')}</nav>`;
}

/** One whole page: the head, the one inline stylesheet and the views above the body. */
export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · nova</title>
<style>${STYLE}</style>
</head>
<body>
${nav()}
${body}
</body>
</html>
`;
}

export interface DecisionPageInput {
  readonly shown: ShownDecision;
  readonly digest: string;
  readonly expiresAt: string;
  /** The per-page token: the challenge this form decides. */
  readonly token: string;
}

/** The decision form: what is being decided, the digest, the passphrase and a note. */
export function decisionPage(input: DecisionPageInput): string {
  const facts = renderFacts(input.shown);
  return page(
    `Decision ${input.digest}`,
    [
      `<h1>${escapeHtml(input.shown.kind)}</h1>`,
      `<p class="subject">${escapeHtml(input.shown.subject)}</p>`,
      `<p class="meta">Digest <code>${escapeHtml(input.digest)}</code> · this challenge expires ${escapeHtml(input.expiresAt)}</p>`,
      `<pre>${escapeHtml(facts)}</pre>`,
      `<form method="post" action="/decide/${escapeHtml(input.token)}">`,
      `<input type="hidden" name="challenge_id" value="${escapeHtml(input.token)}">`,
      `<label for="passphrase">Passphrase</label>`,
      `<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required>`,
      `<label for="note">Note (optional)</label>`,
      `<input id="note" name="note" type="text" autocomplete="off">`,
      `<button type="submit">Record this decision</button>`,
      `</form>`,
    ].join('\n'),
  );
}

export interface DonePageInput {
  readonly kind: string;
  readonly subject: string;
  readonly digest: string;
  readonly at: string;
}

/** What the owner sees once a decision is recorded. */
export function donePage(input: DonePageInput): string {
  return page(
    'Decision recorded',
    [
      `<h1>Decision recorded</h1>`,
      `<p class="notice">${escapeHtml(input.kind)} on <code>${escapeHtml(input.subject)}</code>, digest <code>${escapeHtml(input.digest)}</code>, at ${escapeHtml(input.at)}.</p>`,
    ].join('\n'),
  );
}

export interface NoticePageInput {
  readonly title: string;
  readonly message: string;
  readonly hint?: string | undefined;
}

/** A refusal or a missing page, with the hint the service gave. */
export function noticePage(input: NoticePageInput): string {
  const parts = [`<h1>${escapeHtml(input.title)}</h1>`, `<p class="notice">${escapeHtml(input.message)}</p>`];
  if (input.hint !== undefined) parts.push(`<p class="meta">${escapeHtml(input.hint)}</p>`);
  return page(input.title, parts.join('\n'));
}
