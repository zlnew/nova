/**
 * Start, serve and stop.
 *
 * The order is fixed: permissions, the one-instance claim, the database, then the socket.
 * Nothing is bound before the state directory is proven safe and this process is proven
 * alone, so a refused start leaves the state directory exactly as it found it.
 */
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { refusedError, serviceError, toNovaError } from '../core/errors.ts';
import { BUILT_IN_DECISION_KINDS, createDecisionKinds, type DecisionKind } from '../decisions/kinds.ts';
import { expireOpenChallenges } from '../decisions/challenge.ts';
import { decisionHandlers, decisionListHandlers } from '../decisions/ops.ts';
import { GitHubAccounts } from '../github/accounts.ts';
import { sweepAccess } from '../registry/access.ts';
import { passphraseHandlers } from '../ui/ops.ts';
import { createBlobStore } from '../store/blobs.ts';
import { openDatabase } from '../store/db.ts';
import type { ServiceContext, ServiceInfo } from './context.ts';
import { DEFAULT_SETTINGS, type ServiceSettings } from './settings.ts';
import { resolveStateLayout, type StateLayout } from './home.ts';
import { createApiServer } from './http.ts';
import { alreadyRunningError, claimInstance, inspectSocket, type InstanceGuard } from './instance.ts';
import { createServiceLogger, type ServiceLogger } from './log.ts';
import { auditOpHandlers, restoreOpHandlers } from '../audit/ops.ts';
import { createOpRegistry, type ServiceHandler } from './ops.ts';
import { startUiListener, type UiListener } from '../ui/listener.ts';
import { ensureStateDirectory, formatMode, secureSocket, SOCKET_MODE } from './permissions.ts';
import { buildStatus } from './status.ts';
import { registryOpHandlers } from '../registry/ops.ts';
import { configOpHandlers } from '../config/ops.ts';
import { specOpHandlers } from '../specs/ops.ts';
import { taskOpHandlers } from '../tasks/ops.ts';
import { waiverOpHandlers } from '../waivers/ops.ts';
import { sweepExpiredLeases } from '../tasks/leases.ts';
import { bareClones } from '../runner/clone.ts';
import { recoverRuns } from '../runner/cleanup.ts';
import {
  createRunPool,
  queueSubmittedTasks,
  recoverRuns as recoverRunRows,
  resumeNeedsApproval,
  type RunPool,
} from '../runner/queue.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { createLimiter } from '../publish/limiter.ts';
import { closeCancelledPullRequests, publishReviewOutcomes, resumePublishing, type PublishDeps } from '../publish/publish.ts';
import { reverifyStalePullRequests } from '../publish/reverify.ts';
import { pollCycle } from '../poller/cycle.ts';
import { landingWiringOf } from '../landing/landing.ts';
import { outsideOpHandlers } from '../poller/ops.ts';
import { runMergeQueue } from '../merge/queue.ts';
import { nonTaskOpHandlers } from '../nontask/ops.ts';
import { prReadHandlers } from '../nontask/reads.ts';
import { materializeUnfinished, withNonTaskHeads } from '../nontask/manage.ts';
import { writeNonTaskReports } from '../reports/pr.ts';
import { reportOpHandlers } from '../reports/ops.ts';
import { writeTaskReports } from '../reports/task.ts';
import { notifyNewDecisions } from '../notify/notify.ts';
import type { Notifier } from '../notify/send.ts';

export interface StartServiceOptions {
  /** Defaults to the layout resolved from `env`. */
  readonly layout?: StateLayout;
  /** Version reported by `nova status` and `--version`. */
  readonly version: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly settings?: Partial<ServiceSettings>;
  /**
   * Decision kinds this service serves. Defaults to the ones this build ships; a test passes
   * its own so a kind that only tests need is never reachable from a normal start.
   */
  readonly decisionKinds?: readonly DecisionKind[] | undefined;
  /**
   * Extra operations. A later feature registers its handlers here instead of touching the
   * transport; `service.status` is always present.
   */
  readonly handlers?: Record<string, ServiceHandler>;
  /**
   * Start the web UI on this port, as `nova serve` does. A start that does not ask for the UI
   * binds no TCP port at all, so a test service never fights another one for one.
   */
  readonly ui?: UiListenerRequest | undefined;
  /**
   * Milliseconds between the automatic re-checks of every registered repo. Defaults to a
   * minute, or to `NOVA_POLL_MS` in a test build.
   */
  readonly pollIntervalMs?: number | undefined;
  /**
   * The clock the cycle reads, so a lease expiry can be reached without waiting for it.
   * Defaults to the system clock.
   */
  readonly now?: (() => Date) | undefined;
  /**
   * How the owner is told that a new item waits for a decision. A start that names none sends
   * no desktop notification at all: `nova serve` supplies the one that runs `notify-send`, so a
   * service a test starts is silent, and `--no-notify` is honoured either way.
   */
  readonly notifier?: Notifier | undefined;
}

/** Where the UI listener is asked to bind; port 0 asks the system for a free one. */
export interface UiListenerRequest {
  readonly port: number;
}

export interface RunningService {
  readonly layout: StateLayout;
  readonly info: ServiceInfo;
  readonly db: DatabaseSync;
  readonly server: Server;
  readonly log: ServiceLogger;
  /** The web UI, when this start asked for one. */
  readonly ui: UiListener | undefined;
  /** Stops listening, closes the database, writes the log tail and releases the lock. */
  close(): Promise<void>;
}

export async function startService(options: StartServiceOptions): Promise<RunningService> {
  const layout = options.layout ?? resolveStateLayout({ env: options.env });
  const settings: ServiceSettings = { ...DEFAULT_SETTINGS, ...options.settings };

  ensureStateDirectory(layout.home);
  // Nothing else is written until the socket path is proven replaceable, so a refused start
  // leaves the state directory exactly as it found it.
  await assertSocketReplaceable(layout);

  const log = createServiceLogger(layout.logFile);
  let guard: InstanceGuard | undefined;
  let db: DatabaseSync | undefined;
  let server: Server | undefined;
  let ui: UiListener | undefined;
  let runs: RunPool | undefined;
  let bound = false;

  try {
    guard = claimInstance(layout);
    // Now that this process holds the lock, look at the path once more: another start may
    // have bound a socket in the window between the check above and the lock.
    await assertSocketReplaceable(layout);
    removeStaleSocket(layout.socket);

    db = openDatabase(layout.database);

    // Recovery, before anything is bound (A§13 row 2): no run is running at start, so every
    // folder under `runs/` is the remains of one a crash cut short, and the clones that exist
    // are told to forget the worktrees whose folders are gone.
    await recoverRunsAfterCrash(layout, log, options.env ?? process.env);

    // The rows a crash left are settled before anything is bound: a run still marked running
    // was cut short, and the task it was judging must be free for the next one.
    const env = options.env ?? process.env;
    const decisions: DecisionEnv = { blobs: createBlobStore(layout.blobs) };
    const readNow = options.now ?? ((): Date => new Date());
    const recovered = recoverRunRows(db, {
      env: decisions,
      now: readNow(),
      onProblem: (cause) => log.write({ level: 'error', event: 'run.recovery_failed', cause }),
    });
    for (const run of recovered.interrupted) {
      log.write({ level: 'warn', event: 'run.interrupted', run, cause: 'the service stopped during the run' });
    }
    for (const task of recovered.queued) log.write({ level: 'info', event: 'run.queued', task });

    // A challenge an earlier process issued is not usable here: what the owner was shown belongs
    // to the service that showed it, and the decision it would have committed never did.
    const expired = expireOpenChallenges(db, readNow());
    if (expired > 0) log.write({ level: 'info', event: 'decision.challenges_expired', challenges: expired });

    const info: ServiceInfo = {
      version: options.version,
      pid: process.pid,
      started_at: new Date().toISOString(),
      home: layout.home,
      socket: layout.socket,
      database: layout.database,
      log: layout.logFile,
      settings,
    };

    // One token store and one limiter for the whole process: a token is read once per account,
    // and the one-a-second rule is one budget whatever asks for a request (NFR-09.2).
    const accounts = new GitHubAccounts({ env });
    const limiter = createLimiter(options.now === undefined ? undefined : clockOf(options.now));
    const publish: PublishDeps = {
      db,
      layout,
      env,
      accounts,
      limiter,
      // The steps read an approved config version out of the state directory whenever they push,
      // open or settle a pull request, so they are handed the store this process owns rather
      // than opening one of their own per call.
      blobs: createBlobStore(layout.blobs),
      log,
      ...(options.now === undefined ? {} : { now: options.now }),
    };
    const pool = createRunPool({
      db,
      log,
      layout,
      blobs: createBlobStore(layout.blobs),
      env,
      parallel: settings.parallel,
      decisions,
      publish,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    runs = pool;
    const context: ServiceContext = { db, log, info, runs: pool, publish };
    const kinds = createDecisionKinds(options.decisionKinds ?? BUILT_IN_DECISION_KINDS);
    const ops = createOpRegistry({
      'service.status': (_request, ctx) => buildStatus(ctx.db, ctx.info),
      ...decisionHandlers(kinds),
      ...decisionListHandlers(),
      ...registryOpHandlers,
      ...configOpHandlers,
      ...passphraseHandlers(),
      ...specOpHandlers,
      ...taskOpHandlers,
      ...waiverOpHandlers(),
      ...outsideOpHandlers,
      ...auditOpHandlers,
      ...restoreOpHandlers,
      ...nonTaskOpHandlers(),
      ...prReadHandlers(),
      ...reportOpHandlers,
    });
    for (const [op, handler] of Object.entries(options.handlers ?? {})) ops.register(op, handler);

    server = createApiServer({ ops, context });
    await listen(server, layout.socket);
    bound = true;
    secureSocket(layout.socket);

    // The UI is bound after the socket and before the service says it is up, so a refused UI
    // port leaves no start behind.
    if (options.ui !== undefined) {
      ui = await startUiListener({ context, kinds, port: options.ui.port, allowedOrigins: settings.allowed_origins ?? [] });
    }

    log.write({
      level: 'info',
      event: 'service.started',
      pid: info.pid,
      version: info.version,
      home: layout.home,
      socket: layout.socket,
    });
    if (ui !== undefined) log.write({ level: 'info', event: 'ui.started', origin: ui.origin, port: ui.port });

    // Every registered repo is checked at start and then each poll cycle: a token that
    // stopped working, or a check an earlier build never ran, is in `nova status` and in the
    // decision list within one cycle, and its GitHub actions stay paused until then. Nothing
    // waits on a check, so an unreachable host cannot keep the service from answering; a stop
    // cancels the one running and waits for it before the database and the log close.
    //
    // A lease that ran out is put back on the same cycle, before the calls out: it is local
    // work, it needs no timer of its own, and it cannot outlive the cycle that runs it. A task
    // left in SUBMITTED with nothing to judge is given a run on the same cycle, which is how an
    // interrupted run is tried again.
    const store = db;
    const notifier = settings.notify ? options.notifier : undefined;
    const recheck = new AbortController();
    let sweep: Promise<void> = Promise.resolve();
    let inFlight = false;
    // The poll's own gate, per service: the branch walk leaves the socket open to clients, and a
    // poll still waiting on a remote must not be joined by the next cycle of this service.
    const pollGate: PollGate = { busy: false };
    const checkNow = (): Promise<void> => {
      // One sweep at a time: a cycle that arrives while a check is still running is skipped
      // rather than queued, so a slow host cannot pile checks up.
      if (inFlight || recheck.signal.aborted) return sweep;
      inFlight = true;
      sweep = cycleRepos(store, log, env, recheck.signal, readNow, decisions, pool, publish, pollGate, notifier).finally(() => {
        inFlight = false;
      });
      return sweep;
    };
    const timer = setInterval(() => {
      void checkNow();
    }, pollIntervalOf(options));
    sweep = checkNow();
    // The queue is worked after the socket answers, so a run never keeps a client from reaching
    // the service, and a restart finds the queue before the first worker takes anything.
    pool.start();

    const running: ServiceParts = {
      layout,
      db,
      server,
      log,
      guard,
      pid: info.pid,
      ui,
      runs: pool,
      recheck,
      sweep: () => sweep,
      halt: () => clearInterval(timer),
    };
    let closing: Promise<void> | undefined;

    return {
      layout,
      info,
      db,
      server,
      log,
      ui,
      close: () => (closing ??= stop(running)),
    };
  } catch (error) {
    if (runs !== undefined) await runs.stop().catch(() => undefined);
    if (ui !== undefined) await ui.close();
    if (server !== undefined) await closeServer(server);
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    // Only a socket this process bound may be removed: another service may own the path.
    if (bound) removeStaleSocket(layout.socket);
    log.close();
    guard?.release();
    throw toNovaError(error);
  }
}

/**
 * Removes what a crash left under `runs/` before anything is bound.
 *
 * A folder that cannot be removed is logged by name and the rest still goes; a start must not
 * depend on the state directory being pristine, and nothing here is a source of truth: an
 * evidence row is written only by a run that finished, so a folder with no run is debris.
 */
async function recoverRunsAfterCrash(
  layout: StateLayout,
  log: ServiceLogger,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    const removed = await recoverRuns({
      runsDir: layout.runs,
      live: new Set<string>(),
      clones: bareClones(layout.clones),
      env,
      onFailure: (run, cause) => {
        log.write({ level: 'error', event: 'run.recovery_failed', run, cause });
      },
      onGroupsEnded: (run, groups) => {
        log.write({ level: 'warn', event: 'run.check_stopped', run, groups: groups.length });
      },
    });
    for (const run of removed) log.write({ level: 'info', event: 'run.recovered', run });
  } catch (error) {
    log.write({
      level: 'error',
      event: 'run.recovery_failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The re-check interval: a minute, or `NOVA_POLL_MS` when this is a test build. */
function pollIntervalOf(options: StartServiceOptions): number {
  if (options.pollIntervalMs !== undefined && options.pollIntervalMs > 0) return options.pollIntervalMs;
  const env = options.env ?? process.env;
  if (env.NOVA_TEST === '1') {
    const raw = Number.parseInt((env.NOVA_POLL_MS ?? '').trim(), 10);
    if (Number.isFinite(raw) && raw >= 50) return raw;
  }
  return 60_000;
}

/**
 * One cycle: the local work first, then the calls out.
 *
 * An expired lease is put back where the claim took it from, and each task moved is logged; a
 * sweep that fails is reported and does not stop the access check that follows it.
 *
 * The branch walk and the reads that recognise a landing come before the stale check: a cycle
 * that verified first would re-queue a pull request that had just been merged, and turn the
 * status of its merged head pending again, which is what the reads of this cycle already answered.
 */
async function cycleRepos(
  db: DatabaseSync,
  log: ServiceLogger,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  now: () => Date,
  decisions: DecisionEnv,
  runs: RunPool,
  publish: PublishDeps,
  pollGate: PollGate,
  notifier: Notifier | undefined,
): Promise<void> {
  if (signal.aborted) return;
  sweepLeases(db, log, now());
  queueMissingRuns(db, log, now(), decisions, runs);
  resumeApprovedTasks(db, log, now(), decisions, runs);
  await closeCancelled(log, signal, publish);
  // The reads come before anything that acts on a pull request: recognising a landing is what
  // keeps a merged pull request from being queued to be verified again, and one whose read did
  // not answer stays untouched until a read answers (FR-608.1).
  await pollWatched(pollGate, log, signal, publish, now);
  await materialiseNonTasks(log, signal, publish);
  await reportsOfNonTasks(log, signal, publish);
  await reportsOfTasks(log, signal, publish);
  await retryPublishing(log, signal, publish);
  await publishReviews(log, signal, publish);
  await reverifyStale(log, signal, publish, runs, now);
  await mergeQueues(log, signal, publish);
  await recheckRepos(db, log, env, signal);
  await tellOwner(db, log, notifier, now, decisions, signal);
}

/**
 * Tells the owner, once, about every item that is new under "needs your decision".
 *
 * It runs after the access check, so a repository that this cycle found unreachable is part of
 * what the owner is told. A step that cannot read the list, or a notifier that fails, is a
 * cause in the log and in `nova status`; it never stops the cycle, and each send is bounded by
 * its own timeout, so a desktop that hangs costs this step no more than that.
 */
async function tellOwner(
  db: DatabaseSync,
  log: ServiceLogger,
  notifier: Notifier | undefined,
  now: () => Date,
  decisions: DecisionEnv,
  signal: AbortSignal,
): Promise<void> {
  if (notifier === undefined || signal.aborted) return;
  try {
    for (const told of await notifyNewDecisions({ db, notifier, now, env: decisions })) {
      if (told.result === 'sent') {
        log.write({ level: 'info', event: 'notify.sent', kind: told.kind, subject: told.subject });
        continue;
      }
      log.write({ level: 'warn', event: 'notify.failed', kind: told.kind, subject: told.subject, cause: told.cause });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({
      level: 'error',
      event: 'notify.failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Closes what an owner's cancel left open: the pull request of every cancelled task.
 *
 * The decision that cancelled a task cannot reach GitHub, so this is the step that does, once per
 * cycle. It is idempotent, it merges nothing, and a repository whose access is paused leaves its
 * pull request for the cycle that comes after the pause is lifted (FR-202.3, O8).
 */
async function closeCancelled(
  log: ServiceLogger,
  signal: AbortSignal,
  publish: PublishDeps,
): Promise<void> {
  if (signal.aborted) return;
  try {
    const closed = await closeCancelledPullRequests({ ...publish, signal, log });
    for (const entry of closed) {
      log.write({ level: entry.kind === 'closed' ? 'info' : 'warn', event: 'pr.cancel_close', task: entry.key, number: entry.number, kind: entry.kind, cause: entry.cause ?? '' });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'pr.cancel_close_failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Finishes the pull requests that belong to no task and were left short.
 *
 * A row is written before GitHub is asked, so a request that died, or a repo whose access was
 * paused, leaves a row with no number, no head, or nothing queued. This is the step that opens
 * it, records its head and gives it its first run; it is idempotent, so a row that is already
 * whole costs a local read and no request.
 */
async function materialiseNonTasks(log: ServiceLogger, signal: AbortSignal, publish: PublishDeps): Promise<void> {
  if (signal.aborted) return;
  try {
    for (const done of await materializeUnfinished({ ...publish, signal, log })) {
      log.write({ level: 'info', event: 'pr.materialised', pr: done });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'pr.materialise_failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Writes the report of every verified pull request that belongs to no task (FR-503.1).
 *
 * The report is local work: the tasks the pull request includes, their requirements and states,
 * and the commits no verification covers. It is written again when the verdict that stands or the
 * head it stands for has moved, so a reader always sees the change as it is now.
 */
async function reportsOfNonTasks(log: ServiceLogger, signal: AbortSignal, publish: PublishDeps): Promise<void> {
  if (signal.aborted) return;
  try {
    for (const pr of await writeNonTaskReports({ ...publish, signal, log })) {
      log.write({ level: 'info', event: 'pr.report', pr });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'pr.report_failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Writes the report of every task that completed or was blocked and owes one (FR-501.1).
 *
 * The report is local work built from the task's own records, so it costs a query per cycle and
 * the reads of the tasks that owe one. A task that already has its report is not read again, and
 * a report that could not be written is tried by the next cycle.
 */
async function reportsOfTasks(log: ServiceLogger, signal: AbortSignal, publish: PublishDeps): Promise<void> {
  if (signal.aborted) return;
  try {
    for (const key of await writeTaskReports({ ...publish, signal, log })) {
      log.write({ level: 'info', event: 'task.report', task: key });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'task.report_failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Tries the GitHub side of a pull request again, for one that never got it.
 *
 * A repository whose access was paused, a rate limit, a host that was down: the push, the pull
 * request or the status is late, not lost. The step is a local read until something is actually
 * missing, and posting is deduplicated, so a cycle with nothing to retry makes no request.
 */
async function retryPublishing(log: ServiceLogger, signal: AbortSignal, publish: PublishDeps): Promise<void> {
  if (signal.aborted) return;
  try {
    for (const outcome of await resumePublishing({ ...publish, signal, log })) {
      if (outcome.kind === 'published' || outcome.kind === 'status') {
        if (outcome.kind === 'status' && outcome.result.kind === 'failed') {
          log.write({ level: 'warn', event: 'pr.status_failed', cause: outcome.result.cause });
        }
        log.write({ level: 'info', event: 'pr.resumed', kind: outcome.kind });
        continue;
      }
      log.write({
        level: outcome.kind === 'paused' || outcome.kind === 'unauthenticated' ? 'info' : 'warn',
        event: 'pr.resume_failed',
        kind: outcome.kind,
        cause: 'cause' in outcome ? outcome.cause : '',
      });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'pr.resume_failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Posts what an owner's review decided, once per cycle.
 *
 * Accepting a change and asking for another one move the task without a run, so nothing else
 * would put the line the pull request carries afterwards on it: pending while the owner is
 * looking, green once they accept, red once they send it back (FR-410.2, C§8).
 */
async function publishReviews(log: ServiceLogger, signal: AbortSignal, publish: PublishDeps): Promise<void> {
  if (signal.aborted) return;
  try {
    for (const outcome of await publishReviewOutcomes({ ...publish, signal, log })) {
      if (outcome.kind !== 'status') {
        log.write({
          level: outcome.kind === 'paused' || outcome.kind === 'unauthenticated' ? 'info' : 'warn',
          event: 'pr.review_failed',
          kind: outcome.kind,
          cause: 'cause' in outcome ? outcome.cause : '',
        });
        continue;
      }
      if (outcome.result.kind === 'failed') {
        log.write({ level: 'warn', event: 'pr.status_failed', cause: outcome.result.cause });
      }
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'pr.review_failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Verifies again every pull request whose evidence no longer describes it.
 *
 * A target that moved, a head that moved and a spec or config version approved since the run all
 * make what a person sees out of date, and this is what brings it up to date: the status turns
 * pending with the reason in it, and the change is judged against the inputs that bind now
 * (FR-408.2, FR-604.1). A pull request that is anywhere else keeps its status, and one that
 * already has a run waiting is left alone, so no cycle starts a second run for the same change.
 */
async function reverifyStale(
  log: ServiceLogger,
  signal: AbortSignal,
  publish: PublishDeps,
  runs: RunPool,
  now: () => Date,
): Promise<void> {
  if (signal.aborted) return;
  try {
    const entries = await reverifyStalePullRequests({ ...publish, signal, log, now });
    for (const entry of entries) {
      log.write({
        level: entry.status === 'posted' || entry.status === 'unchanged' ? 'info' : 'warn',
        event: 'pr.reverify',
        task: entry.key ?? '',
        number: entry.number,
        cause: entry.cause,
        status: entry.status,
        status_cause: entry.status_cause ?? '',
      });
    }
    if (entries.some((entry) => entry.requeued)) runs.wake();
  } catch (error) {
    if (signal.aborted) return;
    log.write({
      level: 'error',
      event: 'pr.reverify_failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/** One service's poll in flight, so two cycles of it never walk the same repositories at once. */
interface PollGate {
  busy: boolean;
}

/**
 * Compares the watched branches with their remotes and reads every open pull request once.
 *
 * It is the one step that both notices work nobody in Nova did and keeps a pull request's status
 * current, so it runs after the local work and before the access check. One poll at a time, per
 * service: a cycle that fires while the last one is still waiting on a remote does nothing, so a
 * slow host cannot start a second walk of the same repositories.
 */
async function pollWatched(
  gate: PollGate,
  log: ServiceLogger,
  signal: AbortSignal,
  publish: PublishDeps,
  now: () => Date,
): Promise<void> {
  if (signal.aborted || gate.busy) return;
  gate.busy = true;
  try {
    const wiring = landingWiringOf(publish);
    const report = await pollCycle(
      { ...publish, signal, log, now },
      { seam: wiring.seam, observe: withNonTaskHeads({ ...publish, signal, log }, wiring.observe) },
    );
    for (const entry of report.outside) {
      log.write({
        level: 'warn',
        event: 'outside.found',
        branch: entry.branch,
        kind: entry.kind,
        commits: entry.commits,
        authors: entry.authors.join(', '),
        requirements: entry.touched.join(', '),
      });
    }
    for (const problem of report.problems) {
      log.write({ level: 'warn', event: 'poller.read_failed', repo: problem.repo, cause: problem.cause });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({
      level: 'error',
      event: 'poller.failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  } finally {
    gate.busy = false;
  }
}

/**
 * Merges what the queue may merge, one pull request per target.
 *
 * A pull request whose evidence went stale is re-verified by the step before this one and keeps
 * its place in line; a target the owner paused is left alone, and its verification goes on; a
 * merge GitHub refused is recorded and listed for the owner (FR-606, FR-607, FR-611).
 */
async function mergeQueues(log: ServiceLogger, signal: AbortSignal, publish: PublishDeps): Promise<void> {
  if (signal.aborted) return;
  try {
    for (const entry of await runMergeQueue({ ...publish, signal, log })) {
      log.write({
        level: entry.kind === 'refused' || entry.kind === 'failed' ? 'warn' : 'info',
        event: `merge.${entry.kind}`,
        number: entry.number,
        target: entry.target,
        sha: entry.sha ?? '',
        cause: entry.cause,
      });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({ level: 'error', event: 'merge.failed', cause: error instanceof Error ? error.message : String(error) });
  }
}

/** The limiter's clock, when the service was given one: a test's clock, not the wall's. */
function clockOf(now: () => Date): { now(): number; sleep(ms: number): Promise<void> } {
  return {
    now: () => now().getTime(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
  };
}

/**
 * Gives every task waiting in SUBMITTED a run, once per cycle.
 *
 * A run that could not reach its merge result returns its task to SUBMITTED and writes nothing,
 * so this is what tries it again — at the pace of the poll cycle, never in a tight loop.
 */
function queueMissingRuns(db: DatabaseSync, log: ServiceLogger, at: Date, decisions: DecisionEnv, runs: RunPool): void {
  try {
    const queued = queueSubmittedTasks(db, {
      env: decisions,
      now: at,
      onProblem: (cause) => log.write({ level: 'error', event: 'run.queue_failed', cause }),
    });
    for (const task of queued) log.write({ level: 'info', event: 'run.queued', task });
    if (queued.length > 0) runs.wake();
  } catch (error) {
    log.write({
      level: 'error',
      event: 'run.queue_failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Gives a task that waits in NEEDS_APPROVAL its run once an owner decision answered the failure.
 *
 * A waiver and an approved config version are the two answers to a failure only those gates
 * raised, and neither is a submission: without this the task would wait for an agent that has
 * nothing left to change. Only a decision newer than the run that failed resumes it, so a gate
 * that keeps failing is not re-run on every cycle.
 */
function resumeApprovedTasks(db: DatabaseSync, log: ServiceLogger, at: Date, decisions: DecisionEnv, runs: RunPool): void {
  try {
    const resumed = resumeNeedsApproval(db, {
      env: decisions,
      now: at,
      onProblem: (cause) => log.write({ level: 'error', event: 'run.resume_failed', cause }),
    });
    for (const task of resumed.resumed) log.write({ level: 'info', event: 'run.queued', task });
    if (resumed.resumed.length > 0) runs.wake();
  } catch (error) {
    log.write({
      level: 'error',
      event: 'run.resume_failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Returns every task whose lease ran out to its prior state, and says which it moved.
 *
 * A task the sweep cannot put back is named in the log and left as it is: the leases after it
 * are still returned, and the repair is the owner's.
 */
function sweepLeases(db: DatabaseSync, log: ServiceLogger, at: Date): void {
  try {
    for (const key of sweepExpiredLeases(db, {
      now: at,
      onProblem: (key, cause) => {
        log.write({ level: 'error', event: 'lease.sweep_failed', task: key, cause: cause.message });
      },
    })) {
      log.write({ level: 'info', event: 'lease.expired', task: key });
    }
  } catch (error) {
    log.write({
      level: 'error',
      event: 'lease.sweep_failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Checks every registered repo once, after the socket answers.
 *
 * Failures are logged and never thrown: a start must not depend on a host being reachable,
 * and the repo row already carries whatever went wrong.
 */
async function recheckRepos(
  db: DatabaseSync,
  log: ServiceLogger,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  try {
    const changed = await sweepAccess(
      db,
      { env, accounts: new GitHubAccounts({ env, signal }), signal },
      { actor: 'service', route: 'service' },
    );
    if (signal.aborted) return;
    for (const repo of changed) {
      log.write({
        level: repo.access === 'ok' ? 'info' : 'warn',
        event: 'repo.access_checked',
        repo: repo.id,
        access: repo.access,
        cause: repo.access_cause,
      });
    }
  } catch (error) {
    if (signal.aborted) return;
    log.write({
      level: 'error',
      event: 'repo.access_failed',
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Starts the service, keeps it in the foreground, and returns the process exit code. */
export async function runService(options: StartServiceOptions & { onStart?: (service: RunningService) => void }): Promise<number> {
  const service = await startService(options);
  options.onStart?.(service);
  const code = await waitForStopSignal();
  await service.close();
  return code;
}

interface ServiceParts {
  readonly layout: StateLayout;
  readonly db: DatabaseSync;
  readonly server: Server;
  readonly log: ServiceLogger;
  readonly guard: InstanceGuard;
  readonly pid: number;
  readonly ui: UiListener | undefined;
  /** The workers judging queued runs; stopping them settles what they were doing. */
  readonly runs: RunPool;
  /** Cancels the re-check that runs after a start. */
  readonly recheck: AbortController;
  /** Settles when that re-check has stopped, whatever it was doing. */
  readonly sweep: () => Promise<void>;
  /** Stops the cycle that starts the next re-check. */
  readonly halt: () => void;
}

async function stop(parts: ServiceParts): Promise<void> {
  if (parts.ui !== undefined) await parts.ui.close();
  if (parts.server.listening) await closeServer(parts.server);

  // A re-check may still be running. Stop the cycle, cancel the check and wait for it before
  // the database and the log close, so the cycle writes nothing afterwards and none of its
  // calls outlives it. A check that a request started still ends at its own timeout.
  parts.halt();
  parts.recheck.abort();
  // A run in progress is cancelled here rather than left to the next start: its check groups
  // are killed, its task returns to SUBMITTED and its run goes back to the queue, with no
  // evidence written for a judgement that never finished.
  await parts.runs.stop();
  await parts.sweep();

  try {
    parts.db.close();
  } catch {
    // Already closed.
  }

  parts.log.write({ level: 'info', event: 'service.stopped', pid: parts.pid });
  parts.log.close();
  removeStaleSocket(parts.layout.socket);
  parts.guard.release();
}

export function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening);
      if (error.code === 'EADDRINUSE') {
        reject(
          serviceError(
            `The API socket ${socketPath} is in use by another process.`,
            'Stop the other service before starting this one.',
          ),
        );
        return;
      }
      reject(
        refusedError(
          `Cannot bind the API socket ${socketPath}: ${error.message}`,
          'Check that the state directory is writable and that its path is short enough for a socket.',
        ),
      );
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    // The path is bound inside this call. It must be born 0600: another start looking at it
    // before it is tightened would refuse it as a socket other users could have reached.
    const umask = process.umask(0o777 & ~SOCKET_MODE);
    try {
      server.listen({ path: socketPath });
    } finally {
      process.umask(umask);
    }
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/**
 * Refuses a start the socket path itself prohibits.
 *
 * A live listener means another service (exit 5). A path nobody listens on is debris: it is
 * replaceable only when it carries the socket mode, because a looser path may have let
 * another user talk to the service that left it behind.
 */
async function assertSocketReplaceable(layout: StateLayout): Promise<void> {
  const inspection = await inspectSocket(layout.socket);

  switch (inspection.state) {
    case 'absent':
      return;
    case 'live':
      throw alreadyRunningError(layout);
    case 'blocked':
      throw refusedError(
        `The API socket path ${layout.socket} cannot be bound: ${inspection.cause}.`,
        `Remove it and start the service again: rm -rf ${layout.socket}`,
      );
    case 'stale':
      if (inspection.mode !== SOCKET_MODE) {
        throw refusedError(
          `The API socket ${layout.socket} has mode ${formatMode(inspection.mode)} and nobody answers on it; nova needs ${formatMode(SOCKET_MODE)}.`,
          `Run "chmod 600 ${layout.socket}" and start again, or remove it if no service is running: rm -f ${layout.socket}`,
        );
      }
  }
}

/** Clears a socket path nobody listens on; the caller already proved it replaceable. */
function removeStaleSocket(socketPath: string): void {
  try {
    if (existsSync(socketPath)) unlinkSync(socketPath);
  } catch {
    // Already gone, or owned by someone else.
  }
}

function waitForStopSignal(): Promise<number> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
      resolve(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}
