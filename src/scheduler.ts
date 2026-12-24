import { nextOccurrence, occurrences, parseCron } from "./cron";
import { DatabaseUnavailable } from "./database";
import { GitHubError, type GitHubClient, type WorkflowRun } from "./github";
import type { Logger } from "./log";
import type { AttemptOutcome, AttemptRow, ClaimedAttempt, DeploymentRow, ScheduleFields, Store } from "./store";

const MINUTE = 60_000;
/** A missed occurrence still runs if it is at most this late. */
export const CATCH_UP_MS = 30 * MINUTE;
// ponytail: recovery only looks back 7 days and records at most 50 skipped occurrences per pass;
// older gaps are logged as a count. Widen if multi-week outages need a full audit trail.
const LOOKBACK_MS = 7 * 24 * 60 * MINUTE;
const SKIP_RECORD_LIMIT = 50;
/** Reconciliation of unlinked attempts: candidate run window and polling bounds. */
const RECONCILE_SKEW_MS = MINUTE;
const RECONCILE_WINDOW_MS = 10 * MINUTE;
const RECONCILE_INTERVAL_MS = MINUTE;
const RECONCILE_MAX_CHECKS = 10;
/** Workflow status polling bounds for known runs. */
const POLL_INTERVAL_MS = MINUTE;
const POLL_MAX_AGE_MS = 48 * 60 * MINUTE;
const BATCH = 20;

export type TriggerResult = { occurrenceId: number } | { retryAfterMs: number } | "not_found" | "conflict";

/**
 * Owns schedule timing decisions and the single dispatch path. Scheduled ticks and manual
 * triggers both claim an occurrence and persist the attempt intent in one transaction,
 * then call `send`.
 */
export class Scheduler {
  /** What became of dispatches while the database was away, and when. The next tick that reaches it records them. */
  private readonly unrecorded = new Map<number, { outcome: AttemptOutcome; at: number }>();

  constructor(
    private store: Store,
    private github: GitHubClient,
    private now: () => number,
    private log: Logger,
  ) {}

  private next(s: Pick<ScheduleFields, "cron" | "timezone">, after: number): number | null {
    return nextOccurrence(parseCron(s.cron), s.timezone, after);
  }

  create(fields: ScheduleFields, createdByTokenId: number | null): Promise<number> {
    const now = this.now();
    return this.store.insertSchedule(fields, now, this.next(fields, now), now, createdByTokenId);
  }

  /** Edits keep pending timing unless the cron or time zone changes; then timing restarts from now. */
  update(id: number, fields: ScheduleFields): Promise<boolean> {
    const now = this.now();
    return this.store.locked(async () => {
      const current = await this.store.getSchedule(id);
      if (!current) return false;
      const retimed = current.cron !== fields.cron || current.timezone !== fields.timezone;
      const cursor = retimed ? now : current.cursorAt;
      await this.store.updateSchedule(id, fields, cursor, current.enabled ? this.next(fields, cursor) : null, now);
      return true;
    });
  }

  pause(id: number): Promise<boolean> {
    const now = this.now();
    return this.store.locked(async () => {
      const s = await this.store.getSchedule(id);
      if (!s) return false;
      await this.store.setEnabled(id, false, s.cursorAt, null, now);
      return true;
    });
  }

  /** Resuming never catches up on occurrences from the paused period. */
  resume(id: number): Promise<boolean> {
    const now = this.now();
    return this.store.locked(async () => {
      const s = await this.store.getSchedule(id);
      if (!s) return false;
      if (!s.enabled) {
        await this.store.skipClaimedScheduled(id);
        await this.store.setEnabled(id, true, now, this.next(s, now), now);
      }
      return true;
    });
  }

  delete(id: number): Promise<boolean> {
    return this.store.deleteSchedule(id);
  }

  /** `cooldownMs` is the shortest time since the schedule's latest manual occurrence that this trigger accepts. */
  async trigger(id: number, cooldownMs = 0): Promise<TriggerResult> {
    const now = this.now();
    const claim = await this.store.locked(async () => {
      if (!(await this.store.getSchedule(id))) return "not_found" as const;
      const retryAfterMs = ((await this.store.latestManualAt(id)) ?? -Infinity) + cooldownMs - now;
      if (cooldownMs > 0 && retryAfterMs > 0) return { retryAfterMs };
      const occurrence = await this.store.insertOccurrence(id, "manual", now, "claimed", now);
      return occurrence === null ? ("conflict" as const) : this.store.beginAttempt(occurrence, now);
    });
    if (claim === "not_found" || claim === "conflict" || claim === null) return claim ?? "conflict";
    if ("retryAfterMs" in claim) return claim;
    await this.send(claim);
    return { occurrenceId: claim.occurrenceId };
  }

  async dispatchDue(): Promise<void> {
    // ponytail: a claim whose commit went unanswered as the database went away was not sent, and shows as pending until this process ends and it becomes unknown.
    for (const [id, { outcome, at }] of this.unrecorded) {
      await this.finish(id, outcome, at);
      this.unrecorded.delete(id);
    }
    const now = this.now();
    const claimed: ClaimedAttempt[] = [];
    for (const id of await this.store.enabledScheduleIds(now)) {
      try {
        const claim = await this.advance(id, now);
        if (claim) claimed.push(claim);
      } catch (err) {
        this.log.error("Schedule tick failed", { scheduleId: id, error: err });
      }
    }
    for (const occurrence of await this.store.retryableOccurrences(now)) {
      if (now - occurrence.scheduledAt > CATCH_UP_MS) {
        await this.store.markMissed(occurrence.id);
        this.log.warn("Occurrence missed: no dispatch possible within the catch-up window", { occurrenceId: occurrence.id });
        continue;
      }
      const claim = await this.store.beginAttempt(occurrence.id, now);
      if (claim) claimed.push(claim);
    }
    await Promise.all(claimed.map((c) => this.send(c)));
  }

  async maintain(): Promise<void> {
    await this.reconcileUnlinked();
    await this.pollRuns();
  }

  /**
   * Move one schedule's cursor to `now`. The most recent due occurrence is claimed when it is
   * within the catch-up window; every other due occurrence is recorded as skipped.
   */
  private advance(id: number, now: number): Promise<ClaimedAttempt | null> {
    return this.store.locked(async () => {
      const s = await this.store.getSchedule(id);
      if (!s?.enabled || s.cursorAt >= now || (s.nextRunAt !== null && s.nextRunAt > now)) return null;
      const cron = parseCron(s.cron);
      const due: number[] = [];
      let total = 0;
      for (const t of occurrences(cron, s.timezone, Math.max(s.cursorAt, now - LOOKBACK_MS), now)) {
        total++;
        due.push(t);
        if (due.length > SKIP_RECORD_LIMIT + 1) due.shift();
      }
      let claim: ClaimedAttempt | null = null;
      const latest = due.at(-1);
      if (latest !== undefined && now - latest <= CATCH_UP_MS) {
        due.pop();
        total--;
        const occurrence = await this.store.insertOccurrence(id, "scheduled", latest, "claimed", now);
        if (occurrence !== null) claim = await this.store.beginAttempt(occurrence, now);
      }
      await this.store.skipOccurrences(id, due, total, now);
      if (total > 0) {
        this.log.warn("Skipped missed occurrences", {
          scheduleId: id,
          count: total,
          recorded: due.length,
          newest: new Date(due.at(-1) ?? s.cursorAt).toISOString(),
        });
      }
      // With nothing due, the cursor and next run stand as they are: evaluating from the older cursor finds the same
      // occurrences, and a tick that changed nothing writes nothing, so open pages are not told to reload.
      if (latest !== undefined || s.nextRunAt === null) await this.store.advanceCursor(id, now, nextOccurrence(cron, s.timezone, now));
      return claim;
    });
  }

  private async send(claim: ClaimedAttempt): Promise<void> {
    let outcome: AttemptOutcome;
    try {
      outcome = await this.github.dispatch(claim.request);
    } catch (err) {
      outcome = { state: "unknown", error: `Dispatch failed unexpectedly: ${(err as Error).message}` };
    }
    const at = this.now();
    try {
      await this.finish(claim.attemptId, outcome, at);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.unrecorded.set(claim.attemptId, { outcome, at });
      this.log.error("Recording a dispatch attempt failed, and is tried again", { attemptId: claim.attemptId, error: err, reason: err.reason });
    }
    this.log.info("Dispatch attempt finished", {
      attemptId: claim.attemptId,
      occurrenceId: claim.occurrenceId,
      repository: claim.request.repository,
      workflow: claim.request.workflow,
      state: outcome.state,
      httpStatus: outcome.httpStatus ?? null,
      runId: outcome.runId ?? null,
      error: outcome.error ?? null,
    });
  }

  private async finish(attemptId: number, outcome: AttemptOutcome, at: number): Promise<void> {
    if (await this.store.finishAttempt(attemptId, outcome, at)) return;
    this.log.warn("Dispatch outcome not recorded: the attempt is no longer pending", { attemptId, state: outcome.state, runId: outcome.runId ?? null });
  }

  private async reconcileUnlinked(): Promise<void> {
    const now = this.now();
    for (const attempt of await this.store.unlinkedAttempts(now, RECONCILE_INTERVAL_MS, RECONCILE_MAX_CHECKS, BATCH)) {
      if (!(await this.store.leads())) return;
      // A rate limit says nothing about this attempt or the next: stop, and spend none of their checks.
      if ((await this.reconcile(attempt)) === "rate_limited") return;
    }
  }

  /**
   * Look for the GitHub run an unlinked attempt created. Links it only when exactly one
   * unlinked workflow_dispatch run fits the attempt's time window; otherwise the attempt stays
   * as it is for the operator. Never dispatches.
   */
  async reconcile(attempt: AttemptRow): Promise<boolean | "rate_limited"> {
    const now = this.now();
    let runs;
    try {
      runs = await this.github.listDispatchRuns(attempt.request.repository, attempt.request.workflow, attempt.createdAt - RECONCILE_SKEW_MS);
    } catch (err) {
      this.log.warn("Reconciliation lookup failed", { attemptId: attempt.id, error: err });
      // Only a lookup GitHub answered counts against the attempt's limited checks.
      if (err instanceof GitHubError && err.retryAt !== undefined) return "rate_limited";
      await this.store.recordReconcile(attempt.id, now);
      return false;
    }
    const linked = await this.store.linkedRunIds();
    const ref = attempt.request.ref.replace(/^refs\/(heads|tags)\//, "");
    const candidates = runs.filter(
      (r) =>
        !linked.has(r.id) &&
        r.headBranch === ref &&
        r.createdAt >= attempt.createdAt - RECONCILE_SKEW_MS &&
        r.createdAt <= attempt.createdAt + RECONCILE_WINDOW_MS,
    );
    const run = candidates.length === 1 ? candidates[0]! : undefined;
    const linkedRun = await this.store.recordReconcile(attempt.id, now, run && { id: run.id, url: run.url, htmlUrl: run.htmlUrl });
    this.log.info("Reconciled dispatch attempt", { attemptId: attempt.id, candidates: candidates.length, runId: linkedRun ? run!.id : null });
    return linkedRun;
  }

  private async pollRuns(): Promise<void> {
    const now = this.now();
    for (const attempt of await this.store.runsToPoll(now, POLL_INTERVAL_MS, POLL_MAX_AGE_MS, BATCH)) {
      if (!(await this.checkRun(attempt, true))) return;
    }
    for (const deployment of await this.store.deploymentsToPoll(now, POLL_INTERVAL_MS, POLL_MAX_AGE_MS, RECONCILE_MAX_CHECKS, BATCH)) {
      if (!(await this.checkDeployment(deployment, true))) return;
    }
  }

  checkRun(attempt: AttemptRow, polled = false): Promise<boolean> {
    return this.check(attempt.request.repository, attempt.runId!, polled, { attemptId: attempt.id }, (run) =>
      this.store.recordWorkflowStatus(attempt.id, run?.status ?? null, run?.conclusion ?? null, this.now()),
    );
  }

  checkDeployment(d: DeploymentRow, polled = false): Promise<boolean> {
    return this.check(d.repository, d.runId ?? (() => this.findDeployment(d)), polled, { deploymentId: d.id }, (run) => this.store.recordDeploymentStatus(d, run, this.now()));
  }

  /** The run of a deployment whose start GitHub did not name one for: the first dispatched since with its title, unless another start has it. */
  private async findDeployment(d: DeploymentRow): Promise<WorkflowRun | null> {
    const runs = await this.github.listDispatchRuns(d.repository, d.workflow, d.createdAt - RECONCILE_SKEW_MS);
    for (const run of runs.filter((r) => r.title === d.title && r.id > d.afterRun).sort((a, b) => a.id - b.id)) {
      if (!(await this.store.openDeployment(d.repository, run.id))) return run;
    }
    return null;
  }

  /**
   * Only GitHub's current run status can complete a workflow. Null records a check that found none. False stops a batch,
   * on throttling or when polling is no longer this copy's: what it then read is older than what the next one records.
   */
  private async check(repository: string, target: number | (() => Promise<WorkflowRun | null>), polled: boolean, subject: Record<string, number>, record: (run: WorkflowRun | null) => Promise<void>): Promise<boolean> {
    const stands = async () => !polled || (await this.store.leads());
    const keep = (run: WorkflowRun | null) => this.store.locked(async () => (await stands()) && (await record(run), true));
    if (!(await stands())) return false;
    let run;
    try {
      run = typeof target === "number" ? await this.github.getRun(repository, target) : await target();
    } catch (err) {
      const kept = await keep(null);
      this.log.warn("Workflow status check failed", { ...subject, error: err });
      return kept && !(err instanceof GitHubError && err.retryAt !== undefined);
    }
    return keep(run);
  }
}
