/**
 * The service's own record of what it did.
 *
 * One JSON object per line, appended to the rotating log file. The log is a diagnostic aid,
 * never a source of truth: a record that cannot be written is swallowed so a full disk
 * cannot stop the service.
 */
import { RotatingFile, type RotatingFileOptions } from '../log/rotate.ts';

export type ServiceLogLevel = 'info' | 'warn' | 'error';

export interface ServiceLogEntry {
  readonly level: ServiceLogLevel;
  /** Stable dotted name, e.g. `service.started`, `request`. */
  readonly event: string;
  /** Everything else lands in the line as-is. */
  readonly [field: string]: unknown;
}

export interface ServiceLogger {
  readonly path: string;
  write(entry: ServiceLogEntry): void;
  close(): void;
}

/** Renders one record as the log line it becomes. */
export function formatLogLine(entry: ServiceLogEntry): string {
  const { level, event, ...fields } = entry;
  return `${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`;
}

export function createServiceLogger(
  path: string,
  options: Omit<RotatingFileOptions, 'path'> = {},
): ServiceLogger {
  const file = new RotatingFile({ path, ...options });
  return {
    path,
    write: (entry) => {
      try {
        file.write(formatLogLine(entry));
      } catch {
        // Diagnostics never break the service.
      }
    },
    close: () => {
      try {
        file.close();
      } catch {
        // Already closed.
      }
    },
  };
}
