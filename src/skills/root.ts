/**
 * Where the agent guide is installed for this owner.
 *
 * One canonical copy lives under the agent home; each harness reads that copy through a link,
 * so every agent sees one version. The root is a pure function of the environment, which is
 * what makes `install` and `status` agree about the same paths.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface SkillRoot {
  /** `.agents` directory that holds `skills/nova`. */
  readonly agentsHome: string;
  /** The canonical skill directory; a real directory, never a link. */
  readonly canonical: string;
  /** The owner's home, from which every harness config directory is derived. */
  readonly home: string;
}

function present(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Resolves the install root from the environment, defaulting to `~/.agents/skills/nova`. */
export function resolveSkillRoot(env: NodeJS.ProcessEnv): SkillRoot {
  const home = present(env.HOME) ? resolve(env.HOME) : homedir();
  const agentsHome = present(env.XDG_AGENTS_HOME) ? resolve(env.XDG_AGENTS_HOME) : join(home, '.agents');
  return { agentsHome, canonical: join(agentsHome, 'skills', 'nova'), home };
}
