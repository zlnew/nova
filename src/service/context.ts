/**
 * What the service knows about itself, and what an operation can reach.
 *
 * The identity is fixed at start and travels to clients unchanged; the context is the only
 * way an operation touches the database or the log, which keeps every write behind the one
 * service process.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ServiceLogger } from './log.ts';
import type { ServiceSettings } from './settings.ts';

/** Identity of the running service. */
export interface ServiceInfo {
  readonly version: string;
  readonly pid: number;
  /** ISO-8601 UTC with milliseconds. */
  readonly started_at: string;
  readonly home: string;
  readonly socket: string;
  readonly database: string;
  readonly log: string;
  readonly settings: ServiceSettings;
}

/** Everything an operation may use. */
export interface ServiceContext {
  readonly db: DatabaseSync;
  readonly log: ServiceLogger;
  readonly info: ServiceInfo;
}
