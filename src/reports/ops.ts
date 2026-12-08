/**
 * The read operations of reports and coverage.
 *
 * `report.show` answers the bytes already stored: a report is written by the service when a task
 * completes or is blocked, and by the report step for a pull request that belongs to no task, so
 * this op never builds one and never moves a task. `coverage.list` answers the view the contracts
 * fix: a state per criterion, grouped by domain, and no single figure.
 *
 * Both are reads, so both answer any client. Nothing here writes a row, a blob or an event.
 */
import { notFoundError, usageError } from '../core/errors.ts';
import { envOf } from '../decisions/ops.ts';
import { resolveRepo, showProject } from '../registry/store.ts';
import { coverageFor, type CoverageView } from '../reports/coverage.ts';
import { REPORT_FAILED } from '../reports/task.ts';
import type { ServiceContext } from '../service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';

type Body = Record<string, unknown>;

function bodyOf(request: ServiceRequest): Body {
  const value = request.body;
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`The ${request.op} body must be a JSON object.`, 'Send one JSON object, or no body.');
  }
  return value as Body;
}

function text(body: Body, name: string): string | undefined {
  const value = body[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** A report as it is stored: both halves, and what it is about. */
export interface ReportAnswer {
  readonly subject: string;
  readonly markdown: string;
  readonly html: string;
  readonly created_at: string;
}

/** The id of one row, or a refusal naming what was asked for. */
function idOf(context: ServiceContext, query: string, values: readonly string[]): string | undefined {
  const row = context.db.prepare(query).get(...values) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : String(row['id']);
}

/**
 * The report of one task or one pull request that belongs to no task.
 *
 * `pr:<n>` names a pull request by its number in the repo the command is about, because a number
 * is only unique inside one repository. A task is named by its key, which is unique in the
 * project, so its own row says which repo it is in.
 */
function showReport(request: ServiceRequest, context: ServiceContext): ReportAnswer {
  const body = bodyOf(request);
  const subject = text(body, 'subject');
  if (subject === undefined) {
    throw usageError(`${request.op} needs the task key or "pr:<n>".`, 'Pass a task key, or a pull request as "pr:12".');
  }

  const prNumber = /^pr:([0-9]+)$/.exec(subject);
  let report: Record<string, unknown> | undefined;
  if (prNumber === null) {
    const taskId = idOf(context, 'SELECT id FROM tasks WHERE key = ?', [subject]);
    if (taskId === undefined) {
      throw notFoundError(`No task has the key ${subject}.`, 'Run "nova task list" to see the keys in use.');
    }
    report = context.db.prepare('SELECT * FROM reports WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
    if (report === undefined) {
      const failed = context.db.prepare('SELECT 1 AS found FROM notices WHERE key = ?').get(`${REPORT_FAILED}${taskId}`);
      throw notFoundError(
        `The task ${subject} has no report yet.`,
        failed === undefined
          ? 'A report is written when a task is COMPLETED or BLOCKED; "nova task show" says where it stands.'
          : 'Writing its report failed, and "nova status" lists that: it is tried again only if the task moves.',
      );
    }
  } else {
    const number = Number((prNumber[1] ?? '').trim());
    const resolved = resolveRepo(context.db, { ref: text(body, 'repo'), cwd: text(body, 'cwd') ?? process.cwd() });
    const prId = idOf(context, 'SELECT id FROM managed_prs WHERE repo_id = ? AND number = ?', [
      resolved.repo.id,
      String(number),
    ]);
    if (prId === undefined) {
      throw notFoundError(
        `No managed pull request is numbered ${String(number)} in ${resolved.repo.gh_owner}/${resolved.repo.gh_name}.`,
        'Run "nova pr list" to see the pull requests Nova manages there.',
      );
    }
    report = context.db.prepare('SELECT * FROM reports WHERE pr_id = ? AND task_id IS NULL').get(prId) as
      | Record<string, unknown>
      | undefined;
    if (report === undefined) {
      throw notFoundError(
        `Pull request ${String(number)} has no report yet.`,
        'A pull request that belongs to no task gets its report once it is verified; "nova pr show" says where it stands.',
      );
    }
  }

  const blobs = envOf(context).blobs;
  if (blobs === undefined) throw usageError('This service has no blob store.', 'That is a bug in the service, not in the command.');
  const read = (name: string): string => {
    const digest = report?.[name];
    return digest === null || digest === undefined ? '' : Buffer.from(blobs.get(String(digest))).toString('utf8');
  };
  return {
    subject,
    markdown: read('md_blob'),
    html: read('html_blob'),
    created_at: report['created_at'] === null || report['created_at'] === undefined ? '' : String(report['created_at']),
  };
}

/** One project's repos, or the repo the command is about. */
function repoIdsOf(request: ServiceRequest, context: ServiceContext): { ids: string[]; project: string | null } {
  const body = bodyOf(request);
  const project = text(body, 'project');
  if (project !== undefined) {
    const shown = showProject(context.db, project);
    return { ids: shown.repos.map((repo) => repo.id), project: shown.project.slug };
  }
  const resolved = resolveRepo(context.db, { ref: text(body, 'repo'), cwd: text(body, 'cwd') ?? process.cwd() });
  return { ids: [resolved.repo.id], project: null };
}

export const reportOpHandlers: Record<string, ServiceHandler> = {
  'report.show': (request, context) => showReport(request, context),

  'coverage.list': (request, context): CoverageView => {
    const { ids, project } = repoIdsOf(request, context);
    return coverageFor(context.db, envOf(context), { repoIds: ids, project });
  },
};
