import type { DatabaseSync } from 'node:sqlite';
import { ulid } from '../store/id.ts';

/** What one report is of: a task, or a pull request that belongs to no task. */
export type ReportSubject = { readonly taskId: string } | { readonly prId: string };

/** The report of a subject as it stands: the newest row filed for it. */
export function latestReport(db: DatabaseSync, subject: ReportSubject): Record<string, unknown> | undefined {
  const [where, id] = 'taskId' in subject ? ['task_id = ?', subject.taskId] : ['pr_id = ? AND task_id IS NULL', subject.prId];
  return db.prepare(`SELECT * FROM reports WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(id) as
    | Record<string, unknown>
    | undefined;
}

/**
 * Files a report.
 *
 * A report that says something new gets its own row, and the earlier ones stay: their bytes are
 * in the blob store, and a blob no row names is what `nova audit` reports as a stray. A report
 * that says what the newest one already says only moves that row's time.
 */
export function fileReport(
  db: DatabaseSync,
  report: {
    readonly subject: ReportSubject;
    /** The pull request of a task's report, when it has one. */
    readonly prId: string | null;
    readonly mdBlob: string;
    readonly htmlBlob: string;
    readonly now: Date;
  },
): void {
  const { subject, prId, mdBlob, htmlBlob, now } = report;
  const latest = latestReport(db, subject);
  if (latest !== undefined && latest['md_blob'] === mdBlob && latest['html_blob'] === htmlBlob) {
    db.prepare('UPDATE reports SET pr_id = ?, created_at = ? WHERE id = ?').run(prId, now.toISOString(), String(latest['id']));
    return;
  }
  db.prepare('INSERT INTO reports (id, task_id, pr_id, md_blob, html_blob, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    ulid(now.getTime()),
    'taskId' in subject ? subject.taskId : null,
    prId,
    mdBlob,
    htmlBlob,
    now.toISOString(),
  );
}
