/**
 * Installing the agent guide.
 *
 * One canonical directory owns the bytes; each harness reads it through a link, or through a
 * copy where a filesystem refuses links. Every directory Nova creates carries
 * `.nova-managed.json`, and that marker is the whole safety rule: a path without it belongs to
 * the owner, so install refuses rather than overwrite, and the owner keeps the last word on
 * their own files.
 *
 * Checking every path first and writing second leaves a window in which an owner can create a
 * file under the same name. The writes below therefore never remove a path they did not just
 * read as Nova's, and a create that is missing makes nothing but its own entry: if anything is
 * there by the time the create runs, the create fails and the owner's entry stays.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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

/** True when the entry at `path` is a directory Nova marked, whatever version it holds. */
function isManagedDirectory(path: string): boolean {
  const stats = lstatOrNull(path);
  if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) return false;
  return readMarker(path)?.package === MANAGED_PACKAGE;
}

/** The refusal every write gives when a path stopped being the one it read. */
function notOurs(path: string): Error {
  return refusedError(
    `Refusing to replace ${path}: it is not a directory or link Nova manages.`,
    'Move it aside, then run "nova skill install" again; "nova skill status" shows what Nova manages.',
  );
}

/** A refusal for a failure to create a directory chain, naming the path in the way. */
function cannotCreate(subject: string, fallback: string, error: unknown): Error {
  const failure = error as NodeJS.ErrnoException;
  const at = typeof failure.path === 'string' && failure.path !== '' ? failure.path : fallback;
  return refusedError(
    `Cannot create ${subject}: ${at} is in the way and is not a directory.`,
    'Move it aside, then run "nova skill install" again.',
  );
}

/** True when `path` is a directory, or a link that leads to one. */
function leadsToDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Creates a directory chain, refusing rather than throwing a raw filesystem error.
 *
 * A link to a directory is a directory here: a home that keeps its config in a dotfiles checkout
 * is written through. Only the paths Nova owns must not be links.
 */
function makeDirectory(dir: string, subject: string): void {
  if (lstatOrNull(dir) !== null) {
    if (!leadsToDirectory(dir)) throw cannotCreate(subject, dir, { path: dir });
    return;
  }
  const parent = dirname(dir);
  if (parent !== dir) makeDirectory(parent, subject);
  try {
    mkdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR') throw cannotCreate(subject, dir, error);
    throw error;
  }
}

/** Removes one entry Nova owns; the caller has just read it and knows it is Nova's. */
function removeManagedEntry(path: string): void {
  const stats = lstatOrNull(path);
  if (stats === null) return;
  if (stats.isDirectory() && !stats.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
  else unlinkSync(path);
}

/**
 * Writes the canonical copy, through a staging directory beside it.
 *
 * The staged bytes carry the marker, so the directory that appears at `canonical` is Nova's from
 * its first entry. A directory that is not Nova's is refused before anything is removed, and a
 * create that finds something already there fails instead of deleting it.
 */
export function writeCanonical(canonical: string, source: string, version: string, installedAt: string): void {
  const parent = dirname(canonical);
  makeDirectory(parent, `the skill directory ${canonical}`);
  const stage = join(parent, `.nova.tmp-${String(process.pid)}-${String(Date.now())}`);
  try {
    mkdirSync(stage);
    cpSync(source, stage, { recursive: true, dereference: true });
    writeMarker(stage, version, installedAt);

    if (lstatOrNull(canonical) !== null) {
      // Read again, immediately before removing: what the install planned is not what it removes.
      if (!isManagedDirectory(canonical)) throw notOurs(canonical);
      removeManagedEntry(canonical);
    }
    try {
      mkdirSync(canonical);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') throw notOurs(canonical);
      throw error;
    }
    for (const entry of readdirSync(stage)) renameSync(join(stage, entry), join(canonical, entry));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const SYMLINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EROFS']);

/** Creates one harness path that does not exist yet, without removing anything. */
function createTarget(
  path: string,
  canonical: string,
  version: string,
  installedAt: string,
): { state: EntryState; mode: EntryMode } {
  try {
    symlinkSync(canonical, path, 'dir');
    return { state: 'linked', mode: 'symlink' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EEXIST') throw notOurs(path);
    if (code === undefined || !SYMLINK_FALLBACK_CODES.has(code)) {
      throw refusedError(
        `Cannot write the skill link at ${path}: ${code ?? 'the filesystem refused it'}.`,
        'Check the path and its permissions, then run "nova skill install" again.',
      );
    }
  }

  try {
    mkdirSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') throw notOurs(path);
    throw error;
  }
  try {
    cpSync(canonical, path, { recursive: true, dereference: true });
    writeMarker(path, version, installedAt);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  return { state: 'copied', mode: 'copy' };
}

/**
 * Materialises one harness path: a link to the canonical copy, or a marked copy where links are
 * refused. An entry Nova does not manage is refused, never removed.
 */
export function writeTarget(
  path: string,
  canonical: string,
  version: string,
  installedAt: string,
): { state: EntryState; mode: EntryMode } {
  makeDirectory(dirname(path), `the skill directory ${path}`);
  if (lstatOrNull(path) !== null) {
    // Read again, immediately before removing: a path that stopped being Nova's is refused here.
    if (classifyEntry(path, canonical, null).state !== 'stale') throw notOurs(path);
    removeManagedEntry(path);
  }
  return createTarget(path, canonical, version, installedAt);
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
 * untouched and the owner's files as they were. Targets are classified again after the canonical
 * copy is written, because a link that already points at it is current at the new version.
 */
export function installSkill(options: InstallOptions): InstallReport {
  const { root, version } = options;
  const { dir: source } = requireBundledSkill();
  const installedAt = options.now.toISOString();
  const selection = selectHarnesses(root, options.agent);
  const before = canonicalState(root.canonical);

  const conflicts: string[] = [];
  if (lstatOrNull(root.canonical) !== null && !before.managed) conflicts.push(root.canonical);

  const targets = selection.ids.map((harness) => layoutFor(harness, root).skillDir);
  for (const path of targets) {
    if (classifyEntry(path, root.canonical, before.version).state === 'unmanaged') conflicts.push(path);
  }
  if (conflicts.length > 0) {
    const list = conflicts.map((path) => `\n  ${path}`).join('');
    throw refusedError(
      `Refusing to replace ${String(conflicts.length)} path${conflicts.length === 1 ? '' : 's'} Nova does not manage:${list}`,
      'Move it aside, then run "nova skill install" again; "nova skill status" shows only what Nova manages.',
    );
  }

  const canonicalChanged = !(before.installed && before.managed && before.version === version);
  if (canonicalChanged) writeCanonical(root.canonical, source, version, installedAt);

  const reports = selection.ids.map((harness): TargetReport => {
    const path = layoutFor(harness, root).skillDir;
    const current = classifyEntry(path, root.canonical, version);
    const currentEnough = (current.state === 'linked' || current.state === 'copied') && current.version === version;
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
