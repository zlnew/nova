/**
 * Installing the agent guide.
 *
 * One canonical directory owns the bytes; each harness reads it through a link, or through a
 * copy where a filesystem refuses links. Every directory Nova creates carries
 * `.nova-managed.json`, and that marker is the whole safety rule: a path without it belongs to
 * the owner, so install refuses rather than overwrite, and the owner keeps the last word on
 * their own files.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { refusedError } from '../core/errors.ts';
import { requireBundledSkill } from './asset.ts';
import { layoutFor, selectHarnesses, type HarnessId } from './harnesses.ts';
import type { SkillRoot } from './root.ts';

/** Marker written inside every directory Nova manages. */
export const MANAGED_MARKER = '.nova-managed.json';

/** Value of `package` in a marker this tool owns. */
export const MANAGED_PACKAGE = 'nova';

export interface ManagedMarker {
  readonly package: string;
  readonly version: string;
  readonly installed_at: string;
}

/** Health of one skill directory on disk. */
export type EntryState = 'missing' | 'linked' | 'copied' | 'stale' | 'unmanaged';

export type EntryMode = 'symlink' | 'copy';

export interface EntryInfo {
  readonly state: EntryState;
  readonly version: string | null;
  readonly mode: EntryMode | null;
}

export interface TargetReport {
  readonly harness: HarnessId;
  readonly path: string;
  readonly state: EntryState;
  readonly version: string | null;
  readonly mode: EntryMode | null;
  readonly changed: boolean;
}

export interface InstallReport {
  readonly root: string;
  readonly version: string;
  readonly changed: boolean;
  readonly canonical: {
    readonly path: string;
    readonly installed: boolean;
    readonly managed: boolean;
    readonly version: string;
    readonly changed: boolean;
  };
  readonly targets: readonly TargetReport[];
}

export interface StatusReport {
  readonly root: string;
  readonly version: string;
  readonly installed: boolean;
  readonly managed: boolean;
  readonly version_match: boolean;
  readonly targets: readonly TargetReport[];
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Reads the management marker, treating a malformed one as "not ours". */
export function readMarker(dir: string): ManagedMarker | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, MANAGED_MARKER), 'utf8')) as Partial<ManagedMarker>;
    if (typeof parsed.package !== 'string' || typeof parsed.version !== 'string') return null;
    return {
      package: parsed.package,
      version: parsed.version,
      installed_at: typeof parsed.installed_at === 'string' ? parsed.installed_at : '',
    };
  } catch {
    return null;
  }
}

function writeMarker(dir: string, version: string, installedAt: string): void {
  const marker: ManagedMarker = { package: MANAGED_PACKAGE, version, installed_at: installedAt };
  writeFileSync(join(dir, MANAGED_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
}

function pointsAtCanonical(link: string, canonical: string): boolean {
  let target: string;
  try {
    target = resolve(dirname(link), readlinkSync(link));
  } catch {
    return false;
  }
  return target === resolve(canonical) || realpathOr(target) === realpathOr(canonical);
}

/** Classifies one path: absent, ours and current, ours and out of date, or the owner's. */
export function classifyEntry(path: string, canonical: string, canonicalVersion: string | null): EntryInfo {
  const stats = lstatOrNull(path);
  if (stats === null) return { state: 'missing', version: null, mode: null };

  if (stats.isSymbolicLink()) {
    if (!pointsAtCanonical(path, canonical)) return { state: 'unmanaged', version: null, mode: 'symlink' };
    if (canonicalVersion === null) return { state: 'stale', version: null, mode: 'symlink' };
    return { state: 'linked', version: canonicalVersion, mode: 'symlink' };
  }

  if (!stats.isDirectory()) return { state: 'unmanaged', version: null, mode: null };

  const marker = readMarker(path);
  if (marker === null || marker.package !== MANAGED_PACKAGE) return { state: 'unmanaged', version: null, mode: null };
  const matches = canonicalVersion !== null && marker.version === canonicalVersion;
  return { state: matches ? 'copied' : 'stale', version: marker.version, mode: 'copy' };
}

function canonicalState(canonical: string): { installed: boolean; managed: boolean; version: string | null } {
  const stats = lstatOrNull(canonical);
  if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) {
    return { installed: false, managed: false, version: null };
  }
  const marker = readMarker(canonical);
  const managed = marker !== null && marker.package === MANAGED_PACKAGE;
  return {
    installed: existsSync(join(canonical, 'SKILL.md')),
    managed,
    version: managed ? marker.version : null,
  };
}

function removeEntry(path: string): void {
  const stats = lstatOrNull(path);
  if (stats === null) return;
  if (stats.isDirectory() && !stats.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
  else unlinkSync(path);
}

/** Writes the canonical copy through a sibling staging directory and one rename. */
function writeCanonical(canonical: string, source: string, version: string, installedAt: string): void {
  const parent = dirname(canonical);
  mkdirSync(parent, { recursive: true });
  const stage = join(parent, `.nova.tmp-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(stage, { recursive: true });
    cpSync(source, stage, { recursive: true, dereference: true });
    writeMarker(stage, version, installedAt);
    removeEntry(canonical);
    renameSync(stage, canonical);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

const SYMLINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EROFS']);

/** Materialises one harness path: a link first, a marked copy where links are refused. */
function writeTarget(
  path: string,
  canonical: string,
  version: string,
  installedAt: string,
): { state: EntryState; mode: EntryMode } {
  removeEntry(path);
  mkdirSync(dirname(path), { recursive: true });
  try {
    symlinkSync(canonical, path, 'dir');
    return { state: 'linked', mode: 'symlink' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === undefined || !SYMLINK_FALLBACK_CODES.has(code)) throw error;
  }
  cpSync(canonical, path, { recursive: true, dereference: true });
  writeMarker(path, version, installedAt);
  return { state: 'copied', mode: 'copy' };
}

export interface InstallOptions {
  readonly root: SkillRoot;
  readonly agent: string | undefined;
  readonly version: string;
  readonly now: Date;
}

/**
 * Installs or refreshes the canonical copy and every selected harness.
 *
 * Every conflict is found before the first write, so a refused run leaves the filesystem
 * untouched and the owner's files as they were.
 */
export function installSkill(options: InstallOptions): InstallReport {
  const { root, version } = options;
  const { dir: source } = requireBundledSkill();
  const installedAt = options.now.toISOString();
  const selection = selectHarnesses(root, options.agent);
  const before = canonicalState(root.canonical);

  const conflicts: string[] = [];
  if (lstatOrNull(root.canonical) !== null && !before.managed) conflicts.push(root.canonical);

  const targets = selection.ids.map((harness) => {
    const layout = layoutFor(harness, root);
    const current = classifyEntry(layout.skillDir, root.canonical, before.version);
    if (current.state === 'unmanaged') conflicts.push(layout.skillDir);
    return { harness, path: layout.skillDir, current };
  });

  if (conflicts.length > 0) {
    const list = conflicts.map((path) => `\n  ${path}`).join('');
    throw refusedError(
      `Refusing to replace ${conflicts.length} path${conflicts.length === 1 ? '' : 's'} Nova does not manage:${list}`,
      'Move it aside, then run "nova skill install" again; "nova skill status" shows only what Nova manages.',
    );
  }

  const canonicalChanged = !(before.installed && before.managed && before.version === version);
  if (canonicalChanged) writeCanonical(root.canonical, source, version, installedAt);

  const reports = targets.map(({ harness, path, current }): TargetReport => {
    const currentEnough = current.state === 'linked' && current.version === version;
    if (currentEnough) {
      return { harness, path, state: current.state, version: current.version, mode: current.mode, changed: false };
    }
    const written = writeTarget(path, root.canonical, version, installedAt);
    return { harness, path, state: written.state, version, mode: written.mode, changed: true };
  });

  return {
    root: root.canonical,
    version,
    changed: canonicalChanged || reports.some((report) => report.changed),
    canonical: { path: root.canonical, installed: true, managed: true, version, changed: canonicalChanged },
    targets: reports,
  };
}

/** Reports the canonical copy and both harness paths, whether or not they exist. */
export function skillStatus(options: { root: SkillRoot; version: string }): StatusReport {
  const { root, version } = options;
  const canonical = canonicalState(root.canonical);
  const targets = (['claude', 'pi'] as const).map((harness): TargetReport => {
    const layout = layoutFor(harness, root);
    const info = classifyEntry(layout.skillDir, root.canonical, canonical.version);
    return { harness, path: layout.skillDir, state: info.state, version: info.version, mode: info.mode, changed: false };
  });
  return {
    root: root.canonical,
    version,
    installed: canonical.installed,
    managed: canonical.managed,
    version_match: canonical.installed && canonical.version === version,
    targets,
  };
}
