/**
 * The environment one check runs in.
 *
 * A check is code the owner wrote into their own config, not code nova trusts: it runs as the
 * owner's user and can read whatever that user can read. What it must not get for free is the
 * service's environment, which holds the GitHub token, the other repositories' credentials and
 * everything else the service was started with. So a check gets its own names and values from
 * the service environment, the four variables a toolchain needs to work at all, and the `NOVA_*`
 * names the service sets for it — and nothing else. The value of every declared name is also
 * what gets masked out of what the check prints.
 */
const KEEP = ['PATH', 'HOME', 'LANG', 'TMPDIR'] as const;

/** The prefix a check may see: the service's own variables, not the owner's secrets. */
const NOVA_PREFIX = 'NOVA_';

/** A check's environment, and the values that must not reach what is stored. */
export interface CheckEnvironment {
  readonly env: NodeJS.ProcessEnv;
  /** The non-empty values of the declared names, to replace in logs and reports. */
  readonly secrets: readonly string[];
}

/** Builds the environment for one check from the service environment and its declared names. */
export function checkEnvironment(serviceEnv: NodeJS.ProcessEnv, declared: readonly string[]): CheckEnvironment {
  const env: NodeJS.ProcessEnv = {};
  const secrets: string[] = [];

  for (const name of KEEP) {
    const value = serviceEnv[name];
    if (value !== undefined) env[name] = value;
  }

  for (const [name, value] of Object.entries(serviceEnv)) {
    if (name.startsWith(NOVA_PREFIX) && value !== undefined) env[name] = value;
  }

  for (const name of declared) {
    const value = serviceEnv[name];
    if (value === undefined) continue;
    env[name] = value;
    if (value !== '') secrets.push(value);
  }

  if (env['PATH'] === undefined) env['PATH'] = '/usr/local/bin:/usr/bin:/bin';
  return { env, secrets };
}
