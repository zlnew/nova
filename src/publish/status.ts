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
 */
import type { DatabaseSync } from 'node:sqlite';
import type { TrustLevel } from '../github/protection.ts';
import { VERIFY_CONTEXT } from '../github/protection.ts';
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
}

/**
 * The newest status this repository posted on one commit, or undefined when it posted none.
 *
 * The table holds Nova's own `nova/verify` posts and nothing else, so one commit's row is the
 * whole story of what a person saw there.
 */
function lastPosted(
  db: DatabaseSync,
  repoId: string,
  sha: string,
): { readonly state: string; readonly description: string } | undefined {
  const row = db
    .prepare(
      `SELECT state, description FROM statuses
        WHERE repo_id = ? AND sha = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(repoId, sha) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : { state: String(row['state']), description: String(row['description']) };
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

  const description = descriptionOf({ trust: request.trust, start: word.start, seq: head.seq, hash: head.hash });
  const context = request.context ?? VERIFY_CONTEXT;

  const previous = lastPosted(request.db, request.repoId, request.sha);
  if (previous !== undefined) {
    const sameState = previous.state === word.state;
    const sameText = textBeforeAnchor(previous.description) === textBeforeAnchor(description);
    if (sameState && sameText) return { kind: 'unchanged', description };
  }

  const id = insert(request.db, {
    repoId: request.repoId,
    sha: request.sha,
    state: word.state,
    description,
    seq: head.seq,
    hash: head.hash,
    now: request.now,
  });

  const posted = await request.api.postStatus(request.sha, { state: word.state, context, description });
  if (!posted.ok) {
    request.db.prepare("UPDATE statuses SET outcome = 'failed' WHERE id = ?").run(id);
    return { kind: 'failed', cause: posted.cause, status: posted.status };
  }
  const githubId = posted.notModified ? '' : String(posted.body.id);
  request.db.prepare("UPDATE statuses SET outcome = 'posted', github_id = ? WHERE id = ?").run(githubId, id);
  return { kind: 'posted', state: word.state, description };
}
