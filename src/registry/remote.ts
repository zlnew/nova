/**
 * GitHub remotes.
 *
 * A clone's `origin` may be written as scp-like SSH, an SSH URL or an HTTPS URL. An SSH
 * host name is never trusted on its own: `ssh -G <host>` says which host it really
 * reaches, so an alias for github.com is accepted and an alias for anywhere else is not.
 * Nothing here opens a connection; `ssh -G` only prints the configuration a connection
 * would use.
 */
import { refusedError } from '../core/errors.ts';
import { firstLine, runCommand } from '../process/command.ts';

/** How the remote names its host: an SSH target, or an HTTP(S) URL. */
export type RemoteKind = 'ssh' | 'https';

/** A remote URL split into the parts registration needs. */
export interface ParsedRemote {
  readonly kind: RemoteKind;
  /** The host exactly as the URL names it, before SSH resolution. */
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

/** A remote proven to reach a GitHub repository. */
export interface GitHubRemote {
  readonly host: 'github.com';
  readonly owner: string;
  readonly name: string;
}

/** Runs `ssh -G <host>` and returns its stdout. Injected so tests need no ssh config. */
export type SshQuery = (host: string) => string;

/** The same query, awaited: what a caller that runs the real `ssh` needs. */
export type AsyncSshQuery = (host: string) => Promise<string>;

const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SCP_LIKE = /^[^@/\s]+@([^:/\s]+):(.+)$/;
const URL_LIKE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:[^@/\s]*@)?([^:/\s]+)(?::\d+)?\/(.+)$/;
const HOSTNAME_LINE = /^hostname\s+(\S+)\s*$/i;

/** Splits `owner/name` out of a remote path, or null when it is not exactly two parts. */
function splitPath(path: string): { owner: string; name: string } | null {
  const cleaned = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0] ?? '';
  const name = parts[1] ?? '';
  if (!OWNER_PATTERN.test(owner) || !OWNER_PATTERN.test(name)) return null;
  return { owner, name };
}

/** A host that starts with `-` would reach `ssh` as an option. */
const isOption = (host: string): boolean => host.startsWith('-');

/** Reads any supported remote URL; null when it names no `owner/name` on a host. */
export function parseRemote(url: string): ParsedRemote | null {
  const text = url.trim();
  if (text === '') return null;

  const likeUrl = URL_LIKE.exec(text);
  if (likeUrl !== null) {
    const scheme = (likeUrl[1] ?? '').toLowerCase();
    const host = likeUrl[2] ?? '';
    const path = splitPath(likeUrl[3] ?? '');
    if (path === null || isOption(host)) return null;
    if (scheme === 'ssh' || scheme === 'git+ssh') return { kind: 'ssh', host, ...path };
    if (scheme === 'https' || scheme === 'http') return { kind: 'https', host, ...path };
    return null;
  }

  const scpLike = SCP_LIKE.exec(text);
  if (scpLike !== null) {
    const host = scpLike[1] ?? '';
    const path = splitPath(scpLike[2] ?? '');
    if (path === null || isOption(host)) return null;
    return { kind: 'ssh', host, ...path };
  }

  return null;
}

/** The effective `hostname` of an `ssh -G` answer, lowercased; null when absent. */
export function sshHostname(output: string): string | null {
  for (const line of output.split('\n')) {
    const match = HOSTNAME_LINE.exec(line.trim());
    if (match !== null) return (match[1] ?? '').toLowerCase();
  }
  return null;
}

/**
 * Proves a remote URL reaches github.com and returns its owner and name.
 *
 * An SSH host is resolved through `query` even when it is literally `github.com`: the
 * machine's SSH config decides where a host goes, and a config that sends it elsewhere has
 * to refuse. An HTTPS URL must name github.com directly.
 */
export function resolveGitHubRemote(url: string, query: SshQuery): GitHubRemote {
  const parsed = requireRemote(url);
  if (parsed.kind === 'https') return decided(parsed, parsed.host.toLowerCase());
  return decided(parsed, sshHostname(query(parsed.host)));
}

/**
 * The same rule, for a query that answers asynchronously.
 *
 * The real `ssh -G` takes time, and the service cannot block on it, so a caller that runs
 * the command itself awaits the answer and then applies the rule the synchronous form uses.
 */
export async function resolveGitHubRemoteAsync(url: string, query: AsyncSshQuery): Promise<GitHubRemote> {
  const parsed = requireRemote(url);
  if (parsed.kind === 'https') return decided(parsed, parsed.host.toLowerCase());
  return decided(parsed, sshHostname(await query(parsed.host)));
}

/** The remote URL as a parsed remote, or a refusal when it names no GitHub repository. */
function requireRemote(url: string): ParsedRemote {
  const parsed = parseRemote(url);
  if (parsed === null) {
    throw refusedError(
      `The origin remote ${JSON.stringify(url)} is not a GitHub repository URL.`,
      'Point origin at GitHub, for example git@github.com:<owner>/<name>.git.',
    );
  }
  return parsed;
}

/** The one decision both forms take: the host a remote really reaches must be github.com. */
function decided(parsed: ParsedRemote, hostname: string | null): GitHubRemote {
  if (parsed.kind === 'https') {
    if (hostname !== 'github.com') {
      throw refusedError(
        `The origin remote names ${parsed.host}; a Nova repo is a GitHub repository at github.com.`,
        'Only a GitHub repository is a Nova repo; point origin at github.com.',
      );
    }
    return { host: 'github.com', owner: parsed.owner, name: parsed.name };
  }

  if (hostname !== 'github.com') {
    throw refusedError(
      `SSH host ${parsed.host} resolves to ${hostname ?? 'nothing'}, not github.com.`,
      'Give the host a Host block in your SSH config whose hostname is github.com.',
    );
  }
  return { host: 'github.com', owner: parsed.owner, name: parsed.name };
}

/**
 * The real `ssh -G`, run with the caller's environment and no prompt possible.
 *
 * The call is asynchronous: it shares the service process with the rest of Nova, and one
 * slow SSH configuration must not stop an answer to anyone else.
 */
export function systemSshQuery(env: NodeJS.ProcessEnv): AsyncSshQuery {
  return async (host) => {
    const result = await runCommand('ssh', ['-G', host], {
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: 10_000,
    });
    if (result.failure !== null) {
      throw refusedError(
        `Cannot resolve SSH host ${host}: ${result.failure}`,
        'Install OpenSSH, or point origin at an HTTPS GitHub URL.',
      );
    }
    if (result.code !== 0) {
      const cause = firstLine(result.stderr) || `exit ${String(result.code)}`;
      throw refusedError(
        `ssh -G ${host} failed: ${cause}`,
        'Fix the SSH configuration for that host, or use an HTTPS GitHub URL.',
      );
    }
    return result.stdout;
  };
}
