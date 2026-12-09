import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { ICONS, MANIFEST_PATH, renderIcon } from '../../src/ui/pwa.ts';
import { STYLE } from '../../src/ui/style.ts';
import { send, uiSandbox } from './helpers.ts';
import { seedStore, SEEDED_AT, SMALL } from './views-fixture.ts';

/** Every page shape the UI serves: the five views, one record of each, the form and a refusal. */
async function everyPage(): Promise<{ pages: Array<{ name: string; path: string; html: string; view: string | undefined }>; dispose: () => Promise<void>; port: number; get: (path: string) => Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }> }> {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-design-'));
  const ui = await uiSandbox({ home, now: new Date(SEEDED_AT) });
  const seeded = seedStore(ui.db, home, SMALL);
  const challenge = ui.prepare('test.probe', 'probe-subject');
  const wanted: Array<[string, string, string | undefined]> = [
    ['decisions', '/decisions', 'decisions'],
    ['workspaces', '/workspaces', 'workspaces'],
    ['one project', `/projects/${seeded.project}`, 'workspaces'],
    ['tasks', '/tasks', 'tasks'],
    ['one task', `/tasks/${seeded.taskKey}`, 'tasks'],
    ['reports', '/reports', 'reports'],
    ['one report', `/reports/${seeded.reportId}`, 'reports'],
    ['a decision form', `/decide/${challenge.challenge_id}`, 'decisions'],
    ['a page that is not there', '/nothing-here', undefined],
  ];
  const pages = [];
  for (const [name, path, view] of wanted) {
    const answer = await ui.get(path);
    pages.push({ name, path, html: answer.text, view });
  }
  return {
    pages,
    port: ui.port,
    get: (path) => ui.get(path),
    dispose: async () => {
      await ui.dispose();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A length in the stylesheet, in rem, from `2.75rem` or from a custom property that holds one. */
function remOf(value: string): number {
  const named = /^var\((--[a-z-]+)\)$/.exec(value);
  const resolved = named === null ? value : new RegExp(`${named[1] as string}:\\s*([0-9.]+rem)`).exec(STYLE)?.[1] ?? '';
  const match = /^([0-9.]+)rem$/.exec(resolved);
  assert.ok(match !== null, `${value} is a length in rem`);
  return Number(match[1]);
}

/** The declarations of every rule whose selector list contains `selector`, base rules first. */
function ruleOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = [...STYLE.matchAll(new RegExp(`(?:^|[\\n}{])\\s*([^{}@]*)\\{([^}]*)\\}`, 'g'))]
    .filter((match) => (match[1] as string).split(',').some((part) => part.trim() === selector || new RegExp(`(^|\\s)${escaped}$`).test(part.trim())))
    .map((match) => match[2] as string);
  assert.ok(found.length > 0, `the stylesheet has a rule for ${selector}`);
  return found.join(';');
}

test('FR-804.6 every page declares a mobile viewport, follows the system colour scheme, has the navigation and no script', async () => {
  const site = await everyPage();
  try {
    for (const page of site.pages) {
      assert.match(page.html, /<meta name="viewport" content="width=device-width, initial-scale=1[^"]*">/, `${page.name} has a mobile viewport`);
      assert.match(page.html, /<meta name="theme-color" content="#[0-9a-f]{6}" media="\(prefers-color-scheme: light\)">/, `${page.name} sets the light browser bar`);
      assert.match(page.html, /<meta name="theme-color" content="#[0-9a-f]{6}" media="\(prefers-color-scheme: dark\)">/, `${page.name} sets the dark browser bar`);
      assert.doesNotMatch(page.html, /<script/i, `${page.name} has no script`);
      const links = [...page.html.matchAll(/<nav class="tabs"[^>]*>(.*?)<\/nav>/gs)][0]?.[1] ?? '';
      for (const target of ['/decisions', '/workspaces', '/tasks', '/reports']) {
        assert.match(links, new RegExp(`href="${target}"`), `${page.name} links ${target} from the navigation`);
      }
      const current = [...links.matchAll(/<a href="([^"]*)" aria-current="page">/g)].map((match) => match[1]);
      assert.deepEqual(current, page.view === undefined ? [] : [`/${page.view}`], `${page.name} marks the view it belongs to`);
    }
  } finally {
    await site.dispose();
  }
});

test('FR-804.6 the stylesheet gives a phone a page that does not scroll sideways, a desktop a side rail, and every control a 44 px target', () => {
  assert.match(STYLE, /@media \(prefers-color-scheme: dark\)/, 'a dark set follows the system');
  assert.match(STYLE, /color-scheme: light dark/);
  assert.match(STYLE, /:focus-visible\s*\{[^}]*outline: 3px solid/, 'keyboard focus is shown');
  assert.match(STYLE, /@media \(min-width: 56rem\)/, 'a desktop layout exists');
  assert.match(ruleOf('body'), /overflow-wrap: anywhere/, 'a long name wraps instead of widening the page');
  assert.match(ruleOf('pre'), /overflow-x: auto/, 'a wide block scrolls inside itself, not the page');
  assert.match(ruleOf('pre'), /max-width: 100%/);
  assert.doesNotMatch(STYLE, /[^-]width:\s*[0-9.]+px|min-width:\s*(?!44px)[0-9.]+px/, 'no fixed pixel width that could overflow 360 px');
  const target = 2.75;
  for (const selector of ['input', 'button', 'summary']) {
    assert.ok(remOf(/min-height:\s*([^;]+);/.exec(ruleOf(selector))?.[1]?.trim() ?? '') >= target, `${selector} is at least 44 px tall`);
  }
  assert.ok(remOf(/min-height:\s*([^;]+);/.exec(ruleOf('.tabs a'))?.[1]?.trim() ?? '') >= target, 'a tab is at least 44 px tall');
  assert.match(ruleOf('.tabs a'), /min-width: 44px/);
  assert.match(ruleOf('input'), /font: inherit/, 'a form field keeps the 16 px body type so a phone does not zoom in');
  assert.match(ruleOf('.tabs'), /position: fixed/, 'on a phone the tabs sit at the bottom');
});

test('FR-804.7 the UI serves a web app manifest and its icons, and every page links them', async () => {
  const site = await everyPage();
  try {
    const answer = await site.get(MANIFEST_PATH);
    assert.equal(answer.status, 200);
    assert.match(String(answer.headers['content-type']), /^application\/manifest\+json/);
    const manifest = JSON.parse(answer.text) as Record<string, unknown>;
    assert.equal(manifest['name'], 'Nova');
    assert.equal(manifest['short_name'], 'Nova');
    assert.equal(manifest['display'], 'standalone');
    assert.equal(manifest['start_url'], '/decisions');
    assert.match(String(manifest['theme_color']), /^#[0-9a-f]{6}$/);
    assert.match(String(manifest['background_color']), /^#[0-9a-f]{6}$/);

    const icons = manifest['icons'] as Array<{ src: string; sizes: string; type: string; purpose: string }>;
    for (const wanted of [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']] as const) {
      assert.ok(icons.some((icon) => icon.sizes === wanted[0] && icon.purpose === wanted[1] && icon.type === 'image/png'), `an ${wanted[1]} icon of ${wanted[0]}`);
    }
    for (const src of [...icons.map((icon) => icon.src), '/icons/apple-touch-icon.png']) {
      const file = await send(site.port, src, { headers: { host: `127.0.0.1:${site.port}` } });
      assert.equal(file.status, 200, `${src} is served`);
      assert.equal(file.headers['content-type'], 'image/png', `${src} is an image`);
      assert.match(String(file.headers['cache-control']), /max-age=/, `${src} may be cached`);
    }

    for (const page of site.pages) {
      assert.match(page.html, new RegExp(`<link rel="manifest" href="${MANIFEST_PATH.replace('.', '\\.')}">`), `${page.name} links the manifest`);
      assert.match(page.html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png">/, `${page.name} links the touch icon`);
    }
    assert.match(String((await site.get('/decisions')).headers['content-security-policy']), /manifest-src 'self'/, 'the page may load its own manifest');
  } finally {
    await site.dispose();
  }
});

test('FR-804.7 each icon is a valid PNG of the size it says, drawn full-bleed only when it is maskable', () => {
  for (const spec of ICONS) {
    const png = renderIcon(spec.size, spec.maskable);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${spec.path} has the PNG signature`);
    let offset = 8;
    let width = 0;
    let height = 0;
    const data: Buffer[] = [];
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const type = png.toString('ascii', offset + 4, offset + 8);
      const body = png.subarray(offset + 8, offset + 8 + length);
      assert.equal(png.readUInt32BE(offset + 8 + length), crc32(png.subarray(offset + 4, offset + 8 + length)), `${spec.path} chunk ${type} has a valid checksum`);
      if (type === 'IHDR') {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
      }
      if (type === 'IDAT') data.push(body);
      offset += 12 + length;
    }
    assert.equal(width, spec.size, `${spec.path} is ${spec.size} px wide`);
    assert.equal(height, spec.size);
    const raw = inflateSync(Buffer.concat(data));
    assert.equal(raw.length, spec.size * (1 + spec.size * 4), `${spec.path} holds every pixel`);
    const pixel = (x: number, y: number): number[] => {
      const at = y * (1 + spec.size * 4) + 1 + x * 4;
      return [raw[at] as number, raw[at + 1] as number, raw[at + 2] as number, raw[at + 3] as number];
    };
    const corner = pixel(0, 0);
    assert.equal(corner[3], spec.maskable ? 255 : 0, `${spec.path} corner is ${spec.maskable ? 'filled' : 'transparent'}`);
    const middle = pixel(Math.round(spec.size * 0.33), Math.round(spec.size * 0.5));
    assert.ok((middle[0] as number) > 200 && (middle[1] as number) > 200 && (middle[2] as number) > 200, `${spec.path} has the white letter in the middle`);
    const field = pixel(Math.round(spec.size * 0.5), Math.round(spec.size * 0.9));
    assert.ok((field[2] as number) > (field[0] as number), `${spec.path} has the blue field`);
  }
});

test('FR-804.7 the UI registers no service worker and answers only for its own host', async () => {
  const site = await everyPage();
  try {
    for (const path of ['/sw.js', '/service-worker.js', '/serviceworker.js']) {
      assert.equal((await site.get(path)).status, 404, `${path} is not served`);
    }
    for (const page of site.pages) assert.doesNotMatch(page.html, /serviceWorker|navigator\./, `${page.name} registers nothing`);
    const stranger = await send(site.port, MANIFEST_PATH, { headers: { host: 'example.test' } });
    assert.equal(stranger.status, 403, 'the manifest is not served to a host that was not allowed');
  } finally {
    await site.dispose();
  }
});

test('a decision about a task names the task as a link to its page', async () => {
  const site = await everyPage();
  try {
    const decisions = site.pages.find((page) => page.path === '/decisions')?.html ?? '';
    assert.match(decisions, /<span class="head"><a href="\/tasks\/APP-1">APP-1<\/a><\/span>/, 'the heading of a task decision is the way into the task');
  } finally {
    await site.dispose();
  }
});
