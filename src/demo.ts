import { nextOccurrence, parseCron } from "./cron";
import { DEMO_REPOSITORIES, type FakeGitHub } from "./fake-github";
import type { Store } from "./store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The demo world's side of the database, for a database with no schedules yet: schedules with a dispatch history,
 * and the Releases list. Together with `FakeGitHub.demo()` it gives every page each state it has to draw:
 * - Schedules: one daily, one hourly, one weekly, and one paused.
 * - History: dispatches that succeeded, one whose workflow failed, one running now, one GitHub rejected, one whose
 *   outcome is unknown and waits for review, and a skipped occurrence.
 * - Releases: four of the five demo repositories.
 */
export function seedDemo(store: Store, fake: FakeGitHub, now: number): void {
  if (store.listSchedules().length) return;
  const [api, web, mobile, site] = DEMO_REPOSITORIES as [string, string, string, string];
  for (const r of [api, web, mobile, site]) store.addReleaseRepository(r, now);

  const schedule = (name: string, repository: string, workflow: string, cron: string, inputs: Record<string, string> = {}) =>
    store.insertSchedule({ name, repository, workflow, ref: "main", inputs, cron, timezone: "UTC" }, now, nextOccurrence(parseCron(cron), "UTC", now), now, null);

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
    store.finishAttempt(claim.attemptId, { state: "accepted", httpStatus: 200, runId: run.id, runUrl: `${fake.url}/repos/${path}`, htmlUrl: `${fake.url}/${path}` }, at);
    store.recordWorkflowStatus(claim.attemptId, outcome ? "completed" : "in_progress", outcome, at);
  };

  const nightly = schedule("API nightly", api, "nightly.yml", "0 3 * * *", { suite: "full" });
  for (const [days, outcome] of [[1, "success"], [2, "failure"], [3, "success"], [4, "skipped"], [5, "success"]] as const) dispatch(nightly, days * DAY - 9 * HOUR, outcome);

  const smoke = schedule("Web smoke test", web, "nightly.yml", "15 * * * *");
  dispatch(smoke, 20_000, null, "manual");
  for (const [hours, outcome] of [[1, "success"], [2, "unknown"], [3, "success"], [4, "success"]] as const) dispatch(smoke, hours * HOUR, outcome);

  dispatch(schedule("Mobile weekly build", mobile, "ci.yml", "0 9 * * 1"), 6 * DAY, "rejected");

  const paused = schedule("Site link check", site, "nightly.yml", "30 6 * * *");
  dispatch(paused, 10 * DAY, "success");
  store.setEnabled(paused, false, now, null, now);
}
