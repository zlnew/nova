/**
 * The pages the UI listener serves.
 *
 * Server-rendered strings with one inline stylesheet: no script, no external request, no build
 * step (FR-804.4, NFR-13.2). Everything that comes from the database is escaped here, because
 * it carries text the owner does not control in advance, such as a diff or a branch name.
 */
import type { ShownDecision } from '../decisions/kinds.ts';
import { renderFacts } from '../decisions/render.ts';
import { MANIFEST_PATH } from './pwa.ts';
import { STYLE, THEME_DARK, THEME_LIGHT } from './style.ts';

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

/** The views every page links to, so a reader is never stuck on one of them. */
const NAV = [
  ['decisions', '/decisions', 'Decisions', 'M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0'],
  ['workspaces', '/workspaces', 'Workspaces', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  ['tasks', '/tasks', 'Tasks', 'M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2'],
  ['reports', '/reports', 'Reports', 'M7 3h8l4 4v14H7zM14 3v5h5M10 13h6M10 17h6'],
] as const;

/** The view a page belongs to, so its tab can say where the reader is. */
export type ViewName = (typeof NAV)[number][0];

function nav(active: ViewName | undefined): string {
  const tabs = NAV.map(
    ([name, path, label, icon]) =>
      `<a href="${path}"${name === active ? ' aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icon}"/></svg><span>${label}</span></a>`,
  ).join('');
  return `<div class="rail"><header class="top"><a class="brand" href="/decisions">nova</a></header><nav class="tabs" aria-label="Views">${tabs}</nav></div>`;
}

/**
 * One whole page: the head, the one inline stylesheet, the navigation and the views above the body.
 *
 * The head makes the page a web app: the manifest, the theme colour of the browser bar in the
 * light and the dark scheme, and the touch icon (FR-804.7). No script is ever added.
 */
export function page(title: string, body: string, active?: ViewName): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="${THEME_LIGHT}" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="${THEME_DARK}" media="(prefers-color-scheme: dark)">
<meta name="color-scheme" content="light dark">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<link rel="manifest" href="${MANIFEST_PATH}">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<title>${escapeHtml(title)} · nova</title>
<style>${STYLE}</style>
</head>
<body>
${nav(active)}
<main>
${body}
</main>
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
    'decisions',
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
    'decisions',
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
