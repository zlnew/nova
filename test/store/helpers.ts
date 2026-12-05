import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Isolated scratch directory; nothing here touches the real state directory or HOME. */
export interface Sandbox {
  /** Temporary root for everything this test creates. */
  readonly root: string;
  path(...segments: string[]): string;
  mkdir(...segments: string[]): string;
  dispose(): void;
}

let counter = 0;

export function sandbox(): Sandbox {
  counter += 1;
  const root = mkdtempSync(join(tmpdir(), `nova-store-${process.pid}-${counter}-`));
  const path = (...segments: string[]): string => join(root, ...segments);
  return {
    root,
    path,
    mkdir: (...segments: string[]) => {
      const target = path(...segments);
      mkdirSync(target, { recursive: true });
      return target;
    },
    dispose: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Fixed timestamp used by fixtures where the value itself is irrelevant. */
export const AT = '2026-12-05T00:00:00.000Z';
