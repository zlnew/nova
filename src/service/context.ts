/**
 * What the service knows about itself, and what an operation can reach.
 *
 * The identity is fixed at start and travels to clients unchanged; the context is the only
 * way an operation touches the database or the log, which keeps every write behind the one
 * service process.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PublishDeps } from '../publish/publish.ts';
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

/** What an operation that queues a run tells the service: work has arrived. */
export interface RunWaker {
  wake(): void;
}

/** Everything an operation may use. */
export interface ServiceContext {
  readonly db: DatabaseSync;
  readonly log: ServiceLogger;
  readonly info: ServiceInfo;
  /**
   * The run queue of this service, when one is going. An operation that queues a run wakes a
   * worker with it so the verification starts at once rather than at the next idle check.
   */
  readonly runs?: RunWaker | undefined;
  /**
   * What a step that reaches GitHub and the state directory reads, when the service has one:
   * the one limiter and token store of the process, never a second copy made per call.
   */
  readonly publish?: PublishDeps | undefined;
}
