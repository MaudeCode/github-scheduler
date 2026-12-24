import { afterEach, expect, test } from "bun:test";
import { seedDemo } from "../src/demo";
import { MINUTE, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const runs = (query = "", headers?: Record<string, string>) => h.call("GET", `/api/runs?repository=${REPOS[0]}${query}`, undefined, headers);

test("the demo run can recover after an outage but an upstream refusal forbids reuse", async () => {
  h = await harness({ demo: true });
  const run = h.fake.runs.find(r => r.ref === "retry-demo")!;
  const read = () => h.call("GET", `/api/runs/${run.id}?repository=${run.repository}`);
  expect((await read()).status).toBe(200);
  const failed = await read();
  expect(failed.status).toBe(502);
  expect(failed.body.error).toContain("Run temporarily unavailable");
  expect((await read()).status).toBe(200);
  run.reads = [{ kind: "status", status: 403, body: { message: "Access denied" } }];
  expect((await read()).body.retryable).toBe(false);
});

test("a cold runs list and detail share one read-only token per installation", async () => {
  h = await harness({ repositories: [...REPOS, "other-org/tools"] });
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  const [list, detail] = await Promise.all([
    h.call("GET", "/api/runs"),
    h.call("GET", `/api/runs/${run.id}?repository=${REPOS[0]}`),
  ]);
  expect([list.status, list.body.unavailable, detail.status]).toEqual([200, [], 200]);
  expect(h.fake.tokenRequests.filter((t) => t.permissions.actions).sort((a, b) => a.installation - b.installation)).toEqual([
    { installation: 1000, permissions: { actions: "read" } },
    { installation: 1001, permissions: { actions: "read" } },
  ]);
});

test("concurrent run readers share each upstream page and a later reader sees new data", async () => {
  h = await harness();
  h.fake.pageSize = 1;
  const repository = REPOS[0];
  const run = h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  const detail = () => h.call("GET", `/api/runs/${run.id}?repository=${repository}`);
  const [a, b, c, d, empty] = await Promise.all([runs(), runs(), detail(), detail(), runs("&branch=other")]);
  expect(a.body.runs).toHaveLength(1);
  expect(b.body).toEqual(a.body);
  expect(empty.body.runs).toEqual([]);
  expect(c.body.jobs).toHaveLength(2);
  expect(d.body).toEqual(c.body);
  const calls = (suffix: string) => h.fake.requests.filter((r) => r === `GET /repos/${repository}/actions/runs${suffix}`).length;
  expect([calls(""), calls(`/${run.id}`), calls(`/${run.id}/jobs`)]).toEqual([2, 1, 2]);
  h.fake.completeRun(run.id, "success");
  expect((await detail()).body.run.active).toBe(false);
});

test("a broad runs refresh stays within GitHub's concurrent request limit", async () => {
  const repositories = Array.from({ length: 16 }, (_, i) => `example-org/repo-${i}`);
  h = await harness({ repositories });
  h.fake.concurrencyLimit = 8;
  h.fake.latencyMs = 15;
  for (const repository of repositories) {
    h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  }
  const list = await h.call("GET", "/api/runs");
  expect([list.status, list.body.unavailable, list.body.runs?.length]).toEqual([200, [], repositories.length]);
});

test("runs of every workflow and event are listed newest first, and filter by workflow, branch and event", async () => {
  h = await harness();
  h.fake.setWorkflows(REPOS[0], [{ name: "CI", path: ".github/workflows/ci.yml" }, { name: "Release", path: ".github/workflows/release.yml" }]);
  const ci = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "failure", createdAt: h.clock.t });
  h.clock.advance(MINUTE);
  const release = h.fake.addRun({ repository: REPOS[0], workflow: "release.yml", event: "push", ref: "v1.2.0", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "queued", conclusion: null, createdAt: h.clock.t });
  const s = await h.createSchedule({ workflow: "ci.yml" });
  h.clock.advance(MINUTE);
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const all = await runs();
  expect(all.status).toBe(200);
  expect(all.body.runs.map((r: { id: number }) => r.id)).toEqual([h.fake.runs.at(-1)!.id, release.id, ci.id]);
  expect(all.body.runs[1]).toMatchObject({ workflow: "Release", event: "push", branch: "v1.2.0", active: true, badge: { label: "In progress", tone: "pending" } });
  expect(all.body.runs[2]).toMatchObject({ active: false, badge: { label: "Failure", tone: "error" } });

  const ids = async (query: string) => (await runs(query)).body.runs.map((r: { id: number }) => r.id);
  expect(await ids("&branch=v1.2.0&event=push")).toEqual([release.id]);
  expect(await ids("&workflow=ci.yml&event=push")).toEqual([ci.id]);
  expect(await ids("&limit=1")).toHaveLength(1);
});

test("a run shows its jobs and steps, and a finished job's log is read through GitHub's redirect without the token", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  const jobId = run.id * 10 + 1;

  const live = await h.call("GET", `/api/runs/${run.id}?repository=${REPOS[0]}`);
  expect(live.status).toBe(200);
  expect(live.body.run).toMatchObject({ id: run.id, active: true });
  const [job] = live.body.jobs;
  expect(job).toMatchObject({ id: jobId, name: "build", badge: { tone: "pending" } });
  expect(job.steps.map((s: { name: string; badge: { label: string } }) => [s.name, s.badge.label])).toEqual([
    ["Set up job", "Success"],
    ["Run", "In progress"],
    ["Complete job", "Queued"],
  ]);
  // GitHub has no log for a job still running.
  const early = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect([early.status, early.body.error]).toEqual([409, "The log is available once the job completes"]);

  h.fake.completeRun(run.id, "failure");
  h.fake.jobLogs.set(jobId, "step output\nboom\n");
  const done = await h.call("GET", `/api/runs/${run.id}?repository=${REPOS[0]}`);
  expect(done.body.jobs[0].steps[1].badge).toEqual({ label: "Failure", tone: "error" });
  // The fake's log storage refuses a request carrying Authorization, as the token must not leave for another host.
  const log = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect([log.status, log.headers.get("content-type"), log.text]).toEqual([200, "text/plain; charset=utf-8", "step output\nboom\n"]);

  // A long log keeps its end, where a failure is, and says so.
  h.fake.jobLogs.set(jobId, `${"x".repeat(600 * 1024)}the failure\n`);
  const long = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect(long.text.startsWith("[The last 512 KB of the log]\n")).toBe(true);
  expect(long.text.endsWith("the failure\n")).toBe(true);
  expect(long.text.length).toBe("[The last 512 KB of the log]\n".length + 512 * 1024);

  expect((await h.call("GET", `/api/runs/424242?repository=${REPOS[0]}`)).status).toBe(404);
  expect((await h.call("GET", `/api/jobs/424241/log?repository=${REPOS[0]}`)).status).toBe(404);
});

test("API tokens need the runs permission and stay inside their repositories", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  const issue = async (name: string, permissions: object) => {
    const res = await h.call("POST", "/api/tokens", { name, permissions, repositories: [REPOS[0]] });
    return { authorization: `Bearer ${res.body.secret}` };
  };
  const none = await issue("none", { read: "all" });
  const reader = await issue("reader", { runs: true });
  for (const path of [`/api/runs?repository=${REPOS[0]}`, `/api/runs/${run.id}?repository=${REPOS[0]}`, `/api/jobs/${run.id * 10 + 1}/log?repository=${REPOS[0]}`]) {
    const denied = await h.call("GET", path, undefined, none);
    expect([path, denied.status, denied.body.error]).toEqual([path, 403, "This token needs the runs permission"]);
  }
  expect((await runs("", reader)).status).toBe(200);
  for (const path of [`/api/runs?repository=${REPOS[1]}`, `/api/runs/${run.id}?repository=${REPOS[1]}`, `/api/jobs/${run.id * 10 + 1}/log?repository=${REPOS[1]}`]) {
    expect([path, (await h.call("GET", path, undefined, reader)).status]).toEqual([path, 404]);
  }
  expect((await h.call("GET", `/api/runs/${run.id}?repository=${REPOS[1]}`)).status).toBe(200);
});

test("at most four job logs download at once; the next request is told to retry", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  const log = () => h.call("GET", `/api/jobs/${run.id * 10 + 1}/log?repository=${REPOS[0]}`);
  h.fake.holdLogs = true;
  const held = Array.from({ length: 4 }, log);
  while (h.fake.requests.filter((r) => r.startsWith("GET /_logs/")).length < 4) await Bun.sleep(5);
  const refused = await log();
  expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "5"]);
  // The held downloads time out and free their places.
  expect((await Promise.all(held)).map((r) => r.status)).toEqual([502, 502, 502, 502]);
  h.fake.holdLogs = false;
  expect((await log()).status).toBe(200);
});

test("with no repository, the newest runs of every reachable repository are listed, reusing each repository's answer for a minute", async () => {
  h = await harness();
  const older = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  h.clock.advance(MINUTE);
  const newer = h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "failure", createdAt: h.clock.t });
  const all = await h.call("GET", "/api/runs");
  expect(all.body.runs.map((r: { id: number; repository: string }) => [r.id, r.repository])).toEqual([[newer.id, REPOS[1]], [older.id, REPOS[0]]]);
  expect(all.body.unavailable).toEqual([]);

  // Nothing is running, so within the minute GitHub is not asked again; after it, a new run shows.
  const asked = h.fake.requests.length;
  await h.call("GET", "/api/runs");
  expect(h.fake.requests).toHaveLength(asked);
  const latest = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  h.clock.advance(MINUTE);
  expect((await h.call("GET", "/api/runs")).body.runs[0].id).toBe(latest.id);
  // A repository with a run in progress is read again within seconds, so the run can be followed.
  h.clock.advance(10_000);
  h.fake.completeRun(latest.id);
  expect((await h.call("GET", "/api/runs")).body.runs[0].active).toBe(false);

  // A token sees only its repositories.
  const secret = (await h.call("POST", "/api/tokens", { name: "one", permissions: { runs: true }, repositories: [REPOS[1]] })).body.secret;
  const scoped = await h.call("GET", "/api/runs", undefined, { authorization: `Bearer ${secret}` });
  expect(scoped.body.runs.map((r: { repository: string }) => r.repository)).toEqual([REPOS[1]]);
});

test("the demo's history still opens its runs after a restart, when the fake GitHub has forgotten what it ran", async () => {
  h = await harness({ demo: true });
  const linked = async () => (await h.app.store.attemptsWithRuns()).map((a) => [a.request.repository, a.runId!] as const);
  const before = await linked();
  expect(before.length).toBeGreaterThan(5);
  // A new process: the same database, and a fake GitHub that holds only what it is seeded with.
  h.fake.runs.length = 0;
  await seedDemo(h.app, h.fake, h.clock.t);
  for (const [repository, runId] of before) {
    expect([runId, (await h.call("GET", `/api/runs/${runId}?repository=${repository}`)).status]).toEqual([runId, 200]);
  }
  // A run started after the restart does not take one of their numbers.
  const [schedule] = (await h.call("GET", "/api/schedules")).body.schedules;
  const triggered = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  expect(before.map(([, id]) => id)).not.toContain(triggered.body.occurrence.latestAttempt.run.id);
});
