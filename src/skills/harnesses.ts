/**
 * The harnesses that read the agent guide, and the paths each one owns.
 *
 * Two harnesses ship in Phase 1. A named harness is taken literally and its config directory
 * is created; detection without `--agent` only reports the ones already present, so installing
 * the guide never litters a home directory with folders for tools nobody uses.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { usageError } from '../core/errors.ts';
import type { SkillRoot } from './root.ts';

/** Harness ids accepted by `--agent`. */
export const HARNESS_IDS = ['claude', 'pi'] as const;

export type HarnessId = (typeof HARNESS_IDS)[number];

/** Where one harness keeps its skills, derived from the install root. */
export interface HarnessLayout {
  /** Parent config directory; its existence is what detection looks at. */
  readonly configDir: string;
  /** The directory the installer owns for this harness. */
  readonly skillDir: string;
}

export function layoutFor(id: HarnessId, root: SkillRoot): HarnessLayout {
  switch (id) {
    case 'claude':
      return layout(join(root.home, '.claude'));
    case 'pi':
      return layout(join(root.home, '.pi', 'agent'));
  }
}

function layout(configDir: string): HarnessLayout {
  return { configDir, skillDir: join(configDir, 'skills', 'nova') };
}

export function isHarnessId(value: string): value is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(value);
}

/** Parses one `--agent` value; anything but `auto` or a known harness is a usage error. */
export function parseAgentList(value: string): HarnessId[] {
  const trimmed = value.trim();
  if (trimmed === 'auto') return [];
  if (trimmed === '') {
    throw usageError(
      'Empty --agent harness list.',
      `Use --agent auto, or a comma-separated subset of: ${HARNESS_IDS.join(', ')}.`,
    );
  }
  const ids: HarnessId[] = [];
  for (const raw of trimmed.split(',')) {
    const name = raw.trim();
    if (name === '' || name === 'auto') {
      throw usageError(
        `Invalid --agent list "${value}": "auto" cannot be combined with a harness name.`,
        `Use --agent auto by itself, or a comma-separated list of: ${HARNESS_IDS.join(', ')}.`,
      );
    }
    if (!isHarnessId(name)) {
      throw usageError(
        `Unknown agent harness "${name}".`,
        `Use --agent auto, or a comma-separated subset of: ${HARNESS_IDS.join(', ')}.`,
      );
    }
    if (!ids.includes(name)) ids.push(name);
  }
  return ids;
}

/** Harnesses whose config directory already exists; the default when `--agent` is absent. */
export function detectHarnesses(root: SkillRoot): HarnessId[] {
  return HARNESS_IDS.filter((id) => existsSync(layoutFor(id, root).configDir));
}

export interface Selection {
  readonly ids: readonly HarnessId[];
  /** True when `--agent` named them, so a missing config directory may be created. */
  readonly explicit: boolean;
}

/** Resolves `--agent` into harness ids: named ones are literal, no flag means detection. */
export function selectHarnesses(root: SkillRoot, agent: string | undefined): Selection {
  if (agent === undefined) return { ids: detectHarnesses(root), explicit: false };
  const wanted = parseAgentList(agent);
  if (wanted.length === 0) return { ids: detectHarnesses(root), explicit: false };
  return { ids: wanted, explicit: true };
}
