/**
 * Telling the owner, once, that something new is waiting for a decision.
 *
 * The list read here is the one `nova decisions` and the UI show, so a notification is never
 * about something the owner cannot find, and never carries more than where to look: the kind of
 * item, and its repository with a task key or a pull request number. What the item is *about*
 * stays in the list.
 *
 * The record of what was told lives in `notices`, so a second cycle is quiet and so is a second
 * process over the same state. An item that leaves the list is forgotten, which is what makes it
 * told again if it comes back. The row names are this feature's own, under one prefix: another
 * feature's rows are read past, never written and never deleted.
 *
 * A desktop that refuses, hangs or is absent is a cause the owner reads in `nova status` and
 * nothing else: the cycle carries on, and the item is tried again later rather than every cycle.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { needsDecisions, type NeededDecision } from '../decisions/needs.ts';
import type { NotificationText, Notifier } from './send.ts';

/** The row that records an item the owner was told about. */
export const SENT_PREFIX = 'notify.sent:';
/** The row that records why an item could not be told, with the cause in the key. */
export const FAILED_PREFIX = 'notify.failed:';
/** What both of this feature's rows start with; no other row is ever touched. */
const OWN = 'notify.';
/** The separator the cause follows an item's identity with; no identity holds it. */
const CAUSE = ': ';
/** How long an item that could not be told waits before it is tried again. */
const RETRY_AFTER_MS = 15 * 60 * 1000;
/** The longest cause one row carries, so `nova status` stays a table. */
const MAX_CAUSE = 120;
/** How many sends may fail in one cycle before the rest of the list waits for the next one. */
const MAX_FAILURES = 3;
/**
 * Kinds the decision list carries that are never told: a draft change is something to read and
 * compare, not news that arrived (FR-103.2, FR-805.1).
 */
const NOT_TOLD: ReadonlySet<string> = new Set(['draft changes']);

/** What one step did about one item. */
export interface Notified {
  readonly kind: string;
  readonly subject: string;
  readonly result: 'sent' | 'failed';
  readonly cause: string;
}

export interface NotifyDeps {
  readonly db: DatabaseSync;
  readonly notifier: Notifier;
  /** The clock the retry gap is measured with; defaults to the system clock. */
  readonly now?: (() => Date) | undefined;
  /** What an approved config is read through, for the merge items the list carries. */
  readonly env?: DecisionEnv | undefined;
  /** The items to consider; defaults to the owner's decision list, read whole. */
  readonly items?: (() => readonly NeededDecision[]) | undefined;
}

/**
 * Tells the owner of every item that is new since the last step, and forgets the ones that
 * left the list.
 *
 * The sends happen one at a time and in the order of the list, so a desktop that queues them
 * shows them in the order the owner would read them.
 */
export async function notifyNewDecisions(deps: NotifyDeps): Promise<Notified[]> {
  const now = deps.now?.() ?? new Date();
  const list = deps.items ?? (() => needsDecisions(deps.db, deps.env ?? {}, { limit: null }));
  const wanted = wantedItems(list());
  const told = readArchive(deps.db, wanted);
  const done: Notified[] = [];
  let failures = 0;

  for (const [identity, item] of wanted) {
    if (told.sent.has(identity)) continue;
    const failed = told.failed.get(identity);
    if (failed !== undefined && now.getTime() - Date.parse(failed.sent_at) < RETRY_AFTER_MS) continue;

    const result = await attempt(deps.notifier, textOf(item));
    if (result.ok) {
      record(deps.db, SENT_PREFIX + identity, now);
      forget(deps.db, failed?.key);
      done.push({ kind: item.kind, subject: item.subject, result: 'sent', cause: '' });
      failures = 0;
      continue;
    }

    const cause = bounded(oneLine(result.cause));
    forget(deps.db, failed?.key);
    record(deps.db, `${FAILED_PREFIX}${identity}${CAUSE}${cause}`, now);
    done.push({ kind: item.kind, subject: item.subject, result: 'failed', cause });
    failures += 1;
    // A desktop that cannot be reached at all, or a run of failures, is not worth one more
    // attempt per item this cycle: the rest of the list is told by the next one.
    if (result.unavailable || failures >= MAX_FAILURES) break;
  }

  return done;
}

/** The items to tell, keyed by identity, in the order the list carries them. */
function wantedItems(items: readonly NeededDecision[]): Map<string, NeededDecision> {
  const wanted = new Map<string, NeededDecision>();
  for (const item of items) {
    if (NOT_TOLD.has(item.kind)) continue;
    wanted.set(`${item.kind}:${item.subject}`, item);
  }
  return wanted;
}

/** This feature's rows, as they are before this step runs. */
interface Archive {
  /** The identities the owner was already told about. */
  readonly sent: Set<string>;
  /** The identities whose last attempt failed, with the row that says why. */
  readonly failed: Map<string, { readonly key: string; readonly sent_at: string }>;
}

/**
 * Reads this feature's rows and drops the ones whose item left the list.
 *
 * A resolved item is forgotten here, so its record cannot be the reason a later, identical item
 * is never told. Rows under the shared prefix that this build did not write are left alone.
 */
function readArchive(db: DatabaseSync, wanted: Map<string, NeededDecision>): Archive {
  const archive: Archive = { sent: new Set(), failed: new Map() };
  const rows = db
    .prepare('SELECT key, sent_at FROM notices WHERE substr(key, 1, 7) = ? ORDER BY created_at, key')
    .all(OWN) as Array<Record<string, unknown>>;

  for (const row of rows) {
    const key = String(row['key']);
    const sentAt = String(row['sent_at']);
    const identity = identityOf(key);
    if (identity === null) continue;
    if (!wanted.has(identity)) {
      forget(db, key);
      continue;
    }
    if (key.startsWith(SENT_PREFIX)) archive.sent.add(identity);
    else archive.failed.set(identity, { key, sent_at: sentAt });
  }
  return archive;
}

/** The item a row of this feature names, or null when the row is not one this build writes. */
function identityOf(key: string): string | null {
  if (key.startsWith(SENT_PREFIX)) return key.slice(SENT_PREFIX.length);
  if (!key.startsWith(FAILED_PREFIX)) return null;
  const rest = key.slice(FAILED_PREFIX.length);
  const cut = rest.indexOf(CAUSE);
  return cut === -1 ? rest : rest.slice(0, cut);
}

/** One send, with an exception from a notifier counted as a refusal rather than a crash. */
async function attempt(notifier: Notifier, text: NotificationText): Promise<{ ok: boolean; cause: string; unavailable: boolean }> {
  try {
    return await notifier.send(text);
  } catch (error) {
    return { ok: false, cause: error instanceof Error ? error.message : String(error), unavailable: false };
  }
}

/**
 * What one item's notification says.
 *
 * The kind and where the item is, and nothing else: the cause, the paths and the commands the
 * list carries belong to the screen the owner opens from it.
 */
function textOf(item: NeededDecision): NotificationText {
  const number = prNumberOf(item);
  const where = item.task ?? (number === null ? '' : `PR #${String(number)}`);
  const body = [item.repo, where].filter((part) => part !== '').join(' — ');
  return { summary: plain(`Nova: ${item.kind}`), body: plain(body) };
}

/** The pull request number an item is about, when it is about one. */
function prNumberOf(item: NeededDecision): number | null {
  const fromUrl = /\/pull\/(\d+)$/.exec(item.pr ?? '');
  if (fromUrl !== null) return Number(fromUrl[1]);
  const fromSubject = /#(\d+)$/.exec(item.subject);
  return fromSubject === null ? null : Number(fromSubject[1]);
}

/**
 * Text a notification server may render: one line, no control characters, no markup.
 *
 * Nothing from the store, from GitHub or from an agent reaches the server as markup it would
 * interpret, and a name that would be read as one arrives with the brackets dropped.
 */
function plain(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A cause as one line of bounded length: it becomes part of a row key `nova status` prints. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function bounded(text: string): string {
  const cause = text === '' ? 'no cause was given' : text;
  return cause.length > MAX_CAUSE ? `${cause.slice(0, MAX_CAUSE - 3)}...` : cause;
}

/** Writes a row of this feature, or moves the time one was last tried. */
function record(db: DatabaseSync, key: string, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at`,
  ).run(key, at, at);
}

/** Drops one row this feature wrote; a row it did not write is never named here. */
function forget(db: DatabaseSync, key: string | undefined): void {
  if (key === undefined) return;
  db.prepare('DELETE FROM notices WHERE key = ?').run(key);
}
