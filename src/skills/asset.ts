/**
 * Locating the bundled agent guide.
 *
 * The guide ships inside the package at `skills/nova/`. Resolving it from `import.meta.url`
 * rather than the caller's working directory is what makes the same code find the asset from
 * `src/skills/` in a checkout, from `dist/skills/` after a build, and from a global install.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalError } from '../core/errors.ts';

/** The one file an install copies into every harness. */
export const SKILL_ENTRY = 'SKILL.md';

/** The bundled skill package's directory; both source and build sit two levels below it. */
export function bundledSkillDir(): string {
  return fileURLToPath(new URL('../../skills/nova/', import.meta.url)).replace(/\/$/, '');
}

/** Fails loudly (exit 1) when a partial or tampered package lacks the guide. */
export function requireBundledSkill(): { dir: string } {
  const dir = bundledSkillDir();
  if (!existsSync(join(dir, SKILL_ENTRY))) {
    throw internalError(
      `The bundled agent guide is missing: ${join(dir, SKILL_ENTRY)}.`,
      'Reinstall the nova package; "skills/" ships inside it.',
    );
  }
  return { dir };
}

/** Reads the bundled guide, so a caller can show it or compare it. */
export function readBundledSkill(): string {
  return readFileSync(join(requireBundledSkill().dir, SKILL_ENTRY), 'utf8');
}
