/**
 * Reading a text file that lives inside a repo.
 *
 * What an owner approves is the bytes of a file in their clone, so nothing else may stand in for
 * them: a path that leaves the repo, a symlink, a folder, a device or a FIFO is refused rather
 * than read, and never waited on. Every check is made on what was opened rather than on the name
 * that was asked for, the size comes from the open file so an oversized file is refused before
 * any of it is read, and text that is not valid UTF-8 is refused instead of being replaced with
 * characters nobody wrote.
 *
 * The digest is the sha256 of the bytes themselves, so the name an approval files a version under
 * is the name of the file it read.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from './canonical.ts';
import { isNovaError, NOT_FOUND, notFoundError, refusedError, usageError } from './errors.ts';

/** The most text a repo file may hold: a config or a spec names settings, it is not content. */
export const MAX_TEXT_FILE_BYTES = 1024 * 1024;

/** A file inside a repo, read once. */
export interface RepoFile {
  /** The repo-relative path, as it was named. */
  readonly path: string;
  readonly bytes: Buffer;
  readonly text: string;
  /** sha256 of `bytes`. */
  readonly digest: string;
}

/** A repo-relative path as its parts, or a refusal when it does not stay inside the repo. */
export function repoRelativeSegments(path: unknown): string[] {
  if (typeof path !== 'string') {
    throw usageError('A file inside the repo is named by its path.', 'Pass a path such as "docs/specs/requirements.md".');
  }
  const trimmed = path.trim();
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed === '') {
    throw usageError(
      `"${trimmed}" is not a path inside the repo.`,
      'Pass a path relative to the repo root, such as "docs/specs/requirements.md".',
    );
  }
  const segments = trimmed.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) {
    throw refusedError(`"${trimmed}" points outside the repo.`, 'Name a file inside the repo.');
  }
  if (segments.length === 0) {
    throw usageError(`"${trimmed}" does not name a file.`, 'Pass a path such as "docs/specs/requirements.md".');
  }
  return segments;
}

/** Text that is not valid UTF-8 refuses, rather than turning bytes nobody wrote into text. */
function decode(bytes: Buffer, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw refusedError(
      `${path} is not valid UTF-8.`,
      'Save the file as UTF-8: nova stores the bytes it was shown and cannot read text that is not.',
    );
  }
}

/** The folder stats of one component, refusing a link and a file where a folder should be. */
function folderInsideRepo(parent: string, segment: string, path: string): string {
  const full = join(parent, segment);
  let stats;
  try {
    stats = lstatSync(full);
  } catch {
    throw notFoundError(`There is no ${path}.`, 'Name a file that is in the repo.');
  }
  if (stats.isSymbolicLink()) {
    throw refusedError(
      `${path} runs through a symbolic link.`,
      'Nova reads only files that are in the repo itself; replace the link with the real folder.',
    );
  }
  if (!stats.isDirectory()) {
    throw refusedError(`${path} runs through ${segment}, which is not a folder.`, 'Name a file that is in the repo.');
  }
  return full;
}

/**
 * Reads one file inside `root`, or refuses it.
 *
 * Absent is not found (exit 3); a link, a folder, a device, a FIFO, a file over `maxBytes` or
 * text that is not UTF-8 is refused (exit 4). Nothing is read from a file that fails a check,
 * and a FIFO is never opened, so a read can never wait on a writer that does not exist.
 */
export function readRepoFile(root: string, path: string, options: { maxBytes?: number } = {}): RepoFile {
  const maxBytes = options.maxBytes ?? MAX_TEXT_FILE_BYTES;
  const segments = repoRelativeSegments(path);

  let folder = root;
  for (const segment of segments.slice(0, -1)) folder = folderInsideRepo(folder, segment, path);

  const name = segments[segments.length - 1] as string;
  const target = join(folder, name);
  let before;
  try {
    before = lstatSync(target);
  } catch {
    throw notFoundError(`There is no ${path}.`, 'Name a file that is in the repo.');
  }
  if (before.isSymbolicLink()) {
    throw refusedError(
      `${path} is a symbolic link.`,
      'Nova reads only regular files in the repo; a link could hand over anything.',
    );
  }
  if (!before.isFile()) {
    throw refusedError(
      `${path} is not a regular file.`,
      'A spec or a config is one regular file in the repo, not a folder, a pipe or a device.',
    );
  }

  const handle = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // The name could have been replaced between the check and the open, so the open file decides.
    const opened = fstatSync(handle);
    if (!opened.isFile()) {
      throw refusedError(`${path} is not a regular file.`, 'A spec or a config is one regular file in the repo.');
    }
    if (opened.size > maxBytes) {
      const limit = maxBytes === MAX_TEXT_FILE_BYTES ? '1 MiB' : `${maxBytes} bytes`;
      throw refusedError(
        `${path} is larger than ${limit} (${opened.size} bytes).`,
        'A spec or a config names settings; keep the file under the limit.',
      );
    }

    const bytes = Buffer.alloc(opened.size);
    let read = 0;
    while (read < bytes.length) {
      const got = readSync(handle, bytes, read, bytes.length - read, read);
      if (got <= 0) break;
      read += got;
    }
    const content = read === bytes.length ? bytes : bytes.subarray(0, read);
    return { path: segments.join('/'), bytes: content, text: decode(content, path), digest: sha256Hex(content) };
  } finally {
    closeSync(handle);
  }
}

/** Whether a failure means "there is no such file", which a caller may answer differently. */
export function isAbsentFile(error: unknown): boolean {
  return isNovaError(error) && error.code === NOT_FOUND;
}
