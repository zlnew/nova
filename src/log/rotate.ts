/**
 * One log file that rotates itself.
 *
 * The service keeps its history in a bounded number of files: when the next record would
 * push the current file past the limit, the current file becomes `.1`, older files shift by
 * one, and the oldest is dropped. Keeping `keepFiles` files total bounds the disk the log
 * can take without a background task.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { internalError } from '../core/errors.ts';

/** Rotate when the current file would pass this size: 10 MB. */
export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Files kept on disk, the current one included: three. */
export const DEFAULT_LOG_KEEP_FILES = 3;
/** Mode of the log file; the state directory already keeps other users out. */
export const LOG_FILE_MODE = 0o600;

export interface RotatingFileOptions {
  /** The current file; archives are `<path>.1` through `<path>.<keepFiles - 1>`. */
  readonly path: string;
  readonly maxBytes?: number;
  readonly keepFiles?: number;
}

export class RotatingFile {
  readonly path: string;
  readonly maxBytes: number;
  readonly keepFiles: number;

  #fd: number | null = null;
  #size: number;
  #closed = false;

  constructor(options: RotatingFileOptions) {
    this.path = options.path;
    this.maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.keepFiles = options.keepFiles ?? DEFAULT_LOG_KEEP_FILES;

    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes <= 0) {
      throw internalError(`The log size limit must be a positive integer, got ${this.maxBytes}.`);
    }
    if (!Number.isSafeInteger(this.keepFiles) || this.keepFiles < 1) {
      throw internalError(`The log must keep at least one file, got ${this.keepFiles}.`);
    }

    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.#size = existsSync(this.path) ? statSync(this.path).size : 0;
  }

  /** Bytes in the current file. */
  get size(): number {
    return this.#size;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Appends one record, rotating first when it would not fit. */
  write(text: string): void {
    if (this.#closed) throw internalError(`The log file ${this.path} is closed.`);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (this.#size > 0 && this.#size + bytes > this.maxBytes) this.#rotate();
    this.#open();
    writeSync(this.#fd as number, text);
    this.#size += bytes;
  }

  /** Flushes and closes; calling it twice is safe. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#fd !== null) {
      closeSync(this.#fd);
      this.#fd = null;
    }
  }

  #open(): void {
    if (this.#fd === null) this.#fd = openSync(this.path, 'a', LOG_FILE_MODE);
  }

  #archive(index: number): string {
    return `${this.path}.${index}`;
  }

  #rotate(): void {
    if (this.#fd !== null) {
      closeSync(this.#fd);
      this.#fd = null;
    }

    const oldest = this.#archive(this.keepFiles - 1);
    if (existsSync(oldest)) rmSync(oldest);
    for (let index = this.keepFiles - 2; index >= 1; index -= 1) {
      const from = this.#archive(index);
      if (existsSync(from)) renameSync(from, this.#archive(index + 1));
    }
    if (existsSync(this.path)) renameSync(this.path, this.#archive(1));

    this.#size = 0;
  }
}
