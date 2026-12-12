/**
 * The five views: workspaces, projects, tasks, reports, and what waits for the owner.
 *
 * Each one is a string built from the records the service keeps, read through the same reads the
 * command line uses, so a page and a command never disagree about what is stored. Nothing here
 * writes, and nothing here is a decision: the one form that changes something is the decision
 * form, which lives on its own route with its own token, passphrase and origin checks.
 *
 * Two rules hold for every page. Everything from a record — a branch, a commit subject, a
 * report, a cause — is escaped and can only ever be text. And a page is bounded: a store can
 * hold more rows than a person reads and more text than a page may weigh, so each page keeps
 * what fits in its budget and says how much it left out, rather than growing without a limit.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { CONFIG_FILE } from '../config/model.ts';
import { MAX_TEXT_FILE_BYTES, readRepoFile } from '../core/files.ts';
import { internalError, notFoundError, usageError } from '../core/errors.ts';
import { startableKindOf, type DecisionField, type StartableKind } from '../decisions/forms.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { needsDecisions, type NeededDecision } from '../decisions/needs.ts';
import { FAILED_PREFIX } from '../notify/notify.ts';
import { listOutsideWork } from '../poller/outside.ts';
import { listWorkspaces, showProject } from '../registry/store.ts';
import { listTargets } from '../registry/targets.ts';
import { coverageFor } from '../reports/coverage.ts';
import { buildStatus, type StatusNotice } from '../service/status.ts';
import type { ServiceInfo } from '../service/context.ts';
import { specDraftChanges, versionsOf } from '../specs/approved.ts';
import type { Config } from '../config/model.ts';
import type { CoverageView } from '../reports/coverage.ts';
import { listTasks, pullRequestUrl, showTask } from '../tasks/read.ts';
import { loadTask } from '../tasks/store.ts';
import { isTaskState, STATES_WITHOUT_CANCEL, TASK_STATES } from '../tasks/states.ts';
import { listWaivers } from '../waivers/live.ts';
import { escapedWithin, escapeHtml, page, text } from './pages.ts';

/** What every view reads: the store, the bytes an approved version is read from, and the time. */
export interface ViewInput {
  readonly db: DatabaseSync;
  readonly env: DecisionEnv;
  readonly info: ServiceInfo;
  readonly now: Date;
}

/**
 * The bytes one page may spend on its records.
 *
 * A page is measured against 100 KB. The head, the one stylesheet and the navigation weigh
 * about 1.6 KB, a piece is only added when it fits whole, and the note at the end of a page
 * something was left out of is under 200 bytes: a page therefore stays under 94 KB whatever
 * the store holds.
 */
const PAGE_BUDGET = 88 * 1024;

/** How much of one report is shown; a report is the one thing that can be pages long. */
const REPORT_BUDGET = 40 * 1024;

/** One addable piece of a page, and the room it has left. */
interface Sink {
  /** Keeps one element, or answers false when the page has no room for it. */
  add(html: string): boolean;
  /** Records rows that did not fit, which the page then says out loud. */
  miss(count: number): void;
  /** The body, with the note that ends a page something was left out of. */
  finish(): string;
}

/** A page body that keeps whole elements while they fit, and never grows past its budget. */
function sink(budget: number): Sink {
  const parts: string[] = [];
  let left = budget;
  let full = false;
  let missing = 0;
  return {
    add: (html) => {
      const size = Buffer.byteLength(html, 'utf8') + 1;
      if (full || size > left) {
        full = true;
        return false;
      }
      left -= size;
      parts.push(html);
      return true;
    },
    miss: (count) => {
      missing += count;
    },
    finish: () => {
      if (missing > 0) {
        parts.push(
          `<p class="meta">${String(missing)} more not shown: this page holds what fits in 100 KB, and the rest is in the records the command line reads.</p>`,
        );
      }
      return parts.join('\n');
    },
  };
}

/** A row of a page: a label and what the record says, both already escaped. */
function row(label: string, value: string): string {
  return `<p class="row"><span class="label">${escapeHtml(label)}</span>${value}</p>`;
}

/** One hidden input: the page already knows its name and value. */
function hidden(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

/** One visible input, wrapped in its label so two forms on a page need no unique ids. */
function fieldInput(field: DecisionField): string {
  const name = escapeHtml(field.name);
  const required = field.required ? ' required' : '';
  const label = escapeHtml(field.label);
  if (field.type === 'choice') {
    const options = (field.choices ?? [])
      .map((choice) => `<option value="${escapeHtml(choice)}">${escapeHtml(choice)}</option>`)
      .join('');
    return `<label><span>${label}</span><select name="${name}"${required}>${options}</select></label>`;
  }
  const attributes =
    field.type === 'number'
      ? ` type="number"${field.min === undefined ? '' : ` min="${field.min}"`}${field.max === undefined ? '' : ` max="${field.max}"`}`
      : ' type="text"';
  // No script may change a control, so a field needed with another one says so in its label.
  const withLabel = field.requiredWith === undefined ? '' : ` (needed with ${escapeHtml(field.requiredWith)})`;
  return `<label><span>${label}${withLabel}</span><input name="${name}"${attributes}${required}></label>`;
}

/**
 * The form that starts one decision, built from the data-only table.
 *
 * A kind that derives its subject from its posted input carries no hidden subject: the route names
 * the record from what the owner typed, so a hidden copy could only ever be a stale one.
 */
function startForm(
  entry: StartableKind,
  subject: string | undefined,
  fixed: Readonly<Record<string, string>>,
  button?: string,
): string {
  return [
    '<form method="post" action="/decide/start">',
    hidden('kind', entry.kind),
    ...(subject === undefined ? [] : [hidden('subject', subject)]),
    ...entry.fixed.map((key) => hidden(key, fixed[key] ?? '')),
    ...entry.fields.map(fieldInput),
    `<button type="submit">${escapeHtml(button ?? entry.label)}</button>`,
    '</form>',
  ].join('\n');
}

/** The form of a named kind; a name outside the table is a programming error. */
function startFormOf(
  kind: string,
  subject: string | undefined,
  fixed: Readonly<Record<string, string>> = {},
  button?: string,
): string {
  const entry = startableKindOf(kind);
  if (entry === undefined) {
    throw internalError(`No start form is defined for "${kind}".`, 'Add the kind to decisions/forms.ts before rendering a page for it.');
  }
  return startForm(entry, subject, fixed, button);
}

/** Adds rendered rows one at a time, and records how many the page had no room for. */
function rows(target: Sink, rendered: readonly string[], empty: string): void {
  if (rendered.length === 0) {
    target.add(`<p class="meta">${escapeHtml(empty)}</p>`);
    return;
  }
  for (let index = 0; index < rendered.length; index += 1) {
    if (!target.add(rendered[index] as string)) {
      target.miss(rendered.length - index);
      return;
    }
  }
}

/**
 * A link the page may carry: a path of this listener, or an https URL of plain characters.
 *
 * Anything else — another scheme, or a name that is not a URL — is shown as the text it is
 * rather than as a link, so a page never offers to go somewhere it cannot name.
 */
const LINKABLE = /^(?:\/[A-Za-z0-9._~%/?&=+-]*|https:\/\/[A-Za-z0-9._~%/?&=+-]*)$/;

/** `<a href>` for a path of this listener or an https link, and plain text for anything else. */
function link(href: string, escapedText: string): string {
  if (!LINKABLE.test(href)) return escapedText;
  return `<a href="${escapeHtml(href)}">${escapedText}</a>`;
}

/** The value of a record as text, or a dash when it holds nothing. */
function value(input: string | null | undefined): string {
  return input === null || input === undefined || input === '' ? '—' : text(input);
}

/** How a task state reads at a glance: a word, never a colour alone. */
function stateChip(state: string): string {
  const kind =
    state === 'COMPLETED' || state === 'VERIFIED'
      ? 'ok'
      : state === 'NEEDS_APPROVAL' || state === 'BLOCKED' || state === 'CHANGES_REQUESTED'
        ? 'bad'
        : state === 'VERIFYING' || state === 'SUBMITTED' || state === 'IN_PROGRESS' || state === 'REVIEW'
          ? 'info'
          : 'neutral';
  return `<span class="chip ${kind}">${text(state)}</span>`;
}

/** The link to one record, or a dash when the record itself is missing. */
function optionalLink(href: string | null, name: string): string {
  return href === null ? value(null) : link(href, text(name));
}

/** One open challenge, as the decision list links to it. */
interface OpenChallenge {
  readonly id: string;
  readonly kind: string;
  readonly subject: string;
  readonly expires_at: string;
}

/** Every challenge the owner can still decide, newest first. */
function openChallenges(db: DatabaseSync, now: Date): OpenChallenge[] {
  const found = db
    .prepare(
      'SELECT id, kind, subject, expires_at FROM challenges WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC',
    )
    .all(now.toISOString()) as Array<Record<string, unknown>>;
  return found.map((entry) => ({
    id: String(entry['id']),
    kind: String(entry['kind']),
    subject: String(entry['subject']),
    expires_at: String(entry['expires_at']),
  }));
}

/** The pull request URL of every task that has one, by task key. */
function pullUrls(db: DatabaseSync): ReadonlyMap<string, string> {
  const found = db
    .prepare(
      `SELECT t.key AS key, p.number AS number, r.gh_owner AS gh_owner, r.gh_name AS gh_name
         FROM managed_prs p JOIN tasks t ON t.id = p.task_id JOIN repos r ON r.id = p.repo_id
        WHERE p.number IS NOT NULL AND p.task_id IS NOT NULL`,
    )
    .all() as Array<Record<string, unknown>>;
  const urls = new Map<string, string>();
  for (const entry of found) {
    urls.set(String(entry['key']), pullRequestUrl(String(entry['gh_owner']), String(entry['gh_name']), Number(entry['number'])));
  }
  return urls;
}

/** One item of the decision list, as the owner reads it. */
function decisionRow(item: NeededDecision): string {
  // A decision about a task is named by the task, so its heading is the way into the task page.
  const heading = item.task !== undefined && item.task === item.subject ? link(`/tasks/${encodeURIComponent(item.task)}`, text(item.subject)) : text(item.subject);
  const lines = [`<span class="head">${heading}</span>`, `<span class="sub">${text(item.cause)}</span>`];
  const where: string[] = [];
  if (item.repo !== '') where.push(`<code>${text(item.repo)}</code>`);
  if (item.task !== undefined) {
    if (item.task !== item.subject) where.push(link(`/tasks/${encodeURIComponent(item.task)}`, text(item.task)));
    if (item.state !== undefined) where.push(stateChip(item.state));
  }
  if (item.pr !== undefined) where.push(link(item.pr, 'pull request'));
  if (where.length > 0) lines.push(`<span class="sub">${where.join(' ')}</span>`);
  return `<p class="row item"><span class="label">${escapeHtml(item.kind)}</span>${lines.join('')}</p>`;
}

/**
 * What waits for the owner: every item, the form of each challenge still open, and what the
 * service could not finish — a repo whose access failed, a push GitHub refused, a failure it
 * recorded once.
 */
export function decisionsPage(input: ViewInput): string {
  const target = sink(PAGE_BUDGET);
  const items = needsDecisions(input.db, input.env);
  const open = openChallenges(input.db, input.now);

  target.add('<h1>Needs your decision</h1>');
  target.add(
    `<p class="meta">${String(items.length)} item${items.length === 1 ? '' : 's'} wait for you. Each one is decided in your terminal, or on the form of a challenge you prepared.</p>`,
  );
  rows(target, items.map(decisionRow), 'Nothing is waiting for you.');

  target.add('<h2>Open forms</h2>');
  rows(
    target,
    open.map((challenge) =>
      row(
        challenge.kind,
        `${link(`/decide/${encodeURIComponent(challenge.id)}`, text(challenge.subject))} — expires ${text(challenge.expires_at)}`,
      ),
    ),
    'No decision form is open. Prepare one in your terminal and it appears here until it expires.',
  );

  const status = buildStatus(input.db, input.info, input.now);
  const paused = status.repos.filter((repo) => repo.access !== 'ok');
  target.add('<h2>Repositories whose GitHub actions are paused</h2>');
  rows(
    target,
    paused.map((repo) =>
      row(
        `${repo.owner}/${repo.name}`,
        `${text(repo.access)}${repo.access_cause === null ? '' : ` — ${text(repo.access_cause)}`} (account ${text(repo.account)}, clone ${text(repo.path)})`,
      ),
    ),
    'Every repo can reach GitHub.',
  );

  const refused = input.db
    .prepare(
      `SELECT p.branch AS branch, p.sha AS sha, p.created_at AS created_at, r.gh_owner AS gh_owner, r.gh_name AS gh_name
         FROM pushes p JOIN repos r ON r.id = p.repo_id
        WHERE p.state = 'failed' ORDER BY p.created_at DESC, p.rowid DESC LIMIT 100`,
    )
    .all() as Array<Record<string, unknown>>;
  target.add('<h2>Pushes GitHub refused</h2>');
  rows(
    target,
    refused.map((entry) =>
      row(`${String(entry['gh_owner'])}/${String(entry['gh_name'])}`, `${text(String(entry['branch']))} at ${text(String(entry['sha']))}, ${text(String(entry['created_at']))}`),
    ),
    'No push was refused.',
  );

  target.add('<h2>What the service recorded</h2>');
  rows(
    target,
    status.notices.map((notice) => row(notice.key, noticeLabel(notice))),
    'Nothing was recorded.',
  );

  return page('Needs your decision', target.finish(), 'decisions');
}

/**
 * What one recorded notice is, in the owner's words.
 *
 * A notice is one of two things by now: something that could not be done for the owner and is
 * still owed, whose cause travels in its own key, or a line this build filed once. The first is
 * never labelled as told: nothing was.
 */
function noticeLabel(notice: StatusNotice): string {
  return notice.key.startsWith(FAILED_PREFIX) ? 'could not be told' : `told you once at ${text(notice.sent_at)}`;
}

/** Every workspace, with its projects and where its folder is. */
export function workspacesPage(input: ViewInput): string {
  const target = sink(PAGE_BUDGET);
  const workspaces = listWorkspaces(input.db);
  target.add('<h1>Workspaces</h1>');
  target.add(`<p class="meta">${String(workspaces.length)} registered.</p>`);

  const rendered: string[] = [];
  for (const workspace of workspaces) {
    const projects = input.db
      .prepare('SELECT slug, title FROM projects WHERE workspace_id = ? ORDER BY slug')
      .all(workspace.id) as Array<Record<string, unknown>>;
    rendered.push(
      `<p class="row"><span class="label">${text(workspace.name)}</span>${text(workspace.path)} — ${String(workspace.projects)} project${workspace.projects === 1 ? '' : 's'}</p>`,
    );
    for (const project of projects) {
      const title = project['title'] === null || project['title'] === undefined ? '' : ` ${text(String(project['title']))}`;
      rendered.push(
        `<p class="row">${link(`/projects/${encodeURIComponent(String(project['slug']))}`, text(String(project['slug'])))}${title}</p>`,
      );
    }
  }
  rows(target, rendered, 'No workspace is registered yet.');
  return page('Workspaces', target.finish(), 'workspaces');
}

/** Every config version a repo has had, newest first. */
function configVersions(db: DatabaseSync, repoId: string): Array<Record<string, unknown>> {
  return db
    .prepare(
      'SELECT digest, status, source, account, git_identity, created_at FROM config_versions WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC',
    )
    .all(repoId) as Array<Record<string, unknown>>;
}

/** The entries one repo's merge queue holds, with the pull request each one is for. */
function queueRows(db: DatabaseSync, repoId: string): Array<Record<string, unknown>> {
  return db
    .prepare(
      `SELECT q.target AS target, q.state AS state, q.attempt AS attempt, q.reason AS reason, q.created_at AS created_at,
              p.number AS number
         FROM merge_queue q LEFT JOIN managed_prs p ON p.id = q.pr_id
        WHERE q.repo_id = ? ORDER BY q.target, q.created_at, q.rowid`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
}

/** One project: its repos, and per repo everything the owner checks on it. */
export function projectPage(input: ViewInput, slug: string): string {
  const shown = showProject(input.db, slug);
  const target = sink(PAGE_BUDGET);
  target.add(`<h1>${text(shown.project.slug)}</h1>`);
  target.add(
    `<p class="meta">${text(shown.workspace.name)} — ${String(shown.repos.length)} repo${shown.repos.length === 1 ? '' : 's'}, prefix ${text(shown.project.prefix)}</p>`,
  );
  if (shown.project.title !== null) target.add(`<p class="row">${text(shown.project.title)}</p>`);

  for (const repo of shown.repos) {
    const name = `${repo.gh_owner}/${repo.gh_name}`;
    target.add(`<h2>${text(name)}</h2>`);
    target.add(row('clone', text(repo.local_path)));
    target.add(row('status', `${text(repo.status)}, GitHub access ${text(repo.access)}${repo.access_cause === null ? '' : ` — ${text(repo.access_cause)}`}`));
    target.add(row('api account', text(repo.account)));
    target.add(row('git identity', text(repo.git_identity)));
    target.add(row('remote', text(repo.remote_url)));

    target.add('<h3>Merge targets</h3>');
    rows(
      target,
      listTargets(input.db, repo.id).map((entry) =>
        `<div class="row"><span class="label">${text(entry.branch)}</span>` +
          `<span class="sub">${text(entry.trust)}${entry.paused ? ', paused' : ''} — ${text(entry.reason)}, ${String(entry.queue)} queued, read ${text(entry.checked_at)}</span>` +
          `${startFormOf(entry.paused ? 'target.resume' : 'target.pause', entry.branch, { repo: repo.id })}</div>`,
      ),
      'No merge target was read for this repo yet.',
    );

    target.add('<h3>Rules</h3>');
    rows(target, ruleRows(input, repo.id), 'No config is approved for this repo, so no rule binds it.');
    try {
      if (configChanged(input.db, input.env, repo)) {
        target.add(
          `<div class="row"><span class="label">${text(CONFIG_FILE)}</span>` +
            `<span class="sub">The working copy differs from the approved version.</span>` +
            `${startFormOf('config.approve', repo.id)}</div>`,
        );
      }
    } catch (error) {
      // A damaged approved blob is explained where the rules are, not a 500 for the whole page.
      target.add(row('unreadable', text(error instanceof Error ? error.message : String(error))));
    }

    target.add('<h3>Config versions</h3>');
    rows(
      target,
      configVersions(input.db, repo.id).map((entry) =>
        row(
          String(entry['status']),
          `${text(String(entry['digest']))} from the ${text(String(entry['source']))}, ${text(String(entry['account']))} as ${text(String(entry['git_identity']))}, ${text(String(entry['created_at']))}`,
        ),
      ),
      'No config version is filed for this repo.',
    );

    target.add('<h3>Spec versions</h3>');
    rows(
      target,
      versionsOf(input.db, repo.id).map((entry) =>
        row(String(entry.status), `${text(entry.path)} — ${text(entry.digest)}, ${text(entry.created_at)}`),
      ),
      'No spec version is filed for this repo.',
    );

    target.add('<h3>Draft changes</h3>');
    let drafts: readonly { readonly path: string; readonly approved_digest: string | null; readonly working_digest: string | null }[];
    try {
      drafts = specDraftChanges(input.db, input.env, repo.id);
    } catch {
      // A repo with no approved config has nothing to compare; its rules say why above.
      drafts = [];
    }
    rows(
      target,
      drafts.map(
        (draft) =>
          `<div class="row"><span class="label">${text(draft.path)}</span>` +
          `<span class="sub">approved ${text(draft.approved_digest?.slice(0, 8) ?? 'none')}, working ${text(draft.working_digest?.slice(0, 8) ?? 'unreadable')}</span>` +
          `${startFormOf('spec.approve', repo.id, { path: draft.path }, 'Approve this spec version')}</div>`,
      ),
      'Every spec file matches the version approved for this repo.',
    );

    target.add('<h3>Merge queue</h3>');
    rows(
      target,
      queueRows(input.db, repo.id).map((entry) =>
        row(
          String(entry['target']),
          `${entry['number'] === null ? 'no number yet' : link(pullNumberUrl(name, Number(entry['number'])), `#${String(entry['number'])}`)} — ${text(String(entry['state']))}/${text(String(entry['attempt']))}${entry['reason'] === null ? '' : `, ${text(String(entry['reason']))}`}, ${text(String(entry['created_at']))}`,
        ),
      ),
      'Nothing is queued to merge into this repo.',
    );

    target.add('<h3>Outside work</h3>');
    const outside = listOutsideWork(input.db, { repoId: repo.id });
    rows(
      target,
      outside.map((entry) =>
        `<div class="row"><span class="label">${text(entry.branch)}</span>` +
          `<span class="sub">${text(entry.kind)}${entry.ack_decision_id === null ? '' : ', acknowledged'}, ${String(entry.commits.length)} commit(s), ${String(entry.files.length)} file(s), requirements ${text(entry.touched.join(', ') || 'none')}, ${text(entry.created_at)}</span>` +
          `${entry.ack_decision_id === null ? startFormOf('outside.ack', entry.id) : ''}</div>`,
      ),
      'Nobody moved a branch of this repo outside Nova.',
    );
    for (const entry of outside) {
      if (entry.commits.length === 0) continue;
      rows(
        target,
        entry.commits.map((commit) =>
          row(`${entry.branch} ${commit.sha.slice(0, 12)}`, `${text(commit.subject)} — ${text(commit.author)} <${text(commit.email)}>`),
        ),
        'This change recorded no commit.',
      );
    }

    target.add('<h3>Coverage</h3>');
    rows(target, coverageRows(input, [repo.id], shown.project.slug), 'No requirement was judged on this repo yet.');

    target.add('<h3>Open or adopt a pull request</h3>');
    target.add(
      `<div class="row">A non-task pull request whose rule names Nova is managed after your decision.` +
        `${startFormOf('pr.open', undefined, { repo: repo.id })}</div>`,
    );
  }

  return page(shown.project.slug, target.finish(), 'workspaces');
}

/** The URL of one pull request in a repo named `owner/name`. */
function pullNumberUrl(repo: string, number: number): string {
  const [owner, name] = repo.split('/');
  return pullRequestUrl(owner ?? '', name ?? '', number);
}

/** True when the clone's nova.yaml no longer hashes to the version that binds. */
function configChanged(db: DatabaseSync, env: DecisionEnv, repo: { readonly id: string; readonly local_path: string }): boolean {
  const approved = approvedConfig(db, env, repo.id);
  if (approved === undefined) return false;
  try {
    return readRepoFile(repo.local_path, CONFIG_FILE, { maxBytes: MAX_TEXT_FILE_BYTES }).digest !== approved.version.digest;
  } catch {
    // A clone whose config cannot be read offers no working copy to approve.
    return false;
  }
}

/** The approved rules of one repo, or the reason they could not be read. */
function ruleRows(input: ViewInput, repoId: string): string[] {
  let approved: { readonly config: Config } | undefined;
  try {
    approved = approvedConfig(input.db, input.env, repoId);
  } catch (error) {
    return [row('unreadable', text(error instanceof Error ? error.message : String(error)))];
  }
  if (approved === undefined) return [];
  return approved.config.rules.map((rule, index) =>
    row(
      `rule ${String(index + 1)}`,
      `${text(rule.source.join(', '))} into ${text(rule.target.join(', '))} — ${text(rule.merger)} merges with ${text(rule.method ?? 'the profile default')}, profile ${text(rule.profile)}`,
    ),
  );
}

/** Coverage as a count per state, per domain, on each branch a requirement was judged on. */
function coverageRows(input: ViewInput, repoIds: readonly string[], project: string): string[] {
  const rendered: string[] = [];
  let coverage: CoverageView;
  try {
    coverage = coverageFor(input.db, input.env, { repoIds, project });
  } catch (error) {
    return [row('unreadable', text(error instanceof Error ? error.message : String(error)))];
  }
  for (const repo of coverage.repos) {
    for (const section of repo.targets) {
      const trust = section.trust === null ? 'no trust line' : `${section.trust.level} (${section.trust.reason})`;
      const counts = new Map<string, number>();
      let criteria = 0;
      for (const domain of section.domains) {
        for (const requirement of domain.requirements) {
          for (const criterion of requirement.acs) {
            criteria += 1;
            counts.set(criterion.state, (counts.get(criterion.state) ?? 0) + 1);
          }
        }
      }
      const states = [...counts.entries()].map(([state, count]) => `${state} ${String(count)}`).join(', ');
      rendered.push(
        `<p class="row"><span class="label">${text(section.target ?? 'no branch yet')}</span>${text(repo.repo)} — ${text(String(trust))}, ` +
          `${String(criteria)} criterion${criteria === 1 ? '' : 's'}${states === '' ? '' : `: ${text(states)}`}</p>`,
      );
    }
  }
  return rendered;
}

/** The tasks of one project, by state, with the pull request of each. */
export function tasksPage(input: ViewInput, filter: { readonly state?: string | undefined; readonly project?: string | undefined }): string {
  if (filter.state !== undefined && !isTaskState(filter.state)) {
    throw usageError(
      `${filter.state} is not a task state.`,
      `A task is in one of: ${TASK_STATES.join(', ')}. Open /tasks without a state to see them all.`,
    );
  }
  const target = sink(PAGE_BUDGET);
  const tasks = listTasks(input.db, filter);
  const urls = pullUrls(input.db);

  target.add('<h1>Tasks</h1>');
  target.add(
    `<details${filter.state !== undefined || filter.project !== undefined ? ' open' : ''}><summary>Filter</summary>` +
      `<form method="get" action="/tasks"><label for="state">State</label>` +
      `<select id="state" name="state"><option value="">any state</option>` +
      TASK_STATES.map(
        (state) => `<option value="${state}"${filter.state === state ? ' selected' : ''}>${state}</option>`,
      ).join('') +
      `</select><label for="project">Project</label>` +
      `<input id="project" name="project" type="text" value="${filter.project === undefined ? '' : escapeHtml(filter.project)}">` +
      `<button type="submit">Show these tasks</button></form></details>`,
  );

  if (tasks.length === 0) {
    target.add('<p class="meta">No task answers this filter.</p>');
  }
  for (const state of TASK_STATES) {
    const matching = tasks.filter((task) => task.state === state);
    if (matching.length === 0) continue;
    target.add(`<h2>${state} (${String(matching.length)})</h2>`);
    rows(
      target,
      matching.map((task) => {
        const pull = urls.get(task.key);
        return (
          `<p class="row item"><span class="head">${link(`/tasks/${encodeURIComponent(task.key)}`, text(task.key))}</span>` +
          `${text(task.objective)}` +
          `<span class="sub">${text(task.repo)} · ${text(task.source)} → ${text(task.target)}` +
          `${pull === undefined ? '' : ` · ${link(pull, 'pull request')}`}</span></p>`
        );
      }),
      'No task answers this filter.',
    );
  }

  return page('Tasks', target.finish(), 'tasks');
}

/** One task: what it is, where it stands, how it got there, and what its last run found. */
export function taskPage(input: ViewInput, key: string): string {
  const task = showTask(input.db, key);
  const target = sink(PAGE_BUDGET);
  target.add(`<h1>${text(task.key)}</h1>`);
  target.add(`<p class="subject">${text(task.objective)}</p>`);

  target.add(row('state', `${stateChip(task.state)}${task.failures === 0 ? '' : ` ${String(task.failures)} failed verification(s)`}`));
  target.add(row('repo', text(task.repo)));
  target.add(row('branches', `${text(task.source)} → ${text(task.target)}${task.source_base === null ? '' : `, from ${text(task.source_base)}`}`));
  target.add(row('project', text(task.project)));
  target.add(row('requirements', value(task.requirements.join(', '))));
  target.add(row('allowed paths', value(task.allowed_paths.join(', '))));
  target.add(row('depends on', value(task.relies_on.join(', '))));
  target.add(row('approved', task.approved ? 'yes' : 'no'));
  target.add(row('landing', value(task.landing)));
  target.add(row('lease', task.lease === null ? 'no agent holds it' : `${text(task.lease.holder)} until ${text(task.lease.expires_at)}`));
  target.add(row('pull request', optionalLink(task.pr, 'open the pull request')));
  target.add(row('created', text(task.created_at)));

  target.add('<h2>Decisions you can start</h2>');
  const starts: string[] = [];
  if (task.state === 'PROPOSED') starts.push(startFormOf('task.approve', task.key));
  if (task.state === 'BLOCKED') starts.push(startFormOf('task.unblock', task.key));
  if (STATES_WITHOUT_CANCEL.includes(task.state)) starts.push(startFormOf('task.cancel', task.key));
  // A review waits in REVIEW: that is the only state `task.review` prepares in. VERIFIED is
  // the state a review leaves, so a form there could only ever be refused.
  if (task.state === 'REVIEW') starts.push(startFormOf('task.review', task.key));
  if (task.state === 'NEEDS_APPROVAL') starts.push(startFormOf('waiver.grant', undefined, { task: task.key }));
  rows(target, starts, 'This task has no decision waiting for you on this page.');

  target.add('<h2>Live waivers</h2>');
  const live = listWaivers(input.db, { live: true, now: input.now }).filter((waiver) => waiver.task === task.key);
  rows(
    target,
    live.map(
      (waiver) =>
        `<div class="row"><span class="label">${text(waiver.gate)}</span>` +
        `<span class="sub">until ${text(waiver.expires_at)} — ${text(waiver.rationale)}; risk ${text(waiver.risk)}</span>` +
        `${startFormOf('waiver.revoke', waiver.id)}</div>`,
    ),
    'No live waiver names this task.',
  );

  const id = loadTask(input.db, task.key).id;
  target.add('<h2>Timeline</h2>');
  rows(
    target,
    task.timeline.map((entry) =>
      row(
        entry.at,
        `${text(entry.from ?? 'start')} → ${text(entry.to)} by ${text(entry.by)} (${text(entry.actor)}, ${text(entry.route)})${entry.reason === null ? '' : ` — ${text(entry.reason)}`}`,
      ),
    ),
    'No transition was recorded for this task.',
  );

  target.add('<h2>Evidence</h2>');
  rows(target, evidenceRows(input, id, task.last_failure?.run_id ?? null), 'No run judged this task yet.');

  target.add('<h2>Report</h2>');
  rows(target, reportRows(input, id), 'No report is filed for this task yet.');

  return page(task.key, target.finish(), 'tasks');
}

/** The evidence of the run that last judged a task, one row per gate. */
function evidenceRows(input: ViewInput, taskId: string, failedRunId: string | null): string[] {
  const found = input.db
    .prepare(
      `SELECT r.id AS id, e.gate AS gate, e.check_name AS check_name, e.result AS result, e.exit_code AS exit_code
         FROM evidence e JOIN runs r ON r.id = e.run_id JOIN managed_prs p ON p.id = r.pr_id
        WHERE p.task_id = ? AND r.id = ?
        ORDER BY e.gate, e.check_name`,
    )
    .all(taskId, failedRunId ?? '') as Array<Record<string, unknown>>;
  return found.map((entry) =>
    row(
      `${String(entry['gate'])}${entry['check_name'] === null ? '' : ` ${String(entry['check_name'])}`}`,
      `${text(String(entry['result']))}${entry['exit_code'] === null ? '' : ` (exit ${String(entry['exit_code'])})`}`,
    ),
  );
}

/** The reports filed for one task, newest first, as links to each. */
function reportRows(input: ViewInput, taskId: string): string[] {
  const found = input.db
    .prepare('SELECT id, created_at FROM reports WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20')
    .all(taskId) as Array<Record<string, unknown>>;
  return found.map((entry) => row(text(String(entry['created_at'])), link(`/reports/${encodeURIComponent(String(entry['id']))}`, 'report')));
}

/** One subject with a report: the newest row filed for it, as the report read answers it. */
interface ReportSubject {
  readonly id: string;
  readonly name: string;
  readonly created_at: string;
}

/** Every subject that has a report, one row each: a task by key, a pull request by number. */
function reportSubjects(db: DatabaseSync): ReportSubject[] {
  const found = db
    .prepare(
      `SELECT r.id AS id, r.task_id AS task_id, r.created_at AS created_at, t.key AS key,
              p.number AS number, ro.gh_owner AS gh_owner, ro.gh_name AS gh_name
         FROM reports r
         LEFT JOIN tasks t ON t.id = r.task_id
         LEFT JOIN managed_prs p ON p.id = r.pr_id
         LEFT JOIN repos ro ON ro.id = p.repo_id
        WHERE r.rowid = (
                SELECT o.rowid FROM reports o
                 WHERE COALESCE(o.task_id, 'pr:' || o.pr_id) = COALESCE(r.task_id, 'pr:' || r.pr_id)
                 ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1)
        ORDER BY r.created_at DESC, r.rowid DESC LIMIT 500`,
    )
    .all() as Array<Record<string, unknown>>;
  return found.map((entry) => ({
    id: String(entry['id']),
    name:
      entry['key'] !== null && entry['key'] !== undefined
        ? String(entry['key'])
        : `${String(entry['gh_owner'])}/${String(entry['gh_name'])} pull ${String(entry['number'])}`,
    created_at: String(entry['created_at']),
  }));
}

/** Every report the store holds, one entry per subject. */
export function reportsPage(input: ViewInput): string {
  const target = sink(PAGE_BUDGET);
  const subjects = reportSubjects(input.db);
  target.add('<h1>Reports</h1>');
  target.add(
    `<p class="meta">${String(subjects.length)} report${subjects.length === 1 ? '' : 's'}, one per task or pull request: the newest one filed for it.</p>`,
  );
  rows(
    target,
    subjects.map((subject) =>
      row(text(subject.created_at), link(`/reports/${encodeURIComponent(subject.id)}`, text(subject.name))),
    ),
    'No report is filed yet. One is written when a task completes or is blocked.',
  );
  return page('Reports', target.finish(), 'reports');
}

/** The one report row a page shows, with what it is about. */
interface ReportRow {
  readonly id: string;
  readonly name: string;
  readonly markdown: string;
  readonly created_at: string;
}

/**
 * The report of one task or pull request, as the text it is.
 *
 * The stored bytes are shown as text inside the page, never as markup of their own, so a report
 * cannot bring a script or a stylesheet with it.
 */
function reportRow(input: ViewInput, id: string): ReportRow {
  const found = input.db
    .prepare(
      `SELECT r.id AS id, r.md_blob AS md_blob, r.created_at AS created_at, t.key AS key,
              p.number AS number, ro.gh_owner AS gh_owner, ro.gh_name AS gh_name
         FROM reports r
         LEFT JOIN tasks t ON t.id = r.task_id
         LEFT JOIN managed_prs p ON p.id = r.pr_id
         LEFT JOIN repos ro ON ro.id = p.repo_id
        WHERE r.id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (found === undefined) {
    throw notFoundError(`No report has id ${id}.`, 'Open the list of reports to see the ones filed.');
  }
  const name =
    found['key'] !== null && found['key'] !== undefined
      ? String(found['key'])
      : `${String(found['gh_owner'])}/${String(found['gh_name'])} pull ${String(found['number'])}`;
  let markdown = '';
  try {
    markdown = Buffer.from(input.env.blobs?.get(String(found['md_blob'])) ?? []).toString('utf8');
  } catch (error) {
    markdown = `This report could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { id: String(found['id']), name, markdown, created_at: String(found['created_at']) };
}

/** One report, as text, cut to what a page may weigh. */
export function reportPage(input: ViewInput, id: string): string {
  const report = reportRow(input, id);
  const target = sink(PAGE_BUDGET);
  target.add(`<h1>${text(report.name)}</h1>`);
  target.add(`<p class="meta">report ${text(report.id)}, written ${text(report.created_at)}</p>`);

  const shown = escapedWithin(report.markdown, REPORT_BUDGET);
  target.add(`<pre>${shown.html}</pre>`);
  if (shown.left > 0) {
    target.add(`<p class="meta">${String(shown.left)} more character${shown.left === 1 ? '' : 's'} of this report not shown: the page holds the first ${String(REPORT_BUDGET)} bytes. The whole text is in "nova report show".</p>`);
  }
  return page(report.name, target.finish(), 'reports');
}
