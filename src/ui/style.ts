/**
 * The one stylesheet every page carries inline (FR-804.4, FR-804.6).
 *
 * Mobile first: the base rules are for a phone held in one hand, with a tab bar at the bottom
 * where a thumb reaches. From 56rem up the same markup becomes a desktop page with the
 * navigation as a side rail. Colours are tokens on `:root`; the dark set follows the system
 * setting. Nothing here needs a script, an image or a web font.
 */

/** The page background the browser chrome takes, per colour scheme. */
export const THEME_LIGHT = '#f6f7f9';
export const THEME_DARK = '#0d0f13';

/** The brand colour: the install icon and the manifest's theme. */
export const BRAND = '#2f5bea';

export const STYLE = `
:root {
  color-scheme: light dark;
  --bg: ${THEME_LIGHT};
  --surface: #ffffff;
  --surface-2: #eef0f4;
  --line: #dfe3e9;
  --text: #15181e;
  --muted: #566070;
  --accent: ${BRAND};
  --accent-ink: #ffffff;
  --focus: #1c47d4;
  --ok: #0b6b41;
  --ok-bg: #dff3e8;
  --warn: #7a4e00;
  --warn-bg: #fbeccb;
  --bad: #a31d26;
  --bad-bg: #fbe1e2;
  --info: #234f9e;
  --info-bg: #e2ebfa;
  --radius: 0.75rem;
  --tab-h: 3.75rem;
  --rail-w: 15rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: ${THEME_DARK};
    --surface: #161a21;
    --surface-2: #1e232c;
    --line: #2a303b;
    --text: #e8ebf0;
    --muted: #a0aab8;
    --accent: #86a0ff;
    --accent-ink: #0d0f13;
    --focus: #a9bbff;
    --ok: #62d69f;
    --ok-bg: #11301f;
    --warn: #f1c565;
    --warn-bg: #352708;
    --bad: #ff8d95;
    --bad-bg: #3a1417;
    --info: #94b4f5;
    --info-bg: #14233f;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  background: var(--bg);
  color: var(--text);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  margin: 0;
  min-height: 100vh;
  overflow-wrap: anywhere;
}
a { color: var(--accent); text-underline-offset: 0.18em; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 0.25rem; }

/* The rail: a slim bar on top and the tabs at the bottom of a phone; one side rail on a desktop. */
.top {
  align-items: center;
  background: var(--bg);
  border-bottom: 1px solid var(--line);
  display: flex;
  min-height: 3rem;
  padding: 0 1rem;
  padding-top: env(safe-area-inset-top);
  position: sticky;
  top: 0;
  z-index: 2;
}
.brand { color: var(--text); font-size: 1.15rem; font-weight: 700; letter-spacing: 0.02em; text-decoration: none; }
.brand::before { background: var(--accent); border-radius: 0.35rem; content: ""; display: inline-block; height: 0.9rem; margin-right: 0.5rem; width: 0.9rem; }
.tabs {
  background: var(--surface);
  border-top: 1px solid var(--line);
  bottom: 0;
  display: flex;
  left: 0;
  padding-bottom: env(safe-area-inset-bottom);
  position: fixed;
  right: 0;
  z-index: 3;
}
.tabs a {
  align-items: center;
  color: var(--muted);
  display: flex;
  flex: 1;
  flex-direction: column;
  font-size: 0.75rem;
  font-weight: 600;
  gap: 0.15rem;
  justify-content: center;
  min-height: var(--tab-h);
  min-width: 44px;
  padding: 0.4rem 0.25rem;
  text-align: center;
  text-decoration: none;
}
.tabs a[aria-current="page"] { color: var(--accent); }
.tabs svg { fill: none; height: 1.4rem; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; width: 1.4rem; }

main { margin: 0 auto; max-width: 46rem; padding: 1.25rem 1rem calc(var(--tab-h) + env(safe-area-inset-bottom) + 1.5rem); }

/* Text */
h1 { font-size: 1.6rem; letter-spacing: -0.01em; line-height: 1.2; margin: 0 0 0.35rem; }
h2 { color: var(--muted); font-size: 0.78rem; letter-spacing: 0.07em; margin: 2rem 0 0.5rem; text-transform: uppercase; }
.subject { font-size: 1.05rem; margin: 0 0 1rem; }
.meta { color: var(--muted); font-size: 0.92rem; margin: 0 0 1rem; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; }
code { background: var(--surface-2); border-radius: 0.3rem; padding: 0.05rem 0.3rem; }
pre {
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  margin: 0.75rem 0;
  max-width: 100%;
  overflow-x: auto;
  padding: 0.9rem 1rem;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Lists: a row is one line of a list; an item is one card of work the owner opens. */
.row { border-bottom: 1px solid var(--line); margin: 0; padding: 0.7rem 0; }
.row:last-of-type { border-bottom: 0; }
.label { color: var(--muted); display: block; font-size: 0.74rem; font-weight: 700; letter-spacing: 0.05em; margin-bottom: 0.1rem; text-transform: uppercase; }
.item {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  margin: 0.6rem 0;
  padding: 0.85rem 1rem;
}
.item .label { margin-bottom: 0.3rem; }
.item .sub { color: var(--muted); display: block; font-size: 0.88rem; margin-top: 0.2rem; }
.item .head { display: block; font-weight: 600; }
.chip {
  background: var(--surface-2);
  border-radius: 999px;
  color: var(--muted);
  display: inline-block;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.03em;
  line-height: 1.4;
  padding: 0.1rem 0.6rem;
  vertical-align: middle;
}
.chip.ok { background: var(--ok-bg); color: var(--ok); }
.chip.warn { background: var(--warn-bg); color: var(--warn); }
.chip.bad { background: var(--bad-bg); color: var(--bad); }
.chip.info { background: var(--info-bg); color: var(--info); }
.notice { background: var(--surface); border: 1px solid var(--line); border-left: 4px solid var(--accent); border-radius: var(--radius); margin: 0.75rem 0; padding: 0.85rem 1rem; }

/* Forms: every control is at least 44 px tall, and 16 px type so a phone does not zoom in. */
form { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); margin: 1.25rem 0; padding: 1rem; }
label { color: var(--muted); display: block; font-size: 0.85rem; font-weight: 600; margin: 0.9rem 0 0.3rem; }
label:first-child { margin-top: 0; }
input, select {
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 0.6rem;
  color: var(--text);
  font: inherit;
  min-height: 2.75rem;
  padding: 0.5rem 0.75rem;
  width: 100%;
}
button {
  background: var(--accent);
  border: 0;
  border-radius: 0.6rem;
  color: var(--accent-ink);
  cursor: pointer;
  font: inherit;
  font-weight: 700;
  margin-top: 1.1rem;
  min-height: 2.75rem;
  padding: 0.5rem 1.25rem;
  width: 100%;
}
details { margin: 1rem 0; }
summary { cursor: pointer; font-weight: 600; min-height: 2.75rem; padding: 0.6rem 0; }
details > form { margin-top: 0.25rem; }

/* A desktop: the tabs become a side rail and the page gets room to breathe. */
@media (min-width: 56rem) {
  body { display: grid; grid-template-columns: var(--rail-w) minmax(0, 1fr); }
  .rail { align-self: start; border-right: 1px solid var(--line); height: 100vh; position: sticky; top: 0; }
  .top { border-bottom: 0; min-height: 4rem; padding: 0 1.25rem; position: static; }
  .tabs {
    background: transparent;
    border-top: 0;
    flex-direction: column;
    padding: 0 0.75rem;
    position: static;
  }
  .tabs a {
    border-radius: 0.6rem;
    flex: none;
    flex-direction: row;
    font-size: 0.95rem;
    gap: 0.75rem;
    justify-content: flex-start;
    min-height: 2.75rem;
    padding: 0.5rem 0.75rem;
    text-align: left;
  }
  .tabs a[aria-current="page"] { background: var(--surface-2); }
  main { margin: 0; max-width: 56rem; padding: 2rem 2.5rem 4rem; width: 100%; }
  h1 { font-size: 1.9rem; }
  button { width: auto; }
  input, select { max-width: 28rem; }
}
@media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto !important; transition: none !important; } }
`;
