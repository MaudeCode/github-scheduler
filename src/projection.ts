import { formatLocal } from "./cron";
import type { WorkflowJob, WorkflowRun } from "./github";
import type { AttemptRow, AttemptState, CatchUp, OccurrenceRow, ScheduleRow, Store, TokenRow, WebhookRow } from "./store";
import { FULL_SHA, compareVersions, parseVersion } from "./validation";

/** Server-owned presentation state. The UI renders these fields and makes no status decisions. */
export type Tone = "ok" | "pending" | "warn" | "error" | "neutral";

const DISPATCH: Record<AttemptState, { label: string; tone: Tone }> = {
  pending: { label: "Sending", tone: "pending" },
  accepted: { label: "Accepted", tone: "ok" },
  rejected: { label: "Rejected", tone: "error" },
  rate_limited: { label: "Rate limited", tone: "warn" },
  not_sent: { label: "Not sent", tone: "warn" },
  unknown: { label: "Needs review", tone: "error" },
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

/** What follows `<name> ` in a run's title; null for a run titled otherwise. */
const titledSubject = (r: WorkflowRun, name: string) => (r.title?.startsWith(`${name} `) ? r.title.slice(name.length + 1) : null);

/** The version a run is for when its title is exactly `<name> <tag>`; null for any other run. */
function titledVersion(r: WorkflowRun, name: string): string | null {
  const tag = titledSubject(r, name);
  return tag && parseVersion(tag) ? tag : null;
}

/** The version a tag-last release run is for, from its title `Release <tag>`; null for any other run. */
export const releaseRunTag = (r: WorkflowRun) => titledVersion(r, "Release");
export const rebuildRunTag = (r: WorkflowRun) => titledVersion(r, "Rebuild");

/** The version a TestFlight Public run makes public, from its title `TestFlight Public <tag>`; null for any other run. */
export const promotionRunTag = (r: WorkflowRun) => titledVersion(r, "TestFlight Public");

/**
 * How making `tag` public went: its newest TestFlight Public run, queued, running, succeeded or failed (a cancelled
 * run included, so it is offered again). Null when it has none. `runs` are newest first.
 */
export function promotionView(runs: WorkflowRun[], tag: string, repository: string) {
  const run = runs.find((r) => promotionRunTag(r) === tag);
  if (!run) return null;
  const state = run.status === "completed" ? (run.conclusion === "success" ? "succeeded" : "failed") : run.status === "in_progress" ? "running" : "queued";
  return { tag, state: state as "queued" | "running" | "succeeded" | "failed", run: runView(run, repository) };
}

/** What a deployment's run title starts with, which is also the name of the job that deploys. */
export const DEPLOY_JOBS = { staging: "Deploy Staging", production: "Promote Production" } as const;
export type Environment = keyof typeof DEPLOY_JOBS;

/** The commit a run deploys to `environment`, from its title `Deploy Staging <sha>` or `Promote Production <sha>`; null for any other run. */
export function deployedRunSha(r: WorkflowRun, environment: Environment): string | null {
  const sha = titledSubject(r, DEPLOY_JOBS[environment]);
  return sha && FULL_SHA.test(sha) ? sha : null;
}

/** Whether a run was started by Vercel announcing a deployment, of whichever project and environment. */
export const announced = (r: WorkflowRun) => r.event === "repository_dispatch";

/** One environment: the commit it runs, its newest deployment run, and how that run went. `deployed` says whether a successful one deployed anything. */
export function environmentView(workflow: string | null, deployedSha: string | null, latest: { run: WorkflowRun; sha: string; deployed: boolean } | null, repository: string) {
  let badge = { label: "No deployment yet", tone: "neutral" as Tone };
  if (latest?.run.conclusion === "success" && !latest.deployed) badge = { label: "Nothing deployed", tone: "neutral" };
  else if (latest) {
    badge = workflowBadge(latest.run.status, latest.run.conclusion);
    // Shown beside the commit that runs there, so a run of another commit says whose it is.
    if (latest.sha !== deployedSha) badge.label = `${latest.sha.slice(0, 7)} ${badge.label.toLowerCase()}`;
  }
  return { workflow, deployedSha, latestRun: latest && runView(latest.run, repository), badge };
}

/** How long a release run that succeeded is given for its tag to show in GitHub's tag list. */
const RELEASE_SETTLE_MS = 2 * 60_000;

/**
 * A tag-last release under way: the newest release run for a version after `latest`, running or failed. One that
 * succeeded is not an attempt once its tag is the latest release. Just after it succeeds the tag list may not hold the
 * tag yet; for that moment it is still the release in progress, so a page following it keeps looking and does not
 * settle on the release before. `runs` are newest first.
 */
export function releaseAttempt(runs: WorkflowRun[], latest: string | null, repository: string, now: number) {
  const after = (tag: string) => !latest || compareVersions(parseVersion(tag)!, parseVersion(latest)!) > 0;
  const run = runs.find((r) => releaseRunTag(r) !== null && after(releaseRunTag(r)!));
  if (!run) return null;
  const succeeded = run.conclusion === "success";
  if (succeeded && now - run.updatedAt > RELEASE_SETTLE_MS) return null;
  const tag = releaseRunTag(run)!;
  const running = succeeded || run.status !== "completed";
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

export async function occurrenceViews(store: Store, rows: OccurrenceRow[]): Promise<OccurrenceView[]> {
  const attempts = await store.attemptsFor(rows.map((o) => o.id));
  const byOccurrence = Map.groupBy(attempts, (a) => a.occurrenceId);
  return rows.map((o) => occurrenceView(o, byOccurrence.get(o.id) ?? []));
}

export async function scheduleViews(store: Store, rows: ScheduleRow[]) {
  const latest = new Map<number, OccurrenceView>();
  // Bound the parameters in attemptsFor, using the same maximum as a history page.
  for (let i = 0; i < rows.length; i += 500) {
    const occurrences = await store.latestOccurrences(rows.slice(i, i + 500).map((s) => s.id));
    for (const view of await occurrenceViews(store, occurrences)) latest.set(view.scheduleId, view);
  }
  return rows.map((s) => projectSchedule(s, latest.get(s.id) ?? null));
}

export async function scheduleView(store: Store, s: ScheduleRow) {
  return (await scheduleViews(store, [s]))[0]!;
}

function projectSchedule(s: ScheduleRow, last: OccurrenceView | null) {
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
    lastOccurrence: last,
    createdByToken: s.createdByToken,
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
  };
}

export function tokenView(t: TokenRow) {
  return { id: t.id, name: t.name, permissions: t.permissions, repositories: t.repositories, limits: t.limits, createdAt: iso(t.createdAt), lastUsedAt: iso(t.lastUsedAt) };
}

/** The App's events whose deliveries refresh saved answers and open pages: GitHub's key for each, its name in the App's settings, and what is late without it. */
const WEBHOOK_EVENTS = [
  { event: "workflow_run", name: "Workflow runs", late: "New and finished runs show late" },
  { event: "workflow_job", name: "Workflow jobs", late: "A run's jobs show late" },
  { event: "push", name: "Pushes", late: "New commits and version tags can show late" },
  { event: "create", name: "Branch or tag creation", late: "New version tags can show late" },
  { event: "delete", name: "Branch or tag deletion", late: "Deleted version tags can show late" },
];

/** Each of those events, on or missing in the App as GitHub describes it. */
export function webhookEventsView(app: { events: string[]; settingsUrl: string }) {
  const events = WEBHOOK_EVENTS.map(({ event, name, late }) =>
    app.events.includes(event) ? { name, badge: { label: "On", tone: "ok" as Tone }, late: null } : { name, badge: { label: "Missing", tone: "warn" as Tone }, late },
  );
  return { events, settingsUrl: app.settingsUrl };
}

/** What this process knows of the webhook beyond what is stored: whether it has caught up since it started, and whether the App sends every event, null before GitHub was asked. */
export type WebhookCheck = { caughtUp: boolean; everyEvent: boolean | null };

const WEBHOOK_BADGES = {
  off: { label: "Off", tone: "neutral" },
  unheard: { label: "No delivery yet", tone: "pending" },
  failed: { label: "Catch-up failed", tone: "warn" },
  catchingUp: { label: "Catching up", tone: "pending" },
  incomplete: { label: "Events missing", tone: "warn" },
  working: { label: "Working", tone: "ok" },
} satisfies Record<string, { label: string; tone: Tone }>;

/** Whether deliveries can be relied on to tell of every change, and why not. */
function webhookState(w: WebhookRow | null, { caughtUp, everyEvent }: WebhookCheck): keyof typeof WEBHOOK_BADGES {
  if (!w) return "off";
  if (w.deliveredAt === null) return "unheard";
  if (w.catchUp?.error) return "failed";
  if (!w.catchUp || !caughtUp) return "catchingUp";
  return everyEvent ? "working" : "incomplete";
}

export const webhookWorks = (w: WebhookRow | null, check: WebhookCheck) => webhookState(w, check) === "working";

/** What a catch-up found, in a sentence. */
function catchUpFound({ error, failed, everything }: CatchUp): string {
  if (error) return error;
  if (everything === "first") return "First catch-up. Every repository was read again.";
  if (everything === "gap") return "GitHub's list did not reach back far enough. Every repository was read again.";
  if (!failed) return "Nothing missed";
  const missed = `${failed} failed ${failed === 1 ? "delivery" : "deliveries"}.`;
  return everything ? `${missed} Every repository was read again.` : `${missed} What ${failed === 1 ? "it was" : "they were"} about was read again.`;
}

/** The webhook as its page shows it: whether it is working, its last delivery, and its last catch-up. */
export function webhookView(w: WebhookRow | null, check: WebhookCheck) {
  const state = webhookState(w, check);
  return {
    badge: WEBHOOK_BADGES[state],
    working: state === "working",
    events: WEBHOOK_EVENTS.map((e) => e.name),
    secret: w?.secret ?? null,
    createdAt: iso(w?.createdAt ?? null),
    delivery: w?.deliveredAt ? { at: iso(w.deliveredAt), event: w.event, repository: w.repository } : null,
    catchUp: w?.catchUp ? { at: iso(w.catchUp.at), found: catchUpFound(w.catchUp) } : null,
  };
}
