/**
 * Reading the arguments of a tool call.
 *
 * Tool arguments come from an agent, so every value is checked before it reaches the service:
 * a wrong type, a blank required field, a string over its bound or a list over its length is a
 * usage error naming the tool and the field, never a coercion. Nothing here decides what the
 * call reaches — a tool has one operation and its arguments only fill that operation's body.
 */
import { usageError } from '../core/errors.ts';

/** The longest task key a tool accepts. */
export const MAX_TASK_KEY = 64;

/** The longest agent label a claim accepts; the service refuses a longer one too. */
export const MAX_AGENT_LABEL = 64;

/** A lease id is 128 random bits, written as hex. */
export const LEASE_ID = /^[0-9a-f]{32}$/;

/** A commit id: a short or full sha1, or a sha256. */
export const COMMIT_ID = /^[0-9a-f]{6,64}$/i;

/** The longest note one call may carry. */
export const MAX_NOTE_CHARS = 4000;

/** The longest objective a propose accepts. */
export const MAX_OBJECTIVE_CHARS = 2000;

/** The longest branch name a propose accepts. */
export const MAX_BRANCH_CHARS = 255;

/** The longest repo reference a tool accepts: an id, an id prefix or a path. */
export const MAX_REPO_CHARS = 512;

/** The longest project slug. */
export const MAX_PROJECT_CHARS = 64;

/** The longest submission summary. */
export const MAX_SUMMARY_CHARS = 4000;

/** The most requirement ids, dependencies or allowed paths one call may name. */
export const MAX_LIST_ITEMS = 100;

/** The most allowed-path globs a propose may name; the same bound `task create` applies. */
export const MAX_ALLOWED_PATHS = 64;

/** The longest allowed-path glob. */
export const MAX_GLOB_CHARS = 256;

/** Why a value was refused, phrased for the agent to fix on the next call. */
function invalid(tool: string, name: string, expected: string): Error {
  return usageError(
    `Invalid "${name}" for ${tool}: expected ${expected}.`,
    `Pass "${name}" as ${expected} in the tool arguments.`,
  );
}

/** Untrusted arguments of one tool call, read by type and bound. */
export class ToolArgs {
  private readonly raw: Record<string, unknown>;
  private readonly tool: string;

  constructor(raw: unknown, tool: string, allowed: readonly string[]) {
    this.tool = tool;
    if (raw === undefined || raw === null) {
      this.raw = {};
      return;
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw usageError(
        `The arguments of ${tool} must be one JSON object.`,
        `Send {"…": …}; an array or a scalar is not a tool call.`,
      );
    }
    const record = raw as Record<string, unknown>;
    // A member the schema does not name is refused rather than ignored: an argument that
    // looks like it names another operation must never travel beside the call.
    for (const name of Object.keys(record)) {
      if (allowed.includes(name)) continue;
      throw usageError(
        `Invalid arguments for ${tool}: "${name}" is not a member of its schema.`,
        `Send only: ${allowed.length === 0 ? '(no members)' : allowed.join(', ')}.`,
      );
    }
    this.raw = record;
  }

  /** A required, non-blank string of at most `max` characters. */
  requiredString(name: string, max: number): string {
    const value = this.raw[name];
    if (typeof value !== 'string') throw invalid(this.tool, name, 'a string');
    const trimmed = value.trim();
    if (trimmed === '') throw invalid(this.tool, name, 'a non-empty string');
    if (value.length > max) throw invalid(this.tool, name, `a string of at most ${String(max)} characters`);
    return value;
  }

  /** An optional string; absent, `null` and blank all mean the field is not named. */
  optionalString(name: string, max: number): string | undefined {
    const value = this.raw[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw invalid(this.tool, name, 'a string');
    if (value.trim() === '') return undefined;
    if (value.length > max) throw invalid(this.tool, name, `a string of at most ${String(max)} characters`);
    return value;
  }

  /** A required lease id, in the one shape a claim answers with. */
  requiredLease(name: string): string {
    const value = this.requiredString(name, 32);
    if (!LEASE_ID.test(value)) {
      throw invalid(this.tool, name, 'a lease id of 32 lowercase hex characters');
    }
    return value;
  }

  /** A required commit id. */
  requiredCommit(name: string): string {
    const value = this.requiredString(name, 64);
    if (!COMMIT_ID.test(value)) {
      throw invalid(this.tool, name, 'a commit id of 6 to 64 hex characters');
    }
    return value;
  }

  /** An optional flag; absent, `null` and `false` all mean the field is not asked for. */
  optionalBoolean(name: string): boolean | undefined {
    const value = this.raw[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') throw invalid(this.tool, name, 'true or false');
    return value;
  }

  /**
   * An optional list of strings: an array, checked entry by entry and then by length.
   *
   * A single string is not accepted where the schema says an array: the coercion would let one
   * value mean two things, and the length bound applies in one place only.
   */
  optionalList(name: string, maxItems: number, maxLength: number): string[] | undefined {
    const value = this.raw[name];
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) throw invalid(this.tool, name, 'an array of strings');

    const items: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string') throw invalid(this.tool, name, 'an array of strings');
      const trimmed = entry.trim();
      if (trimmed === '') continue;
      if (trimmed.length > maxLength) {
        throw invalid(this.tool, name, `entries of at most ${String(maxLength)} characters`);
      }
      items.push(trimmed);
    }
    if (items.length > maxItems) {
      throw invalid(this.tool, name, `at most ${String(maxItems)} entries`);
    }
    return items;
  }
}
