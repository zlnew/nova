/**
 * `nova/verify` on a managed pull request's head.
 *
 * A status is the only thing a person sees on the pull request, so it says three things at once:
 * how far GitHub holds the target (L1 or L0), what the run came to, and where in the event chain
 * Nova stood when it said so (`#<seq>:<12 hex>`). The anchor is what makes a later `nova audit`
 * possible, and it is a tail — never a piece of text that can be cut away.
 *
 * A new status is posted only when the state, or the text before the anchor, changed. The anchor
 * alone is not a change: an event that landed after the last status says nothing about the run,
 * and posting again for it would spend the repository's budget on a line nobody reads twice.
 * Every attempt is a `statuses` row, so the same head is not posted twice across a restart.
 *
 * Only a row GitHub accepted counts as posted. A row that records an attempt which never landed —
 * a refused POST, or an intent a crash left behind before the request went out — is taken over by
 * the next attempt at the same status: it is updated in place, so a head that keeps failing holds
 * one row per status rather than a pile of them, and no failure can be mistaken for a posting.
 *
 * An attempt whose answer never came is the one case a row cannot settle alone: GitHub may hold
 * the status while the answer was lost on the way back. What GitHub holds is read before such an
 * attempt is called lost, and a status it already carries counts as posted.
 *
 * A caller that already knows GitHub carries something else on the head asks for the line by
 * force: it is posted as a new attempt, whatever the store says was there, and nothing is read
 * back first. That is the one case where the line Nova wants to send is known to exist on the pull
 * request under an id that is not Nova's, so neither a taken-over attempt nor a read-back may
 * claim it (FR-609.3).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { TrustLevel } from '../github/protection.ts';
import { VERIFY_CONTEXT } from '../github/protection.ts';
import { faultPoint } from '../core/fault.ts';
import { ulid } from '../store/id.ts';
import { serialize, type GitHubApi } from './client.ts';
import { descriptionOf, statusOf, textBeforeAnchor, type StatusWordOptions } from './description.ts';

/** One attempt as the caller reads it. */
export type StatusResult =
  | { readonly kind: 'posted'; readonly state: string; readonly description: string }
  | { readonly kind: 'unchanged'; readonly description: string }
  /** The pull request's state carries no status: nothing is being verified any more. */
  | { readonly kind: 'skipped'; readonly cause: string }
  | { readonly kind: 'failed'; readonly cause: string; readonly status: number };

export interface StatusRequest {
  readonly db: DatabaseSync;
  readonly api: GitHubApi;
  readonly repoId: string;
  readonly sha: string;
  /** The managed pull request's state: `queued`, `verifying`, `verified` and so on. */
  readonly state: string;
  readonly trust: TrustLevel;
  readonly now: Date;
  readonly waived?: number | undefined;
  readonly reason?: string | undefined;
  readonly context?: string | undefined;
  /**
   * The text the line must carry before its anchor, instead of the word the state stands for.
   *
   * A line posted again carries what Nova's own record says about the change, which includes a
   * detail the state alone does not hold: the number of waived gates a verified run passed on
   * (FR-409.2, FR-609.3).
   */
  readonly start?: string | undefined;
  /**
   * Post the line even when the store holds the same one as posted, and read nothing back.
   *
   * A head somebody else claimed needs its own status again whatever the store says, and the line
   * it needs is the one that already exists there under another id (FR-609.3).
   */
  readonly force?: boolean | undefined;
}

/** The newest status of one commit that GitHub accepted, or undefined when none is recorded. */
export function postedStatusOn(
  db: DatabaseSync,
  repoId: string,
  sha: string,
): { readonly state: string; readonly description: string } | undefined {
  const row = db
    .prepare(
      `SELECT state, description FROM statuses
        WHERE repo_id = ? AND sha = ? AND outcome = 'posted'
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(repoId, sha) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : { state: String(row['state']), description: String(row['description']) };
}

/**
 * Whether one commit carries a `nova/verify` success, as the last thing posted on it.
 *
 * A merge is asked for only once the disclosure of the verdict behind it has landed: GitHub reads
 * the checks Nova posts, so a call made before them is one GitHub refuses for a check Nova itself
 * has not posted yet (FR-603.1, FR-606.1). The newest posting is what counts, because a head a
 * re-verification turned pending again is not one a merge may act on.
 */
export function verdictPostedOn(db: DatabaseSync, repoId: string, sha: string): boolean {
  const posted = postedStatusOn(db, repoId, sha);
  return posted !== undefined && posted.state === 'success';
}

/**
 * The row a retry takes over: an attempt for this same status that never landed on GitHub.
 *
 * A failed row and an intent row are both attempts with nothing on the pull request to show for
 * them, so the next attempt at the same state and text writes into the newest of them instead of
 * leaving it behind. An attempt for another status stays as it is: it is the record of a different
 * thing having been tried.
 */
function retakeable(db: DatabaseSync, repoId: string, sha: string, state: string, text: string): string | undefined {
  const rows = db
    .prepare(
      `SELECT id, state, description FROM statuses
        WHERE repo_id = ? AND sha = ? AND outcome != 'posted'
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all(repoId, sha) as Array<Record<string, unknown>>;
  for (const row of rows) {
    if (String(row['state']) !== state) continue;
    if (textBeforeAnchor(String(row['description'])) !== text) continue;
    return String(row['id']);
  }
  return undefined;
}

/** Takes a row over for one more attempt, so the failed attempt and the retry are one row. */
function retake(
  db: DatabaseSync,
  id: string,
  input: { readonly state: string; readonly description: string; readonly seq: number; readonly hash: string; readonly now: Date },
): void {
  db.prepare(
    `UPDATE statuses SET state = ?, description = ?, chain_seq = ?, chain_hash = ?, github_id = NULL,
                        outcome = 'intent', created_at = ? WHERE id = ?`,
  ).run(input.state, input.description, input.seq, input.hash, input.now.toISOString(), id);
}

/**
 * The id GitHub holds for a status with this text (the anchor aside), or null when it holds none.
 *
 * A status whose answer was lost is one GitHub may well have taken, and what it holds is the only
 * thing that can tell. Reading it costs one GET, where sending the same line again would put it on
 * the pull request twice.
 */
async function heldByGitHub(
  api: GitHubApi,
  sha: string,
  wanted: { readonly context: string; readonly state: string; readonly description: string },
): Promise<string | null> {
  const listed = await api.listStatuses(sha);
  if (!listed.ok || listed.notModified) return null;
  const found = listed.body.find(
    (status) =>
      status.context === wanted.context &&
      status.state === wanted.state &&
      textBeforeAnchor(status.description) === textBeforeAnchor(wanted.description),
  );
  return found === undefined ? null : String(found.id);
}

/** The newest event of the chain, which is what the anchor names. */
function chainHead(db: DatabaseSync): { readonly seq: number; readonly hash: string } | null {
  const row = db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1').get() as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return { seq: Number(row['seq']), hash: String(row['hash']) };
}

function insert(
  db: DatabaseSync,
  input: { readonly repoId: string; readonly sha: string; readonly state: string; readonly description: string; readonly seq: number; readonly hash: string; readonly now: Date },
): string {
  const id = ulid(input.now.getTime());
  db.prepare(
    `INSERT INTO statuses (id, repo_id, sha, github_id, state, description, chain_seq, chain_hash, outcome, created_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 'intent', ?)`,
  ).run(id, input.repoId, input.sha, input.state, input.description, input.seq, input.hash, input.now.toISOString());
  return id;
}

/**
 * Posts the current status of one pull request head, unless it is the one already there.
 *
 * A call that cannot land leaves a `failed` row and is reported, never thrown: a status that
 * could not be posted says nothing about the run, which is judged by its gates.
 */
export async function postVerifyStatus(request: StatusRequest): Promise<StatusResult> {
  // Deciding and recording are one step: a poll cycle and a worker can ask about the same head at
  // the same time, and a second decision taken before the first row exists would post twice.
  return serialize(`status:${request.repoId}:${request.sha}`, () => decideAndPost(request));
}

async function decideAndPost(request: StatusRequest): Promise<StatusResult> {
  const options: StatusWordOptions = {
    ...(request.waived === undefined ? {} : { waived: request.waived }),
    ...(request.reason === undefined ? {} : { reason: request.reason }),
  };
  const word = statusOf(request.state, options);
  if (word === null) return { kind: 'skipped', cause: `a pull request that is ${request.state} carries no status` };

  const head = chainHead(request.db);
  if (head === null) return { kind: 'skipped', cause: 'the event chain is empty, so nothing can be anchored' };

  const description = descriptionOf({ trust: request.trust, start: request.start ?? word.start, seq: head.seq, hash: head.hash });
  const context = request.context ?? VERIFY_CONTEXT;

  const text = textBeforeAnchor(description);
  const previous = postedStatusOn(request.db, request.repoId, request.sha);
  if (
    request.force !== true &&
    previous !== undefined &&
    previous.state === word.state &&
    textBeforeAnchor(previous.description) === text
  ) {
    return { kind: 'unchanged', description };
  }

  const held = request.force === true ? undefined : retakeable(request.db, request.repoId, request.sha, word.state, text);
  const record = { state: word.state, description, seq: head.seq, hash: head.hash, now: request.now };
  let id: string;
  if (held === undefined) {
    id = insert(request.db, { repoId: request.repoId, sha: request.sha, ...record });
  } else {
    retake(request.db, held, record);
    id = held;
  }

  // A row taken over was tried before, and the line it tried may have landed with the answer lost
  // and the read-back failing too: what GitHub holds decides it before the line is sent again.
  if (held !== undefined) {
    const already = await heldByGitHub(request.api, request.sha, { context, state: word.state, description });
    if (already !== null) {
      request.db.prepare("UPDATE statuses SET outcome = 'posted', github_id = ? WHERE id = ?").run(already, id);
      return { kind: 'posted', state: word.state, description };
    }
  }
  // The row that says what this head should carry is committed and nothing has been sent: a stop
  // here is row 5 of the recovery table, which re-posts the last status per context.
  faultPoint('K05');
  const posted = await request.api.postStatus(request.sha, { state: word.state, context, description });
  if (!posted.ok) {
    // Nothing answered, so the write may have landed: GitHub holds the status and the answer was
    // lost on the way back. Posting it again would put the same line on the pull request twice,
    // so what GitHub already carries is what decides it.
    //
    // A line posted by force is the exception: it is sent precisely because GitHub carries another
    // line where this one belongs, and a read-back would claim that one as a posting of Nova's.
    if (posted.status === 0 && request.force !== true) {
      const held = await heldByGitHub(request.api, request.sha, { context, state: word.state, description });
      if (held !== null) {
        request.db.prepare("UPDATE statuses SET outcome = 'posted', github_id = ? WHERE id = ?").run(held, id);
        return { kind: 'posted', state: word.state, description };
      }
    }
    request.db.prepare("UPDATE statuses SET outcome = 'failed' WHERE id = ?").run(id);
    return { kind: 'failed', cause: posted.cause, status: posted.status };
  }
  const githubId = posted.notModified ? '' : String(posted.body.id);
  request.db.prepare("UPDATE statuses SET outcome = 'posted', github_id = ? WHERE id = ?").run(githubId, id);
  return { kind: 'posted', state: word.state, description };
}
