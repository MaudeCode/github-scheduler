import { formatLocal } from "./cron";
import type { WorkflowJob, WorkflowRun } from "./github";
import type { AttemptRow, AttemptState, OccurrenceRow, ScheduleRow, Store, TokenRow } from "./store";
import { compareVersions, parseVersion } from "./validation";

/** Server-owned presentation state. The UI renders these fields and makes no status decisions. */
export type Tone = "ok" | "pending" | "warn" | "error" | "neutral";

const DISPATCH: Record<AttemptState, { label: string; tone: Tone }> = {
  pending: { label: "Sending", tone: "pending" },
  accepted: { label: "Accepted", tone: "ok" },
  rejected: { label: "Rejected", tone: "error" },
  rate_limited: { label: "Rate limited", tone: "warn" },
  not_sent: { label: "Not sent", tone: "warn" },
  unknown: { label: "Unknown, needs review", tone: "error" },
  abandoned: { label: "Not dispatched", tone: "neutral" },
};

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

function attemptView(a: AttemptRow) {
  return {
    id: a.id,
    dispatch: { state: a.state, ...DISPATCH[a.state], httpStatus: a.httpStatus, error: a.error },
    createdAt: iso(a.createdAt),
    finishedAt: iso(a.finishedAt),
    request: a.request,
    run: a.runId === null ? null : { id: a.runId, url: a.htmlUrl, apiUrl: a.runUrl },
    workflow: a.runId === null ? null : workflowView(a),
    needsReview: a.state === "unknown",
  };
}

/** The one status table for GitHub runs, jobs and steps. */
export function workflowBadge(status: string, conclusion: string | null): { label: string; tone: Tone } {
  const done = status === "completed";
  const tone: Tone = !done ? "pending" : conclusion === "success" ? "ok" : conclusion === "skipped" || conclusion === "neutral" ? "neutral" : "error";
  // A finished run is named by how it ended ("Success", "Timed out"); one still going by where it is ("In progress").
  const words = (done ? (conclusion ?? "unknown") : status).replace(/_/g, " ");
  return { label: words.charAt(0).toUpperCase() + words.slice(1), tone };
}

function workflowView(a: AttemptRow) {
  if (a.workflowStatus === null) return { status: null, conclusion: null, label: "Not checked yet", tone: "pending" as Tone, checkedAt: iso(a.workflowCheckedAt) };
  return { status: a.workflowStatus, conclusion: a.workflowConclusion, ...workflowBadge(a.workflowStatus, a.workflowConclusion), checkedAt: iso(a.workflowCheckedAt) };
}

/** A GitHub run as the API shows it. `active` says whether it can still change, so a page knows to keep following it. */
export function runView(r: WorkflowRun, repository: string) {
  return {
    id: r.id,
    repository,
    workflow: r.name,
    title: r.title,
    event: r.event,
    branch: r.headBranch,
    sha: r.headSha,
    attempt: r.attempt,
    status: r.status,
    conclusion: r.conclusion,
    badge: workflowBadge(r.status, r.conclusion),
    active: r.status !== "completed",
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    htmlUrl: r.htmlUrl,
  };
}

/** The version a tag-last release run is for, from its title `Release <tag>`; null for any other run. */
export function releaseRunTag(r: WorkflowRun): string | null {
  const tag = r.title?.match(/^Release (\S+)$/)?.[1];
  return tag && parseVersion(tag) ? tag : null;
}

/**
 * A tag-last release under way: the newest release run for a version after `latest`, running or failed. One that
 * succeeded is not an attempt, since its tag exists and is the latest release. `runs` are newest first.
 */
export function releaseAttempt(runs: WorkflowRun[], latest: string | null, repository: string) {
  const after = (tag: string) => !latest || compareVersions(parseVersion(tag)!, parseVersion(latest)!) > 0;
  const run = runs.find((r) => releaseRunTag(r) !== null && after(releaseRunTag(r)!));
  if (!run || run.conclusion === "success") return null;
  const tag = releaseRunTag(run)!;
  const running = run.status !== "completed";
  return {
    tag,
    state: running ? ("running" as const) : ("failed" as const),
    badge: running ? { label: `Releasing ${tag}`, tone: "pending" as Tone } : { label: `${tag} failed`, tone: "error" as Tone },
    run: runView(run, repository),
  };
}

export function jobView(j: WorkflowJob) {
  return { ...j, badge: workflowBadge(j.status, j.conclusion), steps: j.steps.map((s) => ({ ...s, badge: workflowBadge(s.status, s.conclusion) })) };
}

export const OUTCOMES = ["attention", "pending", "ok"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type AttemptView = ReturnType<typeof attemptView>;

function occurrenceView(o: OccurrenceRow, attempts: AttemptRow[]) {
  const views = attempts.map(attemptView);
  const latest = views.at(-1) ?? null;
  const summary =
    o.status === "skipped"
      ? { label: "Skipped", tone: "neutral" as Tone }
      : o.status === "missed"
        ? { label: "Missed: could not dispatch within 30 minutes", tone: "error" as Tone }
        : latest
          ? { label: latest.dispatch.label, tone: latest.dispatch.tone }
          : { label: "Queued", tone: "pending" as Tone };
  // How a dispatch turned out, in the three ways a person filters by: it needs attention, it is still going, or it is fine.
  const tones = [summary.tone, latest?.workflow?.tone];
  const outcome: Outcome = tones.includes("error") || tones.includes("warn") ? "attention" : tones.includes("pending") ? "pending" : "ok";
  return {
    id: o.id,
    scheduleId: o.scheduleId,
    scheduleName: o.scheduleName,
    repository: o.repository,
    outcome,
    trigger: o.kind,
    scheduledAt: iso(o.scheduledAt),
    status: o.status,
    retryAt: iso(o.retryAt),
    summary,
    latestAttempt: latest,
    attempts: views,
  };
}

export type OccurrenceView = ReturnType<typeof occurrenceView>;

export function occurrenceViews(store: Store, rows: OccurrenceRow[]): OccurrenceView[] {
  const attempts = store.attemptsFor(rows.map((o) => o.id));
  return rows.map((o) => occurrenceView(o, attempts.filter((a) => a.occurrenceId === o.id)));
}

export function scheduleView(store: Store, s: ScheduleRow) {
  const [last] = occurrenceViews(store, store.listOccurrences({ scheduleIds: [s.id], limit: 1 }));
  return {
    id: s.id,
    name: s.name,
    repository: s.repository,
    workflow: s.workflow,
    ref: s.ref,
    inputs: s.inputs,
    cron: s.cron,
    timezone: s.timezone,
    enabled: s.enabled,
    state: s.enabled ? { label: "Active", tone: "ok" as Tone } : { label: "Paused", tone: "neutral" as Tone },
    nextRunAt: iso(s.nextRunAt),
    nextRunLocal: s.nextRunAt === null ? null : formatLocal(s.nextRunAt, s.timezone),
    lastOccurrence: last ?? null,
    createdByToken: s.createdByToken,
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
  };
}

export function tokenView(t: TokenRow) {
  return { id: t.id, name: t.name, permissions: t.permissions, repositories: t.repositories, limits: t.limits, createdAt: iso(t.createdAt), lastUsedAt: iso(t.lastUsedAt) };
}
