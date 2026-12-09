/**
 * What makes the UI installable as a web app (FR-804.7): a manifest and its icons.
 *
 * There is no service worker and no script: a browser installs a page from its manifest alone,
 * and Nova's pages are live state that must never be served from a cache. The icons are drawn
 * here, once, from a few shapes and encoded as PNG with the zlib that ships with Node, so the
 * package carries no image file and no dependency.
 */
import { crc32, deflateSync } from 'node:zlib';
import { BRAND, THEME_LIGHT } from './style.ts';

/** One icon the listener serves: its path, pixel size, and whether it fills the whole square. */
export interface IconSpec {
  readonly path: string;
  readonly size: number;
  /** A maskable icon is full-bleed: the platform crops it to its own shape. */
  readonly maskable: boolean;
}

export const ICONS: readonly IconSpec[] = [
  { path: '/icons/icon-192.png', size: 192, maskable: false },
  { path: '/icons/icon-512.png', size: 512, maskable: false },
  { path: '/icons/maskable-512.png', size: 512, maskable: true },
  { path: '/icons/apple-touch-icon.png', size: 180, maskable: true },
];

/** Where the manifest is served from. */
export const MANIFEST_PATH = '/manifest.webmanifest';

/** The page the installed app opens on: what waits for the owner. */
export const START_PATH = '/decisions';

/** The manifest as the browser reads it, as JSON text. */
export function manifestJson(): string {
  return JSON.stringify(
    {
      name: 'Nova',
      short_name: 'Nova',
      description: 'What waits for your decision, and what your coding agents have done.',
      id: '/',
      start_url: START_PATH,
      scope: '/',
      display: 'standalone',
      orientation: 'any',
      theme_color: BRAND,
      background_color: THEME_LIGHT,
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    },
    null,
    2,
  );
}

/** The icon behind a path, or undefined when the listener serves none by that name. */
export function iconAt(path: string): Buffer | undefined {
  const spec = ICONS.find((candidate) => candidate.path === path);
  if (spec === undefined) return undefined;
  let png = cache.get(path);
  if (png === undefined) {
    png = renderIcon(spec.size, spec.maskable);
    cache.set(path, png);
  }
  return png;
}

const cache = new Map<string, Buffer>();

type Point = readonly [number, number];

/** Distance from a point to a segment: the stroke of a letter is every point within half its width. */
function distanceToSegment(point: Point, from: Point, to: Point): number {
  const [px, py] = point;
  const [ax, ay] = from;
  const [bx, by] = to;
  const dx = bx - ax;
  const dy = by - ay;
  const along = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + along * dx), py - (ay + along * dy));
}

/** The three strokes of an "N", inside the middle 40% of the square so a mask never cuts it. */
const STROKES: ReadonlyArray<readonly [Point, Point]> = [
  [[0.33, 0.3], [0.33, 0.7]],
  [[0.33, 0.3], [0.67, 0.7]],
  [[0.67, 0.3], [0.67, 0.7]],
];
const HALF_WIDTH = 0.045;

/** Inside the rounded square an "any" icon draws; a maskable icon fills the whole square. */
function insideShape(x: number, y: number, maskable: boolean): boolean {
  if (maskable) return true;
  const radius = 0.22;
  const cx = Math.min(Math.max(x, radius), 1 - radius);
  const cy = Math.min(Math.max(y, radius), 1 - radius);
  return Math.hypot(x - cx, y - cy) <= radius;
}

function mix(a: readonly number[], b: readonly number[], amount: number): number[] {
  return a.map((value, index) => value + ((b[index] as number) - value) * amount);
}

/** The icon as an RGBA PNG: a brand-coloured square with a white "N", edges smoothed by 4x4 sampling. */
export function renderIcon(size: number, maskable: boolean): Buffer {
  const top = [0x3d, 0x6b, 0xff];
  const bottom = [0x1f, 0x3f, 0xc0];
  const rows: Buffer[] = [];
  const samples = 4;
  for (let row = 0; row < size; row += 1) {
    const line = Buffer.alloc(1 + size * 4);
    for (let column = 0; column < size; column += 1) {
      let inside = 0;
      let letter = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const x = (column + (sx + 0.5) / samples) / size;
          const y = (row + (sy + 0.5) / samples) / size;
          if (!insideShape(x, y, maskable)) continue;
          inside += 1;
          if (STROKES.some(([from, to]) => distanceToSegment([x, y], from, to) <= HALF_WIDTH)) letter += 1;
        }
      }
      const total = samples * samples;
      const shade = mix(top, bottom, (row + column) / (2 * size));
      const colour = inside === 0 ? shade : mix(shade, [255, 255, 255], letter / inside);
      const offset = 1 + column * 4;
      line[offset] = Math.round(colour[0] as number);
      line[offset + 1] = Math.round(colour[1] as number);
      line[offset + 2] = Math.round(colour[2] as number);
      line[offset + 3] = Math.round((inside / total) * 255);
    }
    rows.push(line);
  }
  return encodePng(size, size, Buffer.concat(rows));
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** A PNG from rows that already start with their filter byte. */
function encodePng(width: number, height: number, filteredRows: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(filteredRows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
