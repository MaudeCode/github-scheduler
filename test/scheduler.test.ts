import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { GitHubClient } from "../src/github";
import { MINUTE, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

describe("dispatch", () => {
  test("scheduled and manual triggers share one dispatch path and expose run and workflow status separately", async () => {
    h = await harness({ start: "2026-11-02T02:55:00Z" });
    const api = await h.createSchedule({ name: "API nightly", repository: REPOS[0], inputs: { suite: "full", shards: 4 } });
    const web = await h.createSchedule({ name: "Web build", repository: REPOS[1], workflow: "build.yaml", ref: "release/1.2", cron: "0 0 1 1 *" });

    h.clock.set("2026-11-02T03:00:05Z");
    await h.tick();
    const manual = await h.call("POST", `/api/schedules/${web.id}/trigger`);
    expect(manual.status).toBe(201);

    expect(h.fake.dispatchRequests).toEqual([
      { repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: { suite: "full", shards: 4 } },
      { repository: REPOS[1], workflow: "build.yaml", ref: "release/1.2", inputs: {} },
    ]);
    const [scheduled] = await h.history(api.id);
    const [run1, run2] = h.fake.runs;
    expect(scheduled).toMatchObject({
      trigger: "scheduled",
      scheduledAt: "2026-11-02T03:00:00.000Z",
      summary: { label: "Accepted" },
      latestAttempt: { dispatch: { state: "accepted" }, run: { id: run1!.id, url: `${h.fake.url}/${REPOS[0]}/actions/runs/${run1!.id}` } },
    });
    expect(manual.body.occurrence).toMatchObject({ trigger: "manual", latestAttempt: { dispatch: { state: "accepted" }, run: { id: run2!.id } } });

    h.fake.completeRun(run1!.id, "failure");
    h.clock.advance(MINUTE + 1000);
    await h.tick();
    const [after] = await h.history(api.id);
    expect(after.latestAttempt.dispatch.state).toBe("accepted");
    expect(after.latestAttempt.workflow).toMatchObject({ status: "completed", conclusion: "failure", label: "Failure" });
  });
});

test("an idle tick excludes future schedules and claims a run at its exact boundary", async () => {
  h = await harness({ start: "2026-11-02T02:59:59Z" });
  const due = await h.createSchedule();
  for (let i = 0; i < 20; i++) await h.createSchedule({ name: `Later ${i}`, cron: "0 4 * * *" });
  const store = h.app.store;
  await h.tick(); // saves the counts of the GitHub requests made so far
  const before = await h.writes();
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([]);
  await h.tick();
  expect(await h.writes()).toBe(before);

  h.clock.advance(1_000);
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([due.id]);
  await h.tick();
  expect(h.fake.dispatchRequests).toHaveLength(1);
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([]);

  // Repair a missing due time without replaying the occurrence.
  await store.advanceCursor(due.id, h.clock.t, null);
  h.clock.advance(1_000);
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([due.id]);
  await h.tick();
  expect((await store.getSchedule(due.id))?.nextRunAt).toBe(Date.parse("2026-11-03T03:00:00Z"));
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("a held workflow poll cannot delay or duplicate the next scheduled dispatch", async () => {
  h = await harness({ start: "2026-11-02T02:59:55Z" });
  const schedule = await h.createSchedule();
  const manual = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  const runId = manual.body.occurrence.latestAttempt.run.id;
  const path = `/repos/${REPOS[0]}/actions/runs/${runId}`;
  const hold = h.fake.holdNext(path);
  const polling = h.tick();
  try {
    await hold.captured;
    h.clock.advance(5_000);
    await h.tick();
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(2);
    expect(h.fake.requests.filter((r) => r === "GET " + path)).toHaveLength(1);
    expect((await h.history(schedule.id)).map((o) => o.trigger)).toEqual(["scheduled", "manual"]);
  } finally {
    hold.release();
    await polling;
  }
  expect((await h.history(schedule.id))[1].latestAttempt.workflow.status).toBe("queued");
});

test("a due dispatch takes the next free GitHub slot ahead of queued list reads", async () => {
  const repositories = Array.from({ length: 10 }, (_, i) => `example-org/repo-${i}`);
  h = await harness({ repositories, start: "2026-11-02T02:59:55Z" });
  const schedule = await h.createSchedule({ repository: repositories[0] });
  await h.call("POST", `/api/schedules/${schedule.id}/trigger`); // warm dispatch credentials
  h.fake.concurrencyLimit = 8;
  const holds = repositories.slice(0, 8).map((repo) => h.fake.holdNext(`/repos/${repo}/actions/runs`));
  const listing = h.call("GET", "/api/runs");
  try {
    await Promise.all(holds.map((hold) => hold.captured));
    h.clock.advance(5_000);
    const offset = h.fake.requests.length;
    const dispatch = spyOn(GitHubClient.prototype, "dispatch");
    const due = h.tick();
    while (!dispatch.mock.calls.length) await Bun.sleep(1);
    dispatch.mockRestore();
    // Let the credential cache hits settle before handing the slot back.
    await new Promise<void>((resolve) => setImmediate(resolve));
    holds[0]!.release();
    await due;
    expect(h.fake.requests[offset]).toBe(`POST /repos/${repositories[0]}/actions/workflows/nightly.yml/dispatches`);
  } finally {
    for (const hold of holds) hold.release();
    expect((await listing).body.unavailable).toEqual([]);
  }
});

describe("occurrence ownership", () => {
  test("duplicate and overlapping ticks across processes dispatch an occurrence once", async () => {
    h = await harness({ start: "2026-11-02T02:55:00Z" });
    await h.createSchedule();
    const other = await h.start();
    h.clock.set("2026-11-02T03:00:05Z");
    await Promise.all([h.tick(), other.tick(), h.tick()]);
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect(await h.history()).toHaveLength(1);
  });

  test("a repeated autumn wall-clock slot dispatches once across ticks", async () => {
    h = await harness({ start: "2026-11-01T04:00:00Z" });
    await h.createSchedule({ cron: "30 1 * * *", timezone: "America/New_York" });
    for (const t of ["2026-11-01T05:30:05Z", "2026-11-01T06:00:05Z", "2026-11-01T06:30:05Z"]) {
      h.clock.set(t);
      await h.tick();
    }
    expect((await h.history()).map((o) => o.scheduledAt)).toEqual(["2026-11-01T05:30:00.000Z"]);
  });
});

describe("restart recovery", () => {
  test.each([
    {
      name: "dispatches the latest missed occurrence within 30 minutes and skips older ones",
      cron: "*/10 * * * *",
      restartAt: "2026-11-02T12:25:00Z",
      expected: [
        { scheduledAt: "2026-11-02T12:20:00.000Z", status: "attempted" },
        { scheduledAt: "2026-11-02T12:10:00.000Z", status: "skipped" },
      ],
      dispatches: 1,
    },
    {
      name: "skips an occurrence more than 30 minutes late",
      cron: "0 * * * *",
      restartAt: "2026-11-02T13:31:00Z",
      expected: [{ scheduledAt: "2026-11-02T13:00:00.000Z", status: "skipped" }],
      dispatches: 0,
    },
  ])("$name", async ({ cron, restartAt, expected, dispatches }) => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron });
    await h.app.close();
    h.clock.set(restartAt);
    await h.restart();
    await h.tick();
    expect((await h.history()).map((o) => ({ scheduledAt: o.scheduledAt, status: o.status }))).toEqual([...expected]);
    expect(h.fake.dispatchRequests).toHaveLength(dispatches);
    const { schedule } = (await h.call("GET", `/api/schedules/${s.id}`)).body;
    expect(Date.parse(schedule.nextRunAt)).toBeGreaterThan(h.clock.t);
  });
});

describe("schedule changes", () => {
  test("pause stops dispatches and resume starts at the next future occurrence", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron: "*/10 * * * *" });
    expect((await h.call("POST", `/api/schedules/${s.id}/pause`)).body.schedule).toMatchObject({ enabled: false, nextRunAt: null, state: { label: "Paused" } });
    h.clock.set("2026-11-02T12:15:00Z");
    await h.tick();
    const resumed = (await h.call("POST", `/api/schedules/${s.id}/resume`)).body.schedule;
    expect(resumed).toMatchObject({ enabled: true, nextRunAt: "2026-11-02T12:20:00.000Z" });
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(0);
    h.clock.set("2026-11-02T12:20:05Z");
    await h.tick();
    expect((await h.history()).map((o) => o.scheduledAt)).toEqual(["2026-11-02T12:20:00.000Z"]);
  });

  test("a paused schedule does not retry a rate-limited occurrence, and resuming drops it", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron: "*/10 * * * *" });
    h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "60" } });
    h.clock.set("2026-11-02T12:10:05Z");
    await h.tick();
    await h.call("POST", `/api/schedules/${s.id}/pause`);
    h.clock.set("2026-11-02T12:12:00Z");
    await h.tick();
    await h.call("POST", `/api/schedules/${s.id}/resume`);
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect((await h.history()).map((o) => o.status)).toEqual(["skipped"]);
  });

  test("editing timing restarts from now; other edits apply to the next dispatch", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron: "0 13 * * *" });
    const fields = { name: s.name, repository: s.repository, workflow: s.workflow, ref: s.ref, cron: s.cron, timezone: s.timezone };

    const retimed = await h.call("PUT", `/api/schedules/${s.id}`, { ...fields, cron: "30 14 * * *", timezone: "Europe/Berlin" });
    expect(retimed.body.schedule).toMatchObject({ nextRunAt: "2026-11-02T13:30:00.000Z", nextRunLocal: "2026-11-02 14:30 Europe/Berlin" });

    await h.call("PUT", `/api/schedules/${s.id}`, { ...fields, cron: "30 14 * * *", timezone: "Europe/Berlin", ref: "release", inputs: { dry_run: true } });
    h.clock.set("2026-11-02T13:30:05Z");
    await h.tick();
    expect(h.fake.dispatchRequests).toEqual([{ repository: s.repository, workflow: s.workflow, ref: "release", inputs: { dry_run: true } }]);
  });
});
