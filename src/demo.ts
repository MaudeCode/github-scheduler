import type { App } from "./app";
import { nextOccurrence, parseCron } from "./cron";
import { DEMO_REPOSITORIES, type FakeGitHub } from "./fake-github";
import { randomBytes } from "node:crypto";
import { runView } from "./projection";
import { NO_PERMISSIONS, type Permissions, type TokenLimits } from "./store";
import { nextReleases, suggestRelease } from "./validation";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The demo world's side of the database, for a database with no schedules yet: schedules with a dispatch history,
 * and the Releases list. Together with `FakeGitHub.demo()` it gives every page each state it has to draw:
 * - Schedules: one daily, one hourly, one weekly, and one paused.
 * - History: dispatches that succeeded, one whose workflow failed, one running now, one GitHub rejected, one whose
 *   outcome is unknown and waits for review, and a skipped occurrence.
 * - Releases: six of the seven demo repositories, one of them releasing tag last, one with an automatic patch release,
 *   two that deploy to staging and production, and one whose view was saved three hours ago and can't be read again.
 * - Tokens: three, with narrow, release and read-only reach; one of them created a schedule.
 * - Webhook: set up, its last delivery a job starting moments ago, with three of the events it needs missing in the App
 *   until five minutes in. Its first catch-up finds the one delivery that failed since the last.
 */
export async function seedDemo({ store, source }: Pick<App, "store" | "source">, fake: FakeGitHub, now: number): Promise<void> {
  const [api, web, mobile, site, , cli, worker] = DEMO_REPOSITORIES as [string, string, string, string, string, string, string];
  if ((await store.listSchedules()).length) {
    // Each start is a new fake GitHub, which what was saved from the last one does not stand for.
    await saveStale();
    // The database outlives the fake GitHub, which starts empty of what it was asked to run before. The runs the
    // history points at are put back, so a link from History still opens its run after a restart.
    for (const a of await store.attemptsWithRuns()) {
      const { repository, workflow, ref } = a.request;
      fake.restoreRun({ id: a.runId!, repository, workflow, event: "workflow_dispatch", ref, inputs: a.request.inputs, status: "completed", conclusion: a.workflowConclusion ?? "success", createdAt: a.createdAt });
    }
    return;
  }
  for (const r of [api, web, mobile, site, cli, worker]) await store.addReleaseRepository(r, now);
  await store.setPatchAfterDays(mobile, 80); // an app whose TestFlight builds expire after 90 days

  // Tokens with different reach. Their secrets are random and kept nowhere, so they show on the Tokens page but sign nothing in.
  const token = async (name: string, permissions: Partial<Permissions>, repositories: string[] | null, limits: TokenLimits, usedAgo: number | null) => {
    const token = await store.insertToken({ name, permissions: { ...NO_PERMISSIONS, ...permissions }, repositories, limits }, randomBytes(32).toString("hex"), now - 9 * DAY);
    if (usedAgo !== null) await store.touchToken(token, now - usedAgo, 0);
    return token.id;
  };
  const bot = await token("nightly-bot", { read: "own", create: true, edit: "own", pause: "own", trigger: "own" }, [api, web], { minIntervalMinutes: 30, maxSchedules: 5 }, 12 * MINUTE);
  await token("release-agent", { runs: true, release: true }, [api, web, mobile], {}, 2 * DAY);
  await token("dashboard", { read: "all", runs: true }, null, {}, null);

  const schedule = (name: string, repository: string, workflow: string, cron: string, inputs: Record<string, string> = {}, createdBy: number | null = null) =>
    store.insertSchedule({ name, repository, workflow, ref: "main", inputs, cron, timezone: "UTC" }, now, nextOccurrence(parseCron(cron), "UTC", now), now, createdBy);

  /** One past occurrence and what became of it. A conclusion means GitHub accepted the dispatch and the run ended that way; null means it is still running. */
  const dispatch = async (id: number, ago: number, outcome: "success" | "failure" | null | "rejected" | "unknown" | "skipped", kind: "scheduled" | "manual" = "scheduled") => {
    const at = now - ago;
    if (outcome === "skipped") return void await store.insertOccurrence(id, kind, at, "skipped", at);
    const claim = (await store.beginAttempt((await store.insertOccurrence(id, kind, at, "claimed", at))!, at))!;
    if (outcome === "rejected") return store.finishAttempt(claim.attemptId, { state: "rejected", httpStatus: 422, error: "Workflow does not have 'workflow_dispatch' trigger" }, at);
    if (outcome === "unknown") return store.finishAttempt(claim.attemptId, { state: "unknown", error: "Dispatch request timed out; GitHub may have created a run" }, at);
    const { repository, workflow } = claim.request;
    const run = fake.addRun({ repository, workflow, event: "workflow_dispatch", ref: "main", status: outcome ? "completed" : "in_progress", conclusion: outcome, createdAt: at });
    const path = `${repository}/actions/runs/${run.id}`;
    await store.finishAttempt(claim.attemptId, { state: "accepted", httpStatus: 200, runId: run.id, runUrl: `${fake.url}/repos/${path}`, htmlUrl: `${fake.htmlBase ?? fake.url}/${path}` }, at);
    await store.recordWorkflowStatus(claim.attemptId, outcome ? "completed" : "in_progress", outcome, at);
  };

  const secret = randomBytes(32).toString("base64url");
  await store.setWebhookSecret(secret, now - 9 * DAY);
  await store.recordDelivery("workflow_job", web, now - 20_000);
  const seen = fake.deliveries.findLast((d) => d.status === 204 && d.event === "workflow_run")!;
  await store.recordCatchUp(secret, { at: now - 15 * MINUTE, error: null, failed: 0, everything: null, seen: `${new Date(seen.at).toISOString()} ${seen.guid}`, reachedAt: now - 15 * MINUTE });

  const nightly = await schedule("API nightly", api, "nightly.yml", "0 3 * * *", { suite: "full" });
  for (const [days, outcome] of [[1, "success"], [2, "failure"], [3, "success"], [4, "skipped"], [5, "success"]] as const) await dispatch(nightly, days * DAY - 9 * HOUR, outcome);

  const smoke = await schedule("Web smoke test", web, "nightly.yml", "15 * * * *", {}, bot);
  await dispatch(smoke, 20_000, null, "manual");
  for (const [hours, outcome] of [[1, "success"], [2, "unknown"], [3, "success"], [4, "success"]] as const) await dispatch(smoke, hours * HOUR, outcome);

  await dispatch(await schedule("Mobile weekly build", mobile, "ci.yml", "0 9 * * 1"), 6 * DAY, "rejected");

  const paused = await schedule("Site link check", site, "nightly.yml", "30 6 * * *");
  await dispatch(paused, 10 * DAY, "success");
  await store.setEnabled(paused, false, now, null, now);
  await saveStale();

  /** The release view of the repository GitHub no longer answers for, from when it still did. */
  async function saveStale() {
    const [checkedAt, releasedAt, tag] = [now - 3 * HOUR, now - 6 * DAY, "v2.3.0"];
    const htmlUrl = `${fake.htmlBase ?? fake.url}/${worker}`;
    const { sha, message } = fake.head(worker);
    const id = fake.runs.find((r) => r.repository === worker && r.ref === tag)?.id ?? 0;
    const run = { id, name: "Release", title: `Release on ${tag}`, event: "push", url: "", htmlUrl: `${htmlUrl}/actions/runs/${id}`, status: "completed", conclusion: "success", createdAt: releasedAt, updatedAt: releasedAt + 3 * MINUTE, headBranch: tag, headSha: sha, attempt: 1 };
    const view = {
      repository: worker, checkedAt: new Date(checkedAt).toISOString(), mode: "tag", rebuild: null, attempt: null, htmlUrl, defaultBranch: "main",
      head: { sha, message, committedAt: new Date(releasedAt).toISOString(), url: `${htmlUrl}/commit/${sha}` },
      latest: { tag, url: `${htmlUrl}/releases/tag/${tag}`, releasedAt: new Date(releasedAt).toISOString() },
      unreleased: 0, commits: [], compareUrl: `${htmlUrl}/compare/${tag}...${sha}`, next: nextReleases(tag), suggested: suggestRelease(tag, []),
      runs: [runView(run, worker)], public: null, deployment: null,
    };
    await store.remember(source, "release", worker, view, { active: false, outdated: false });
  }
}
