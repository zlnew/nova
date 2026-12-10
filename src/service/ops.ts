/**
 * The operation registry.
 *
 * One op per thing a client may ask for, named `<noun>.<verb>`. Operations arrive through
 * this registry only, so a later feature adds a file with its handlers and registers them;
 * nothing in the transport changes.
 */
import { usageError } from '../core/errors.ts';
import type { ServiceContext } from './context.ts';

/** Who is asking. A mark from the client, not an authorization. */
export type ServiceClientKind = 'cli' | 'mcp';

/** One parsed API call. */
export interface ServiceRequest {
  readonly op: string;
  readonly client: ServiceClientKind;
  /** `X-Nova-Version` of the client. */
  readonly version: string;
  readonly body: unknown;
  /** Epoch ms after which the caller has given up; a write must not land after it. */
  readonly deadline?: number | undefined;
}

/** Answers one op; returning a value puts it in the `data` half of the envelope. */
export type ServiceHandler = (request: ServiceRequest, context: ServiceContext) => unknown | Promise<unknown>;

export interface OpRegistry {
  get(op: string): ServiceHandler | undefined;
  register(op: string, handler: ServiceHandler): void;
  names(): string[];
}

const OP_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;

/** True when `name` is an `<noun>.<verb>` op name. */
export function isOpName(name: string): boolean {
  return OP_PATTERN.test(name);
}

export function createOpRegistry(initial: Record<string, ServiceHandler> = {}): OpRegistry {
  const handlers = new Map<string, ServiceHandler>();
  const registry: OpRegistry = {
    get: (op) => handlers.get(op),
    register: (op, handler) => {
      if (!isOpName(op)) {
        throw usageError(
          `"${op}" is not a service op: an op is <noun>.<verb>, lowercase and dot-separated.`,
          'Name it after the command it mirrors, for example "task.claim".',
        );
      }
      handlers.set(op, handler);
    },
    names: () => [...handlers.keys()].sort(),
  };

  for (const [op, handler] of Object.entries(initial)) registry.register(op, handler);
  return registry;
}
