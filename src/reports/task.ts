/**
 * The report of one task (FR-501.1): what Nova's own records say the work came to.
 *
 * A task is COMPLETED or BLOCKED, and the report is the account of it: the objective, the state it
 * ended in and how it landed, the trust level of the branch it landed on, the pull request, each
 * requirement with its criteria and the line of the check that proves them, the gates with their
 * waivers and findings, the tests the change added, the files it changed, every transition with
 * who caused it, the outside work that touched it, and the agent's summary — headed "not verified",
 * because nothing about a summary an agent wrote was judged.
 *
 * Everything here is read: from the task and its events, the landing and its run, the run's
 * evidence, the spec version that binds and the approved config. The report adds no verdict. A
 * field that cannot be read — a commit this clone does not hold, a config version whose bytes are
 * gone — becomes a line saying so, never an empty claim.
 *
 * The agent's own words are the one part a record cannot support, so they are labelled and kept
 * to one line each. Every other value is a name, a state or a hash out of a row, and every value
 * passes through `plain` first: a commit subject, a summary or a file name cannot open a heading,
 * close a list, or reach the HTML the report also carries.
 *
 * One report per task, written when the task first reaches COMPLETED or BLOCKED and again only
 * when a later transition moved it. A second poll, a restart, or a report written twice therefore
 * leaves one row and one pair of blobs, not a pile.
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { latestDoneRun } from '../runner/current.ts';
import { GIT_TIMEOUT_MS, localGitEnv, runGit } from '../runner/git.ts';
import { bareClonePath } from '../runner/paths.ts';
import type { RunRow } from '../runner/queue.ts';
import { branchReader, type BranchReader, type PollGitDeps, type PollRepoGit } from '../poller/git.ts';
import { testPatternGlobs } from '../poller/cycle.ts';
import { listOutsideWork, type OutsideEntry } from '../poller/outside.ts';
import { trustOf } from '../publish/publish.ts';
import type { StateLayout } from '../service/home.ts';
import type { ServiceLogger } from '../service/log.ts';
import { anyPathMatches } from '../specs/paths.ts';
import { createBlobStore, type BlobStore } from '../store/blobs.ts';
import { ulid } from '../store/id.ts';
import { loadTask, type TaskRow } from '../tasks/store.ts';
import { prUrlOf } from '../tasks/read.ts';
import { waivedGates } from '../waivers/live.ts';
import { coverageFor, type CoverageRequirement } from './coverage.ts';
import { andMore, htmlText, plain } from './text.ts';
import { trustSentence, type TrustView } from './trust.ts';

/** The most files, findings or tests one section lists before it says how many are left. */
const SECTION_CAP = 100;

/** The most bytes of one file at the base commit that is read to tell a new test from an old one. */
const MAX_BASE_FILE_BYTES = 256 * 1024;

/**
 * The key a notice of a failed report is filed under, before the task's own id.
 *
 * A report is written from what the store already holds, so a store that refuses the bytes will
 * refuse them on every cycle. The notice is the record of that: it tells the owner once, it is
 * durable across a restart, and its presence is what keeps the cycle from trying again and again
 * for a task nothing has moved.
 */
export const REPORT_FAILED = 'report.failed:';

/** The notice key of one task's failed report. */
export function reportFailureKeyOf(taskId: string): string {
  return `${REPORT_FAILED}${taskId}`;
}

/** What writing a report needs: the store, the state directory, and the clock. */
export interface ReportDeps {
  readonly db: DatabaseSync;
  readonly layout: StateLayout;
  readonly blobs?: BlobStore | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => Date) | undefined;
  readonly log?: ServiceLogger | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

/** One gate as the report shows it: what it is, what it came to, and what it found. */
export interface ReportGate {
  readonly gate: string;
  readonly check: string | null;
  /** PASS, FAIL, NOT_RUN, INCONCLUSIVE, or WAIVED through a live waiver. */
  readonly result: string;
  readonly findings: readonly { readonly file: string; readonly line: number | null; readonly kind: string; readonly text: string }[];
}

/** One live waiver, as the report states it. */
export interface ReportWaiver {
  readonly gate: string;
  readonly rationale: string;
  readonly risk: string;
  readonly expires_at: string;
  /** `live`, `expired` or `revoked`: a waiver a reader must not count as standing. */
  readonly state: string;
}

/** One transition of the task, as its own event recorded it. */
export interface ReportTransition {
  readonly at: string;
  readonly from: string | null;
  readonly to: string;
  readonly by: string;
  readonly actor: string;
  readonly route: string;
}

/** One outside change that touched a requirement of the task. */
export interface ReportOutside {
  readonly branch: string;
  readonly kind: string;
  readonly commits: readonly string[];
  readonly files: readonly string[];
  readonly touched: readonly string[];
  readonly acknowledged: boolean;
}

/** One submission's summary, which nothing verified. */
export interface ReportSummary {
  readonly agent: string;
  readonly text: string;
  readonly at: string;
}

/** Everything the report says about one task. */
export interface TaskReport {
  readonly key: string;
  readonly objective: string;
  readonly state: string;
  readonly maintenance_reason: string | null;
  readonly project: string;
  readonly repo: string;
  readonly source: string;
  readonly target: string;
  readonly landing: string | null;
  readonly method: string | null;
  readonly direct_push: boolean;
  readonly pr: string | null;
  readonly trust: TrustView;
  readonly requirements: readonly CoverageRequirement[];
  readonly gates: readonly ReportGate[];
  readonly waivers: readonly ReportWaiver[];
  readonly added_tests: readonly string[];
  readonly files: readonly string[];
  readonly files_total: number;
  readonly transitions: readonly ReportTransition[];
  readonly outside: readonly ReportOutside[];
  readonly summaries: readonly ReportSummary[];
  readonly anchor: { readonly seq: number; readonly hash: string } | null;
  /** What could not be read, one line each. */
  readonly problems: readonly string[];
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** The repo columns the report reads. */
interface ReportRepo {
  readonly id: string;
  readonly local_path: string;
  readonly owner: string;
  readonly name: string;
}

function repoOf(db: DatabaseSync, repoId: string): ReportRepo | undefined {
  const row = db.prepare('SELECT id, local_path, gh_owner, gh_name FROM repos WHERE id = ?').get(repoId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return undefined;
  return {
    id: text(row['id']),
    local_path: text(row['local_path']),
    owner: text(row['gh_owner']),
    name: text(row['gh_name']),
  };
}

/** The clone the report reads: the service's bare one when it exists, else the owner's copy. */
function cloneOf(deps: ReportDeps, repo: ReportRepo): PollRepoGit {
  const bare = bareClonePath(deps.layout.clones, repo.id);
  return { clone: existsSync(bare) ? bare : repo.local_path, localPath: repo.local_path };
}

/** How git is called for one report. */
function gitDeps(deps: ReportDeps): PollGitDeps {
  return {
    env: deps.env ?? process.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  };
}

function blobsOf(deps: ReportDeps): BlobStore {
  return deps.blobs ?? createBlobStore(deps.layout.blobs);
}

/** One gate row of a run's evidence, with a live waiver shown as WAIVED rather than as its row. */
function gatesOf(
  db: DatabaseSync,
  task: TaskRow,
  prId: string | null,
  run: RunRow | undefined,
  now: Date,
): ReportGate[] {
  if (run === undefined) return [];
  const waived = waivedGates(db, { task_id: task.id, pr_id: prId }, now);
  const rows = db
    .prepare('SELECT gate, check_name, result, findings_json FROM evidence WHERE run_id = ? ORDER BY rowid')
    .all(run.id) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const gate = text(row['gate']);
    const result = text(row['result']);
    return {
      gate,
      check: optionalText(row['check_name']),
      // A waiver says what the owner accepted; it never turns a passing row into anything else.
      result: result !== 'PASS' && waived.has(gate) ? 'WAIVED' : result,
      findings: findingsOf(row['findings_json']),
    };
  });
}

/** The findings of one evidence row, as it stored them. */
function findingsOf(value: unknown): ReportGate['findings'] {
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (entry === null || typeof entry !== 'object') return [];
      const fields = entry as Record<string, unknown>;
      const line = fields['line'];
      return [
        {
          file: text(fields['file']),
          line: typeof line === 'number' ? line : null,
          kind: text(fields['kind']),
          text: text(fields['text']),
        },
      ];
    });
  } catch {
    return [];
  }
}

/** Every waiver of one task or its pull request, each with the state it stands in now. */
function waiversOf(db: DatabaseSync, task: TaskRow, prId: string | null, now: Date): ReportWaiver[] {
  const rows = db
    .prepare(
      'SELECT gate, rationale, risk, expires_at, revoked_decision_id FROM waivers WHERE task_id = ? OR pr_id = ? ORDER BY created_at, rowid',
    )
    .all(task.id, prId) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const expiresAt = text(row['expires_at']);
    const revoked = row['revoked_decision_id'] !== null && row['revoked_decision_id'] !== undefined;
    const expires = new Date(expiresAt).getTime();
    return {
      gate: text(row['gate']),
      rationale: text(row['rationale']),
      risk: text(row['risk']),
      expires_at: expiresAt,
      state: revoked ? 'revoked' : Number.isNaN(expires) || expires <= now.getTime() ? 'expired' : 'live',
    };
  });
}

/** Every transition of one task, oldest first. */
function transitionsOf(db: DatabaseSync, key: string): ReportTransition[] {
  const rows = db
    .prepare("SELECT at, actor, route, data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq")
    .all(key) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text(row['data_json']));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      // A row the chain would already report; the transition itself is still worth showing.
    }
    return {
      at: text(row['at']),
      from: optionalText(data['from']),
      to: text(data['to']),
      by: text(data['by']),
      actor: text(row['actor']),
      route: text(row['route']),
    };
  });
}

/** Every submission's summary, oldest first: the agent's own words, and nothing judged. */
function summariesOf(db: DatabaseSync, taskId: string): ReportSummary[] {
  const rows = db
    .prepare('SELECT agent, summary, created_at FROM submissions WHERE task_id = ? ORDER BY created_at, rowid')
    .all(taskId) as Array<Record<string, unknown>>;
  return rows.flatMap((row) => {
    const summary = optionalText(row['summary']);
    return summary === null || summary.trim() === ''
      ? []
      : [{ agent: text(row['agent']), text: summary, at: text(row['created_at']) }];
  });
}

/** The outside changes on the repo that touched one of the task's requirements. */
function outsideOf(db: DatabaseSync, repoId: string, cited: readonly string[]): ReportOutside[] {
  if (cited.length === 0) return [];
  const wanted = new Set(cited);
  return listOutsideWork(db, { repoId })
    .filter((entry: OutsideEntry) => entry.touched.some((id) => wanted.has(id)))
    .map((entry) => ({
      branch: entry.branch,
      kind: entry.kind,
      commits: entry.commits.map((commit) => `${commit.sha.slice(0, 12)} ${commit.subject} (${commit.author})`),
      files: [...entry.files],
      touched: [...entry.touched],
      acknowledged: entry.ack_decision_id !== null,
    }));
}

/** The anchor a report ends on: the sequence number and short hash of the newest event. */
function anchorOf(db: DatabaseSync): { seq: number; hash: string } | null {
  const row = db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1').get() as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? null : { seq: Number(row['seq']), hash: text(row['hash']) };
}

/** The files one run's change touches, as git names them. */
async function filesOf(reader: BranchReader, run: RunRow | undefined): Promise<string[] | null> {
  if (run === undefined || run.target_tip === null) return null;
  return (await reader.filesBetween(run.target_tip, run.head))?.slice() ?? null;
}

/** The text one file held at one commit, or null when it cannot be read within the bound. */
async function fileAt(deps: ReportDeps, clone: string, commit: string, path: string): Promise<string | null> {
  const result = await runGit(['-C', clone, 'show', `${commit}:${path}`], {
    env: localGitEnv(deps.env ?? process.env),
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBytes: MAX_BASE_FILE_BYTES,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  return result.code === 0 ? result.stdout : null;
}

/** A name as words, so two spellings of one test name can be compared. */
function words(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The test's own name, without the suite path a report joins in front of it. */
function caseName(name: string): string {
  const innermost = name.split(' > ').at(-1) ?? name;
  return words(innermost.split('/').at(-1) ?? innermost);
}

/**
 * The tests the change added that the run's report named (FR-405.2).
 *
 * A test is new when its own name is nowhere in the version of the changed test files the target
 * held. That is the one comparison the records support: the per-test JSON says which tests ran,
 * and the base commit says which tests already existed. Names are compared as words, because a
 * runner joins a suite path, a `/` for a subtest and the case name its own way, and a run that
 * rewrote a name would otherwise read as a new test.
 *
 * What the report says about them is only that: it lists them as added and states that their
 * expected values were not checked, because nothing in Nova checks what a new test asserts.
 */
async function addedTests(
  deps: ReportDeps,
  db: DatabaseSync,
  clone: string,
  run: RunRow | undefined,
  files: readonly string[],
): Promise<string[]> {
  if (run === undefined || run.target_tip === null) return [];
  const patterns = testPatternGlobs(undefined);
  const changed = files.filter((path) => anyPathMatches(patterns, path));
  if (changed.length === 0) return [];

  const names = new Set<string>();
  const rows = db
    .prepare('SELECT tests_blob FROM evidence WHERE run_id = ? ORDER BY rowid')
    .all(run.id) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const digest = row['tests_blob'];
    if (digest === null || digest === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(blobsOf(deps).get(String(digest))).toString('utf8'));
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        if (entry !== null && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
          names.add(String((entry as { name: string }).name));
        }
      }
    } catch {
      // A per-test record that cannot be read names no test, so no test is called new here.
    }
  }
  if (names.size === 0) return [];

  const before: string[] = [];
  for (const path of changed) {
    const held = await fileAt(deps, clone, run.target_tip, path);
    if (held !== null) before.push(words(held));
  }
  const base = before.join(' ');
  const added: string[] = [];
  for (const name of names) {
    const inner = caseName(name);
    // A name shorter than three characters is a word every file holds; nothing is claimed of it.
    if (inner.length < 3 || base.includes(inner)) continue;
    added.push(name);
  }
  return added.sort();
}

/** The trust of the branch the task lands on, in the words a report states it. */
function trustOfTask(db: DatabaseSync, task: TaskRow): TrustView {
  return { target: task.target, ...trustOf(db, task.repo_id, task.target) };
}

/**
 * Builds the report of one task, or null when no task has that key.
 *
 * A value that cannot be read is a line in `problems`, not a hole a reader would take for an
 * answer: a change this clone does not hold says so, and so does a run that recorded no merge.
 */
export async function taskReportOf(deps: ReportDeps, key: string): Promise<TaskReport | null> {
  const rows = deps.db.prepare('SELECT id FROM tasks WHERE key = ?').get(key.trim()) as
    | Record<string, unknown>
    | undefined;
  if (rows === undefined) return null;
  const task = loadTask(deps.db, key.trim());
  const repo = repoOf(deps.db, task.repo_id);
  if (repo === undefined) return null;
  const project = deps.db.prepare('SELECT slug FROM projects WHERE id = ?').get(task.project_id) as
    | Record<string, unknown>
    | undefined;

  const prRow =
    task.pr_id === null
      ? undefined
      : (deps.db.prepare('SELECT id, number, method, head_sha FROM managed_prs WHERE id = ?').get(task.pr_id) as
          | Record<string, unknown>
          | undefined);
  const prId = prRow === undefined ? null : text(prRow['id']);
  const landing =
    prId === null
      ? undefined
      : (deps.db.prepare('SELECT merge_commit_sha, verdict FROM landings WHERE pr_id = ?').get(prId) as
          | Record<string, unknown>
          | undefined);
  const run = prId === null ? undefined : latestDoneRun(deps.db, prId);

  const now = deps.now?.() ?? new Date();
  const problems: string[] = [];
  const reader = branchReader(cloneOf(deps, repo), gitDeps(deps));
  const files = await filesOf(reader, run);
  if (files === null) problems.push('the files the change touched could not be read from this clone');

  const cited = [...task.req_ids];
  const coverage = coverageFor(deps.db, { blobs: blobsOf(deps) }, { repoIds: [repo.id] });
  // The coverage answers per branch the requirement was judged on; the report lists the cited
  // requirements in the task's own order, each with the landing that judged it.
  const covered = new Map(
    (coverage.repos[0]?.targets ?? [])
      .flatMap((section) => section.domains)
      .flatMap((domain) => domain.requirements)
      .map((requirement) => [requirement.id, requirement] as const),
  );
  const requirements = cited.flatMap((id) => {
    const requirement = covered.get(id);
    return requirement === undefined ? [] : [requirement];
  });

  const head = prRow === undefined ? null : optionalText(prRow['head_sha']);
  const directPush = landing !== undefined && head !== null && text(landing['merge_commit_sha']) === head;
  const method = prRow === undefined ? null : optionalText(prRow['method']);

  return {
    key: task.key,
    objective: task.objective,
    state: task.state,
    maintenance_reason: task.maintenance_reason,
    project: text(project?.['slug']),
    repo: `${repo.owner}/${repo.name}`,
    source: task.source,
    target: task.target,
    landing: landing === undefined ? null : text(landing['verdict']),
    method: method === null || method === '' ? null : method,
    direct_push: directPush,
    pr: prUrlOf(deps.db, task),
    trust: trustOfTask(deps.db, task),
    requirements,
    gates: gatesOf(deps.db, task, prId, run, now),
    waivers: waiversOf(deps.db, task, prId, now),
    added_tests: await addedTests(deps, deps.db, cloneOf(deps, repo).clone, run, files ?? []),
    files: (files ?? []).slice(0, SECTION_CAP),
    files_total: files?.length ?? 0,
    transitions: transitionsOf(deps.db, task.key),
    outside: outsideOf(deps.db, repo.id, cited),
    summaries: summariesOf(deps.db, task.id),
    anchor: anchorOf(deps.db),
    problems,
  };
}

/** The landing that judged one requirement, said beside its state, or nothing when none has. */
function judgedText(requirement: CoverageRequirement): string {
  if (requirement.judged === null) return ', no landing has judged it';
  const judge = requirement.judged;
  return `, judged by ${plain(judge.task)} landing ${plain(judge.landing.slice(0, 12))} on ${plain(judge.target)} at ${plain(judge.at)}`;
}

/** The landing line: whether it verified, by which method, or that nothing has landed. */
function landingLine(report: TaskReport): string {
  if (report.landing === null) return 'landing: none recognised';
  const how = report.direct_push ? 'direct push' : (report.method ?? 'method not recorded');
  return `landing: ${report.landing}, ${how}`;
}

/** The report as Markdown, in the order the contracts fix. */
export function renderTaskReport(report: TaskReport): string {
  const lines: string[] = [`# ${plain(report.key)} ${plain(report.objective)}`, ''];
  lines.push(`- state: ${plain(report.state)}`);
  lines.push(`- ${landingLine(report)}`);
  if (report.maintenance_reason !== null) lines.push(`- maintenance: ${plain(report.maintenance_reason)}`);
  if (report.project !== '') lines.push(`- project: ${plain(report.project)}`);
  lines.push(`- repo: ${plain(report.repo)}`, `- branches: ${plain(report.source)} -> ${plain(report.target)}`);

  lines.push('', '## Trust');
  lines.push(`- ${trustSentence(report.trust)}`);

  lines.push('', '## Pull request');
  lines.push(report.pr === null ? '- no pull request' : `- ${plain(report.pr)}`);
  lines.push(`- merge method: ${plain(report.method ?? 'not recorded')}`);
  if (report.direct_push) lines.push('- landed by direct push, not by a merge');

  lines.push('', '## Requirements');
  if (report.requirements.length === 0) lines.push('- none cited');
  for (const requirement of report.requirements) {
    const flag = requirement.not_reverified ? ', not re-verified' : '';
    lines.push(
      '',
      `### ${plain(requirement.id)} ${plain(requirement.title)} — ${requirement.state}${flag}${judgedText(requirement)}`,
    );
    for (const ac of requirement.acs) {
      const proves = ac.proves.length === 0 ? '' : ` (${ac.proves.map((line) => plain(line)).join('; ')})`;
      lines.push(`- ${plain(ac.id)} ${ac.state}${proves}`);
    }
  }

  lines.push('', '## Gates');
  if (report.gates.length === 0) lines.push('- no gate ran');
  for (const gate of report.gates.slice(0, SECTION_CAP)) {
    const name = gate.check === null ? gate.gate : `${gate.gate} ${gate.check}`;
    lines.push(`- ${plain(name)}: ${gate.result}`);
    for (const finding of gate.findings.slice(0, SECTION_CAP)) {
      const where = finding.line === null ? plain(finding.file) : `${plain(finding.file)}:${String(finding.line)}`;
      lines.push(`  - ${where} ${plain(finding.kind)}: ${plain(finding.text)}`);
    }
  }
  lines.push('', '### Waivers');
  if (report.waivers.length === 0) lines.push('- none');
  for (const waiver of report.waivers) {
    lines.push(
      `- ${plain(waiver.gate)} (${waiver.state}): rationale "${plain(waiver.rationale)}", risk "${plain(waiver.risk)}", expires ${plain(waiver.expires_at)}`,
    );
  }

  lines.push('', '## Tests added, not independently reviewed');
  if (report.added_tests.length === 0) lines.push('- none');
  for (const test of report.added_tests.slice(0, SECTION_CAP)) lines.push(`- ${plain(test)}`);
  if (report.added_tests.length > 0) {
    lines.push('- the expected value of each of these tests was not checked: the change added it');
    if (report.added_tests.length > SECTION_CAP) lines.push(`-${andMore(report.added_tests.length, SECTION_CAP)}`);
  }

  lines.push('', '## Files changed');
  if (report.files_total === 0) lines.push('- none');
  for (const file of report.files) lines.push(`- ${plain(file)}`);
  if (report.files_total > report.files.length) lines.push(`-${andMore(report.files_total, report.files.length)}`);

  lines.push('', '## Transitions');
  if (report.transitions.length === 0) lines.push('- none recorded');
  for (const transition of report.transitions) {
    const from = transition.from === null ? 'start' : plain(transition.from);
    lines.push(
      `- ${plain(transition.at)} ${from} -> ${plain(transition.to)} by ${plain(transition.by)} (actor ${plain(transition.actor)}, route ${plain(transition.route)})`,
    );
  }

  lines.push('', '## Outside work');
  if (report.outside.length === 0) lines.push('- none touched this task');
  for (const outside of report.outside) {
    const ack = outside.acknowledged ? ', acknowledged' : '';
    lines.push(
      `- ${plain(outside.branch)} ${plain(outside.kind)}${ack}: ${String(outside.commits.length)} commit(s), ${String(outside.files.length)} file(s), requirements ${outside.touched.map((id) => plain(id)).join(', ')}`,
    );
    for (const commit of outside.commits.slice(0, SECTION_CAP)) lines.push(`  - ${plain(commit)}`);
  }

  lines.push('', '## Agent summary (not verified)');
  if (report.summaries.length === 0) lines.push('- none given');
  for (const summary of report.summaries.slice(0, SECTION_CAP)) {
    lines.push(`- ${plain(summary.agent)} at ${plain(summary.at)}: ${plain(summary.text)}`);
  }

  lines.push('', '## Chain');
  lines.push(report.anchor === null ? '- no event recorded' : `- #${String(report.anchor.seq)}:${plain(report.anchor.hash.slice(0, 12))}`);
  for (const problem of report.problems) lines.push('', `! ${plain(problem)}`);
  return `${lines.join('\n')}\n`;
}

/** One section of the HTML, with its items as text and never as markup. */
function section(title: string, items: readonly string[]): string {
  const body = items.length === 0 ? '<p>none</p>' : `<ul>${items.map((item) => `<li>${htmlText(item)}</li>`).join('')}</ul>`;
  return `<h2>${htmlText(title)}</h2>\n${body}`;
}

/** The report as HTML, with the same content the Markdown carries. */
export function renderTaskReportHtml(report: TaskReport): string {
  const requirementItems = report.requirements.flatMap((requirement) => [
    `${requirement.id} ${requirement.title} — ${requirement.state}${requirement.not_reverified ? ', not re-verified' : ''}${judgedText(requirement)}`,
    ...requirement.acs.map(
      (ac) => `${ac.id} ${ac.state}${ac.proves.length === 0 ? '' : ` (${ac.proves.join('; ')})`}`,
    ),
  ]);
  const gateItems = report.gates.map(
    (gate) => `${gate.check === null ? gate.gate : `${gate.gate} ${gate.check}`}: ${gate.result}`,
  );
  const findingItems = report.gates.flatMap((gate) =>
    gate.findings.map(
      (finding) => `${finding.file}${finding.line === null ? '' : `:${String(finding.line)}`} ${finding.kind}: ${finding.text}`,
    ),
  );
  const waiverItems = report.waivers.map(
    (waiver) =>
      `${waiver.gate} (${waiver.state}): rationale "${waiver.rationale}", risk "${waiver.risk}", expires ${waiver.expires_at}`,
  );
  const transitionItems = report.transitions.map(
    (transition) =>
      `${transition.at} ${transition.from ?? 'start'} -> ${transition.to} by ${transition.by} (actor ${transition.actor}, route ${transition.route})`,
  );
  const outsideItems = report.outside.flatMap((outside) => [
    `${outside.branch} ${outside.kind}${outside.acknowledged ? ', acknowledged' : ''}: ${String(outside.commits.length)} commit(s), ${String(outside.files.length)} file(s), requirements ${outside.touched.join(', ')}`,
    ...outside.commits.slice(0, SECTION_CAP),
  ]);
  const summaryItems = report.summaries.map((summary) => `${summary.agent} at ${summary.at}: ${summary.text}`);
  const testItems =
    report.added_tests.length === 0
      ? []
      : [...report.added_tests, 'the expected value of each of these tests was not checked: the change added it'];
  const parts = [
    `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${htmlText(`${report.key} ${report.objective}`)}</title></head><body>`,
    `<h1>${htmlText(`${report.key} ${report.objective}`)}</h1>`,
    `<p>state: ${htmlText(report.state)}; ${htmlText(landingLine(report))}; repo: ${htmlText(report.repo)}; branches: ${htmlText(`${report.source} -> ${report.target}`)}</p>`,
    section('Trust', [trustSentence(report.trust)]),
    section('Pull request', [
      report.pr ?? 'no pull request',
      `merge method: ${report.method ?? 'not recorded'}`,
      ...(report.direct_push ? ['landed by direct push, not by a merge'] : []),
    ]),
    section('Requirements', requirementItems),
    section('Gates', gateItems),
    section('Findings', findingItems),
    section('Waivers', waiverItems),
    section('Tests added, not independently reviewed', testItems),
    section('Files changed', report.files),
    section('Transitions', transitionItems),
    section('Outside work', outsideItems),
    section('Agent summary (not verified)', summaryItems),
    section('Chain', [report.anchor === null ? 'no event recorded' : `#${String(report.anchor.seq)}:${report.anchor.hash.slice(0, 12)}`]),
    ...report.problems.map((problem) => `<p>! ${htmlText(problem)}</p>`),
    '</body></html>\n',
  ];
  return parts.join('\n');
}

/**
 * Writes the report of one task, replacing the one an earlier state left.
 *
 * One row per task: the report of the task as it stands now. The bytes are filed by digest, so
 * the row holds the digest of what it says and nothing else, exactly as a pull request's report
 * does.
 */
export async function writeTaskReport(deps: ReportDeps, key: string): Promise<string | null> {
  const report = await taskReportOf(deps, key);
  if (report === null) return null;
  const store = blobsOf(deps);
  const markdown = renderTaskReport(report);
  const html = renderTaskReportHtml(report);
  const mdBlob = store.put(Buffer.from(markdown, 'utf8'));
  const htmlBlob = store.put(Buffer.from(html, 'utf8'));
  const now = deps.now?.() ?? new Date();
  const task = loadTask(deps.db, report.key);
  const existing = deps.db.prepare('SELECT id FROM reports WHERE task_id = ?').get(task.id) as
    | Record<string, unknown>
    | undefined;
  if (existing === undefined) {
    deps.db
      .prepare('INSERT INTO reports (id, task_id, pr_id, md_blob, html_blob, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ulid(now.getTime()), task.id, task.pr_id, mdBlob, htmlBlob, now.toISOString());
    return report.key;
  }
  deps.db.prepare('UPDATE reports SET pr_id = ?, md_blob = ?, html_blob = ?, created_at = ? WHERE id = ?').run(
    task.pr_id,
    mdBlob,
    htmlBlob,
    now.toISOString(),
    text(existing['id']),
  );
  return report.key;
}

/** One task a report is owed for. */
interface OwedTask {
  readonly id: string;
  readonly key: string;
}

/**
 * The tasks whose report is missing or older than the last transition that moved them.
 *
 * A completed task that already has a report is not owed one, so a repeated poll or a restart
 * writes nothing; a task a later transition moved is owed a report of where it stands now.
 */
function owedTasks(db: DatabaseSync): OwedTask[] {
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.key AS key,
              (SELECT MAX(r.created_at) FROM reports r WHERE r.task_id = t.id) AS reported_at,
              (SELECT MAX(e.at) FROM events e WHERE e.subject = t.key AND e.type = 'task.transition') AS moved_at
         FROM tasks t
        WHERE t.state IN ('COMPLETED', 'BLOCKED')
        ORDER BY t.created_at, t.rowid`,
    )
    .all() as Array<Record<string, unknown>>;
  const failed = new Map<string, string>();
  for (const row of db.prepare('SELECT key, sent_at FROM notices').all() as Array<Record<string, unknown>>) {
    const key = text(row['key']);
    if (key.startsWith(REPORT_FAILED)) failed.set(key.slice(REPORT_FAILED.length), text(row['sent_at']));
  }
  return rows.flatMap((row) => {
    const id = text(row['id']);
    const reported = optionalText(row['reported_at']);
    const moved = optionalText(row['moved_at']);
    if (reported !== null && (moved === null || reported >= moved)) return [];
    // A report that already failed this state is not tried again: the owner has been told, and a
    // cycle that keeps asking a broken store only fills the log. A later transition moves the
    // task, and then what it owes is a report of where it stands now, so it is tried once more.
    const told = failed.get(id);
    if (told !== undefined && (moved === null || told >= moved)) return [];
    return [{ id, key: text(row['key']) }];
  });
}

/**
 * Writes the report of every task that is COMPLETED or BLOCKED and owes one.
 *
 * The report is local work: no branch, no call, and nothing a verdict depends on. A task whose
 * report cannot be written leaves its row alone and is tried again by the next cycle, so a read
 * that failed never stands in for a report.
 */
export async function writeTaskReports(deps: ReportDeps): Promise<string[]> {
  const written: string[] = [];
  for (const owed of owedTasks(deps.db)) {
    try {
      const key = await writeTaskReport(deps, owed.key);
      if (key === null) continue;
      written.push(key);
      // A report that is written clears the notice: nothing is wrong with this task any more.
      deps.db.prepare('DELETE FROM notices WHERE key = ?').run(reportFailureKeyOf(owed.id));
    } catch (error) {
      const now = deps.now?.() ?? new Date();
      tellFailure(deps.db, owed.id, now);
      deps.log?.write({
        level: 'error',
        event: 'task.report_failed',
        task: owed.key,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return written;
}

/**
 * Records that one task's report could not be written, once.
 *
 * The row is the owner's notice and the cycle's memory at the same time: `nova status` lists it,
 * and a restart reads it back instead of trying the same broken write again.
 */
function tellFailure(db: DatabaseSync, taskId: string, now: Date): void {
  db.prepare('INSERT OR IGNORE INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)').run(
    reportFailureKeyOf(taskId),
    now.toISOString(),
    now.toISOString(),
  );
}
