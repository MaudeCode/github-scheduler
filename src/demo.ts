import { nextOccurrence, parseCron } from "./cron";
import { DEMO_REPOSITORIES, type FakeGitHub } from "./fake-github";
import { randomBytes } from "node:crypto";
import { NO_PERMISSIONS, type Permissions, type Store, type TokenLimits } from "./store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The demo world's side of the database, for a database with no schedules yet: schedules with a dispatch history,
 * and the Releases list. Together with `FakeGitHub.demo()` it gives every page each state it has to draw:
 * - Schedules: one daily, one hourly, one weekly, and one paused.
 * - History: dispatches that succeeded, one whose workflow failed, one running now, one GitHub rejected, one whose
 *   outcome is unknown and waits for review, and a skipped occurrence.
 * - Releases: five of the six demo repositories, one of them releasing tag last, one with an automatic patch release and
 *   two that deploy to staging and production.
 * - Tokens: three, with narrow, release and read-only reach; one of them created a schedule.
 * - Webhook: set up, its last delivery a job starting moments ago, with three of the events it needs missing in the App.
 */
export function seedDemo(store: Store, fake: FakeGitHub, now: number): void {
  if (store.listSchedules().length) {
    // The database outlives the fake GitHub, which starts empty of what it was asked to run before. The runs the
    // history points at are put back, so a link from History still opens its run after a restart.
    for (const a of store.attemptsWithRuns()) {
      const { repository, workflow, ref } = a.request;
      fake.restoreRun({ id: a.runId!, repository, workflow, event: "workflow_dispatch", ref, inputs: a.request.inputs, status: "completed", conclusion: a.workflowConclusion ?? "success", createdAt: a.createdAt });
    }
    return;
  }
  const [api, web, mobile, site, , cli] = DEMO_REPOSITORIES as [string, string, string, string, string, string];
  for (const r of [api, web, mobile, site, cli]) store.addReleaseRepository(r, now);
  store.setPatchAfterDays(mobile, 80); // an app whose TestFlight builds expire after 90 days

  // Tokens with different reach. Their secrets are random and kept nowhere, so they show on the Tokens page but sign nothing in.
  const token = (name: string, permissions: Partial<Permissions>, repositories: string[] | null, limits: TokenLimits, usedAgo: number | null) => {
    const { id } = store.insertToken({ name, permissions: { ...NO_PERMISSIONS, ...permissions }, repositories, limits }, randomBytes(32).toString("hex"), now - 9 * DAY);
    if (usedAgo !== null) store.touchToken(id, now - usedAgo, 0);
    return id;
  };
  const bot = token("nightly-bot", { read: "own", create: true, edit: "own", pause: "own", trigger: "own" }, [api, web], { minIntervalMinutes: 30, maxSchedules: 5 }, 12 * MINUTE);
  token("release-agent", { runs: true, release: true }, [api, web, mobile], {}, 2 * DAY);
  token("dashboard", { read: "all", runs: true }, null, {}, null);

  const schedule = (name: string, repository: string, workflow: string, cron: string, inputs: Record<string, string> = {}, createdBy: number | null = null) =>
    store.insertSchedule({ name, repository, workflow, ref: "main", inputs, cron, timezone: "UTC" }, now, nextOccurrence(parseCron(cron), "UTC", now), now, createdBy);

  /** One past occurrence and what became of it. A conclusion means GitHub accepted the dispatch and the run ended that way; null means it is still running. */
  const dispatch = (id: number, ago: number, outcome: "success" | "failure" | null | "rejected" | "unknown" | "skipped", kind: "scheduled" | "manual" = "scheduled") => {
    const at = now - ago;
    if (outcome === "skipped") return void store.insertOccurrence(id, kind, at, "skipped", at);
    const claim = store.beginAttempt(store.insertOccurrence(id, kind, at, "claimed", at)!, at)!;
    if (outcome === "rejected") return store.finishAttempt(claim.attemptId, { state: "rejected", httpStatus: 422, error: "Workflow does not have 'workflow_dispatch' trigger" }, at);
    if (outcome === "unknown") return store.finishAttempt(claim.attemptId, { state: "unknown", error: "Dispatch request timed out; GitHub may have created a run" }, at);
    const { repository, workflow } = claim.request;
    const run = fake.addRun({ repository, workflow, event: "workflow_dispatch", ref: "main", status: outcome ? "completed" : "in_progress", conclusion: outcome, createdAt: at });
    const path = `${repository}/actions/runs/${run.id}`;
    store.finishAttempt(claim.attemptId, { state: "accepted", httpStatus: 200, runId: run.id, runUrl: `${fake.url}/repos/${path}`, htmlUrl: `${fake.htmlBase ?? fake.url}/${path}` }, at);
    store.recordWorkflowStatus(claim.attemptId, outcome ? "completed" : "in_progress", outcome, at);
  };

  store.setWebhookSecret(randomBytes(32).toString("base64url"), now - 9 * DAY);
  store.recordDelivery("workflow_job", web, now - 20_000);

  const nightly = schedule("API nightly", api, "nightly.yml", "0 3 * * *", { suite: "full" });
  for (const [days, outcome] of [[1, "success"], [2, "failure"], [3, "success"], [4, "skipped"], [5, "success"]] as const) dispatch(nightly, days * DAY - 9 * HOUR, outcome);

  const smoke = schedule("Web smoke test", web, "nightly.yml", "15 * * * *", {}, bot);
  dispatch(smoke, 20_000, null, "manual");
  for (const [hours, outcome] of [[1, "success"], [2, "unknown"], [3, "success"], [4, "success"]] as const) dispatch(smoke, hours * HOUR, outcome);

  dispatch(schedule("Mobile weekly build", mobile, "ci.yml", "0 9 * * 1"), 6 * DAY, "rejected");

  const paused = schedule("Site link check", site, "nightly.yml", "30 6 * * *");
  dispatch(paused, 10 * DAY, "success");
  store.setEnabled(paused, false, now, null, now);
}
