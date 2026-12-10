/**
 * Showing one notification on the owner's desktop.
 *
 * This is a courtesy on top of the decision list, so nothing here throws and nothing here is
 * allowed to hold a cycle: one try, bounded by a timeout, and the answer says whether the
 * desktop showed it or why it could not.
 *
 * The program runs with an argument vector, never through a shell, and the text it is given is
 * passed after `--`, so a repository, a task key or a pull request number can never arrive as an
 * option. What the text may contain is decided where it is composed.
 */
import { firstLine, runCommand } from '../process/command.ts';

/** What one notification says: a title, and the line under it. */
export interface NotificationText {
  readonly summary: string;
  readonly body: string;
}

/** What became of one notification. */
export interface NotifyResult {
  /** True when the desktop showed it. */
  readonly ok: boolean;
  /** Why it could not be shown, in one line; empty when it was. */
  readonly cause: string;
  /**
   * True when this host can send nothing at all (the program is missing), so a caller stops
   * instead of repeating the same failure once per item.
   */
  readonly unavailable: boolean;
}

/** The one thing a cycle needs to tell the owner something; a test supplies its own. */
export interface Notifier {
  send(text: NotificationText): Promise<NotifyResult>;
}

/** How long one notification gets before it counts as hung; the cycle waits for no more. */
export const NOTIFY_TIMEOUT_MS = 4_000;

/** The name the desktop shows as the sender. */
const APP_NAME = 'Nova';

export interface NotifySendOptions {
  /** The environment the program is looked up in and runs with. */
  readonly env: NodeJS.ProcessEnv;
  /** Overrides the timeout, for a test that cannot wait four seconds. */
  readonly timeoutMs?: number | undefined;
}

/**
 * The notifier a real service uses: `notify-send` from libnotify, on the session bus.
 *
 * A missing program, a hung one and a refusal all come back as a cause rather than an
 * exception, because the decision list is worth more than the notification about it.
 */
export function notifySendNotifier(options: NotifySendOptions): Notifier {
  const timeoutMs = options.timeoutMs ?? NOTIFY_TIMEOUT_MS;
  return {
    send: async (text) => {
      const result = await runCommand(
        'notify-send',
        // Options first, then `--`, then the text: the two positionals are strings this build
        // composed, and the separator keeps either of them from ever being read as an option.
        ['--app-name', APP_NAME, '--', text.summary, text.body],
        { env: options.env, timeoutMs, maxBytes: 8 * 1024 },
      );

      if (result.failure !== null && result.failure.includes('ENOENT')) {
        return {
          ok: false,
          cause: 'notify-send is not installed; install libnotify for desktop notifications',
          unavailable: true,
        };
      }
      if (result.failure !== null) {
        return {
          ok: false,
          cause: result.failure.startsWith('timed out')
            ? `notify-send did not answer within ${String(timeoutMs)} ms`
            : result.failure,
          unavailable: false,
        };
      }
      if (result.code !== 0) {
        const said = firstLine(result.stderr);
        return {
          ok: false,
          cause: said === '' ? `notify-send exited with code ${String(result.code)}` : said,
          unavailable: false,
        };
      }
      return { ok: true, cause: '', unavailable: false };
    },
  };
}
