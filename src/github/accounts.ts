/**
 * The `gh` shim: which GitHub accounts exist, and the token of each.
 *
 * Nova has no identity of its own. The token of a repo's named account is read through the
 * owner's `gh` login, kept in this process's memory, and never written anywhere: no file, no
 * log, no event, and no error message. A token GitHub refuses is forgotten and fetched once
 * more, so a token rotated in `gh` is picked up without a restart.
 *
 * A call that cannot answer for any reason never prompts: `gh` runs with prompting disabled
 * and its stdin closed, and a failure comes back as a one-line cause for the repo's access
 * record.
 */
import { firstLine, runCommand, type CommandResult } from '../process/command.ts';

/** Reading a token either yields it or names why it could not be read. */
export type TokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly cause: string };

/** Listing the accounts either yields their logins or names why they could not be read. */
export type LoginsResult =
  | { readonly ok: true; readonly logins: readonly string[] }
  | { readonly ok: false; readonly cause: string };

export type GhRunner = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<CommandResult>;

export interface GitHubAccountsOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number | undefined;
  /** Replaces the real `gh`; tests point it at a script. */
  readonly run?: GhRunner | undefined;
  /** Cancels a call that is still running, as a service stopping needs. */
  readonly signal?: AbortSignal | undefined;
}

const HOST = 'github.com';

/** A login as GitHub writes it, so a value from the environment cannot become an argument. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** The greeting `gh auth status` writes one line of, per account it holds. */
const STATUS_LINE = /logged in to github\.com (?:account |as )(\S+)/i;

/** A token is one line of non-space characters; anything else is not a token. */
const TOKEN_LINE = /^\S+$/;

/**
 * The tokens this process has read, by login.
 *
 * One instance belongs to one service process: it lives as long as the process and is
 * dropped with it, which is the whole of where a token is kept.
 */
export class GitHubAccounts {
  readonly #env: NodeJS.ProcessEnv;
  readonly #timeoutMs: number;
  readonly #run: GhRunner;
  readonly #signal: AbortSignal | undefined;
  readonly #tokens = new Map<string, string>();

  constructor(options: GitHubAccountsOptions) {
    this.#env = options.env;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#signal = options.signal;
    this.#run =
      options.run ??
      ((args, env) =>
        runCommand('gh', args, { env, timeoutMs: this.#timeoutMs, ...(this.#signal === undefined ? {} : { signal: this.#signal }) }));
  }

  /** The logins `gh` holds for github.com, sorted, without reading any token. */
  async logins(): Promise<LoginsResult> {
    const result = await this.#call(['auth', 'status', '--hostname', HOST]);
    if (result.failure !== null) return { ok: false, cause: `gh could not run: ${result.failure}` };

    const logins = new Set<string>();
    for (const line of `${result.stdout}\n${result.stderr}`.split('\n')) {
      const match = STATUS_LINE.exec(line);
      const login = match?.[1];
      if (login !== undefined && LOGIN.test(login)) logins.add(login);
    }
    if (logins.size === 0) return { ok: true, logins: [] };
    return { ok: true, logins: [...logins].sort() };
  }

  /** The token of one login: from memory when it is held, otherwise read through `gh`. */
  async token(login: string): Promise<TokenResult> {
    if (!LOGIN.test(login)) return { ok: false, cause: `${JSON.stringify(login)} is not a GitHub login` };
    const held = this.#tokens.get(login);
    if (held !== undefined) return { ok: true, token: held };

    const result = await this.#call(['auth', 'token', '--hostname', HOST, '--user', login]);
    if (result.failure !== null) return { ok: false, cause: `gh could not run: ${result.failure}` };

    const printed = result.stdout.trim();
    if (result.code === 0 && TOKEN_LINE.test(printed)) {
      this.#tokens.set(login, printed);
      return { ok: true, token: printed };
    }
    // The reason is gh's own error text, never a word of its stdout: what gh prints there is
    // the token, so only a failure that says why it failed may become a cause.
    const cause =
      firstLine(result.stderr) ||
      (result.code === 0 ? 'gh printed no usable token' : `gh exited ${String(result.code)}`);
    return { ok: false, cause: `no token for "${login}": ${cause}` };
  }

  /** Drops a token GitHub refused, so the next read asks `gh` again. */
  forget(login: string): void {
    this.#tokens.delete(login);
  }

  #call(args: readonly string[]): Promise<CommandResult> {
    return this.#run(args, {
      ...this.#env,
      // `gh` prompts for a login when it may; the service never has a terminal to answer on.
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_HOST: HOST,
    });
  }
}
