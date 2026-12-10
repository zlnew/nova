/**
 * The content-addressed blob store.
 *
 * Bytes are filed under the sha256 of themselves, so a name proves its content: a file that
 * does not hash to the name it sits under is refused on read instead of being returned as
 * something the owner approved. A write lands in a temporary file in the same directory, is
 * flushed to disk and only then renamed into place, and the directories are flushed after, so
 * a name that is returned holds complete bytes even across a power loss; a crash leaves a
 * temporary file, never a half-written blob.
 *
 * The store is a plain directory tree, so it outlives the database and can be read or copied
 * with ordinary tools. Nothing here knows what the bytes mean.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../core/canonical.ts';
import { internalError } from '../core/errors.ts';
import { faultPoint } from '../core/fault.ts';

const DIGEST = /^[0-9a-f]{64}$/;

/** Makes the names inside a directory durable. */
function flushDirectory(directory: string): void {
  const handle = openSync(directory, 'r');
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** Whether the file at `path` holds exactly the bytes that hash to `digest`. */
function holds(path: string, digest: string): boolean {
  try {
    return sha256Hex(readFileSync(path)) === digest;
  } catch {
    return false;
  }
}

export interface BlobStore {
  /** Directory the store lives in. */
  readonly root: string;
  /** Files the bytes and returns their sha256. Storing the same bytes twice is one file. */
  put(bytes: Uint8Array): string;
  /** The bytes filed under a digest; refuses a missing file and bytes that do not hash to it. */
  get(digest: string): Uint8Array;
  /** Path a digest is filed at, so a caller can report it. */
  path(digest: string): string;
}

/** A store at `root`, creating directories as it writes them. */
export function createBlobStore(root: string): BlobStore {
  const path = (digest: string): string => {
    if (!DIGEST.test(digest)) {
      throw internalError(
        `"${digest}" is not a blob digest.`,
        'A blob is named by the sha256 hex of its bytes; the reference is damaged.',
      );
    }
    return join(root, 'sha256', digest.slice(0, 2), digest);
  };

  return {
    root,
    path,

    put: (bytes) => {
      const digest = sha256Hex(bytes);
      const target = path(digest);
      // A damaged file under this name is written again rather than trusted.
      if (holds(target, digest)) return digest;

      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      const temporary = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
      const handle = openSync(temporary, 'wx', 0o600);
      try {
        try {
          writeFileSync(handle, bytes);
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
        // The rename is what makes the name exist: before it, only a temporary file does.
        renameSync(temporary, target);
        // The bytes are filed under their name and no row names them yet: a stop here is row 11
        // of the recovery table, which leaves the file for the owner to see and redoes the work.
        faultPoint('K11');
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
      for (const directory of [dirname(target), join(root, 'sha256'), root]) flushDirectory(directory);
      return digest;
    },

    get: (digest) => {
      let bytes: Buffer;
      try {
        bytes = readFileSync(path(digest));
      } catch {
        throw internalError(
          `The blob ${digest} is missing from ${root}.`,
          'The store is damaged; restore the state directory from a backup.',
        );
      }
      if (sha256Hex(bytes) !== digest) {
        throw internalError(
          `The blob ${digest} does not hash to its name.`,
          'The store is damaged: the bytes were not written by nova, or were changed after they were.',
        );
      }
      return bytes;
    },
  };
}
