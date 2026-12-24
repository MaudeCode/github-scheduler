import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { Fault } from "../src/fake-github";
import { MINUTE, OPERATOR_TOKEN, POSTGRES, harness, onServer, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

/** Create a schedule and dispatch it once through a manual trigger. */
async function dispatchOnce(fault?: Fault) {
  const s = await h.createSchedule();
  if (fault) h.fake.faults.dispatch.push(fault);
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  await h.tick();
  return s;
}

describe("ambiguous dispatch outcomes", () => {
  test.each([
    { name: "5xx after GitHub created the run", fault: { kind: "create-then-status", status: 502 } as Fault, linked: true },
    { name: "response lost after GitHub created the run", fault: { kind: "create-then-hang" } as Fault, linked: true },
    { name: "timeout with no run created", fault: { kind: "hang" } as Fault, linked: false },
  ])("$name: becomes unknown, reconciles only a unique run, never replays", async ({ fault, linked }) => {
    h = await harness();
    const s = await dispatchOnce(fault);
    for (let i = 0; i < 3; i++) {
      h.clock.advance(2 * MINUTE);
      await h.tick();
    }
    expect(h.fake.dispatchRequests).toHaveLength(1);
    const [o] = await h.history(s.id);
    if (linked) {
      expect(o.latestAttempt).toMatchObject({ dispatch: { state: "accepted" }, run: { id: h.fake.runs[0]!.id }, needsReview: false });
    } else {
      expect(o.latestAttempt).toMatchObject({ dispatch: { state: "unknown" }, run: null, needsReview: true });
    }
  });

  test("a rate limit spends none of an attempt's limited reconciliation checks", async () => {
    h = await harness();
    const dispatchedAt = h.clock.t;
    await dispatchOnce({ kind: "hang" });
    h.clock.advance(61 * MINUTE); // the cached installation token has expired, so each lookup asks for one
    for (let i = 0; i < 12; i++) {
      h.fake.faults.token.push({ kind: "status", status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
      await h.tick();
      h.clock.advance(2 * MINUTE);
    }
    h.fake.faults.token.length = 0;
    h.fake.runs.push({ id: 5150, repository: "example-org/api", workflow: "nightly.yml", ref: "main", inputs: {}, status: "queued", conclusion: null, createdAt: dispatchedAt });
    await h.tick();
    expect((await h.history())[0].latestAttempt.run).toMatchObject({ id: 5150 });
  });

  test("a rate limit on one installation leaves the runs of another followed", async () => {
    const other = "other-org/tools";
    h = await harness({ repositories: ["example-org/api", other] });
    const limited = await h.createSchedule();
    const followed = await h.createSchedule({ repository: other });
    for (const { id } of [limited, followed]) await h.call("POST", `/api/schedules/${id}/trigger`);
    for (const run of h.fake.runs) h.fake.completeRun(run.id);
    h.clock.advance(2 * MINUTE);
    h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } });
    await h.call("POST", `/api/schedules/${limited.id}/trigger`);
    const before = h.fake.requests.length;
    await h.tick();
    expect((await h.history(followed.id))[0].latestAttempt.workflow.status).toBe("completed");
    expect(h.fake.requests.slice(before).filter((r) => r.includes("example-org/api"))).toEqual([]);
  });

  test("a sole run on another ref is not linked", async () => {
    h = await harness();
    await dispatchOnce({ kind: "hang" });
    h.fake.runs.push({ id: 5150, repository: "example-org/api", workflow: "nightly.yml", ref: "feature/x", inputs: {}, status: "queued", conclusion: null, createdAt: h.clock.t });
    h.clock.advance(2 * MINUTE);
    await h.tick();
    const [o] = await h.history();
    expect(o.latestAttempt).toMatchObject({ dispatch: { state: "unknown" }, run: null });
  });

  test("two candidate runs keep the attempt unknown until the operator resolves it", async () => {
    h = await harness();
    const s = await h.createSchedule();
    h.fake.faults.dispatch.push({ kind: "create-then-status", status: 500 });
    await h.call("POST", `/api/schedules/${s.id}/trigger`);
    // Someone dispatched the same workflow from GitHub at the same moment.
    h.fake.runs.push({ ...h.fake.runs[0]!, id: 4242 });
    await h.tick();
    const [o] = await h.history(s.id);
    expect(o.latestAttempt.dispatch.state).toBe("unknown");

    const attempt = o.latestAttempt.id;
    expect((await h.call("POST", `/api/attempts/${attempt}/resolve`, { outcome: "dispatched", runId: 777 })).status).toBe(400);
    const resolved = await h.call("POST", `/api/attempts/${attempt}/resolve`, { outcome: "dispatched", runId: 4242 });
    expect(resolved.body.occurrence.latestAttempt).toMatchObject({ dispatch: { state: "accepted" }, run: { id: 4242 } });
    expect(h.fake.dispatchRequests).toHaveLength(1);
  });
});

describe("definite outcomes", () => {
  test.each([
    { name: "429 with Retry-After", fault: { kind: "status", status: 429, headers: { "retry-after": "120" }, body: { message: "API rate limit exceeded" } } },
    {
      name: "403 with exhausted quota",
      fault: { kind: "status", status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2026-11-02T12:02:00Z") / 1000) }, body: { message: "API rate limit exceeded" } },
    },
  ] as { name: string; fault: Fault }[])("rate limit ($name) is surfaced and retried after the reset", async ({ fault }) => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await dispatchOnce(fault);
    let [o] = await h.history(s.id);
    expect(o).toMatchObject({ status: "claimed", retryAt: "2026-11-02T12:02:00.000Z", summary: { label: "Rate limited" } });

    h.clock.set("2026-11-02T12:01:00Z");
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);

    h.clock.set("2026-11-02T12:02:00Z");
    await h.tick();
    [o] = await h.history(s.id);
    expect(h.fake.dispatchRequests).toHaveLength(2);
    expect(o.attempts.map((a: any) => a.dispatch.state)).toEqual(["rate_limited", "accepted"]);
  });

  test("a definite rejection is surfaced with GitHub's message and not retried", async () => {
    h = await harness();
    const message = "Workflow does not have 'workflow_dispatch' trigger";
    const s = await dispatchOnce({ kind: "status", status: 422, body: { message } });
    h.clock.advance(5 * MINUTE);
    await h.tick();
    const [o] = await h.history(s.id);
    expect(o.latestAttempt.dispatch).toMatchObject({ state: "rejected", httpStatus: 422, error: message });
    expect(h.fake.dispatchRequests).toHaveLength(1);
  });
});

/** The real service in a process of its own, against the harness's fake GitHub API and database. */
async function startService(env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts")], {
    env: { ...process.env, ...h.env, HOST: "127.0.0.1", PORT: "0", TICK_SECONDS: "3600", DISPATCH_TIMEOUT_SECONDS: "60", ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = proc.stdout.getReader();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`service exited: ${out}`);
    out += new TextDecoder().decode(value);
    const url = out.match(/"url":"(http:\/\/127\.0\.0\.1:\d+)"/)?.[1];
    if (url) return { proc, url };
  }
}

test("told to stop, the service answers as before while /readyz says it is leaving, and a second signal ends the wait", async () => {
  h = await harness({ realTime: true });
  await h.app.close();
  const { proc, url } = await startService({ STOP_DELAY_SECONDS: "3600" });
  try {
    const ready = async () => {
      const res = await fetch(`${url}/readyz`);
      return [res.status, ((await res.json()) as { status: string }).status];
    };
    expect(await ready()).toEqual([200, "ready"]);
    proc.kill("SIGTERM");
    while ((await ready())[0] === 200) await Bun.sleep(10);
    expect(await ready()).toEqual([503, "stopping"]);
    expect((await fetch(`${url}/api/schedules`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })).status).toBe(200);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  } finally {
    proc.kill("SIGKILL");
  }
});

test("a service told to stop waits 5 seconds by default, and not at all on SQLite, where no other copy could answer", () => {
  const base = { OPERATOR_TOKEN, FAKE_GITHUB: "1" };
  const delay = (env: Record<string, string>) => loadConfig({ ...base, ...env }).stopDelayMs;
  expect([delay({}), delay({ DATABASE_URL: "postgres://db/pipeline" }), delay({ DATABASE_URL: "postgres://db/pipeline", STOP_DELAY_SECONDS: "0" })]).toEqual([0, 5000, 0]);
});

describe("process crashes", () => {
  /**
   * Start a manual dispatch in the real service and SIGKILL it at `crashWhen`. `beforeTrigger` runs once the
   * schedule exists, so injected faults hit the dispatch.
   */
  async function crashDuringDispatch(crashWhen: () => boolean, beforeTrigger: () => void = () => {}) {
    const { proc, url } = await startService();
    const schedule = await (
      await fetch(`${url}/api/schedules`, {
        method: "POST",
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Nightly", repository: "example-org/api", workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" }),
      })
    ).json();
    beforeTrigger();
    void fetch(`${url}/api/schedules/${schedule.schedule.id}/trigger`, { method: "POST", headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }).catch(() => {});
    for (let i = 0; !crashWhen(); i++) {
      if (i > 200) throw new Error("crash point never reached");
      await Bun.sleep(25);
    }
    proc.kill("SIGKILL");
    await proc.exited;
    // Postgres can't tell that it is gone until its time runs out.
    if (POSTGRES) await onServer("UPDATE copies SET expires_at = 0", h.env.DATABASE_URL);
    return schedule.schedule.id as number;
  }

  test("a crash after sending recovers the created run without replaying", async () => {
    h = await harness({ realTime: true });
    await h.app.close();
    h.fake.faults.dispatch.push({ kind: "create-then-hang" });
    const scheduleId = await crashDuringDispatch(() => h.fake.runs.length === 1);

    await h.restart();
    await h.tick();
    const [o] = await h.history(scheduleId);
    expect(o.latestAttempt).toMatchObject({ dispatch: { state: "accepted" }, run: { id: h.fake.runs[0]!.id } });
    expect(h.fake.dispatchRequests).toHaveLength(1);
  });

  test("a crash before sending leaves the attempt unknown for the operator without replaying", async () => {
    h = await harness({ realTime: true });
    await h.app.close();
    const dispatchTokens = () => h.fake.tokenRequests.filter((t) => t.permissions.actions === "write").length;
    const scheduleId = await crashDuringDispatch(
      () => dispatchTokens() === 1,
      () => h.fake.faults.token.push({ kind: "hang" }),
    );

    await h.restart();
    await h.tick();
    await h.tick();
    const [o] = await h.history(scheduleId);
    expect(o.latestAttempt).toMatchObject({ dispatch: { state: "unknown" }, needsReview: true });
    expect(h.fake.dispatchRequests).toHaveLength(0);

    const resolved = await h.call("POST", `/api/attempts/${o.latestAttempt.id}/resolve`, { outcome: "not_dispatched" });
    expect(resolved.body.occurrence.latestAttempt.dispatch.state).toBe("abandoned");
  });
});
