import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { App } from "../src/app";
import { MINUTE, OPERATOR_TOKEN, POSTGRES, REPOS, deliver, harness, onServer, type Harness } from "./harness";

let h: Harness | undefined;
let db: SQL | undefined;
afterEach(async () => {
  await db?.close();
  await h?.cleanup();
  h = db = undefined;
});

const TICK = 15_000;
const [api, web] = REPOS;
const dispatches = (repository: string) => `/repos/${repository}/actions/workflows/nightly.yml/dispatches`;
const headers = { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json" };
const call = async (copy: App, method: string, path: string) => (await copy.fetch(new Request(`http://scheduler.test${path}`, { method, headers }))).json() as Promise<any>;
const get = (copy: App, path: string) => call(copy, "GET", path);
/** One turn of each copy's loop, and what it finds to do. */
async function tick(...copies: App[]) {
  for (const copy of copies) {
    await copy.tick();
    await copy.drain();
  }
}

describe.if(Boolean(POSTGRES))("copies on one Postgres database", () => {
  /** An app on a database whose clock is the test's: there, `clock_timestamp()` is the function made here. */
  async function first(env: Record<string, string> = {}) {
    h = await harness({ start: "2026-11-02T12:00:00Z", env: { DISPATCH_TIMEOUT_SECONDS: "60", ...env } });
    h.fake.tokenTtlMs = 24 * 60 * MINUTE;
    const url = h.env.DATABASE_URL!;
    db = new SQL(url, { adapter: "postgres", max: 1 });
    await db.unsafe(`CREATE TABLE test_clock AS SELECT ${h.clock.t}::bigint AS ms;
      CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql AS 'SELECT to_timestamp(ms / 1000.0) FROM public.test_clock'`);
    await onServer(`ALTER DATABASE ${new URL(url).pathname.slice(1)} SET search_path = public, pg_catalog`);
    return h.restart(env);
  }
  async function advance(ms: number) {
    h!.clock.advance(ms);
    await db!.unsafe(`UPDATE test_clock SET ms = ${h!.clock.t}`);
  }
  const attempts = async (copy: App) => ((await get(copy, "/api/occurrences")).occurrences as any[]).map((o) => [o.repository, o.status, o.latestAttempt.dispatch.state]).sort();
  const works = async (...copies: App[]) => Promise.all(copies.map(async (copy) => (await get(copy, "/readyz")).backgroundWork));

  test("a copy that starts while another is dispatching leaves that attempt alone, and it succeeds", async () => {
    const a = await first();
    await h!.createSchedule({ cron: "* * * * *" });
    const hold = h!.fake.holdNext(dispatches(api));
    await advance(MINUTE);
    const dispatching = a.tick();
    await hold.captured;
    const b = await h!.start();
    expect(await attempts(b)).toEqual([[api, "attempted", "pending"]]);
    await tick(b);
    hold.release();
    await dispatching;
    expect(await attempts(b)).toEqual([[api, "attempted", "accepted"]]);
  });

  test.each([
    ["GitHub refused it", { kind: "status", status: 422, body: { message: "Unexpected inputs provided" } }],
    ["GitHub put it off", { kind: "status", status: 429, headers: { "retry-after": "1" } }],
  ] as const)("a dead copy's dispatch becomes unknown within a minute, once, and stays so when it turns out that %s", async (_, fault) => {
    const a = await first();
    const b = await h!.start();
    const start = async (copy: App, repository: string) => {
      const { id } = await h!.createSchedule({ repository });
      const hold = h!.fake.holdNext(dispatches(repository));
      const answered = call(copy, "POST", `/api/schedules/${id}/trigger`);
      await hold.captured;
      return { hold, answered };
    };
    await tick(a, b);
    h!.fake.faults.dispatch.push(fault);
    const dead = await start(a, api);
    const alive = await start(b, web);
    for (let i = 0; i < 2; i++) {
      await advance(TICK);
      await tick(b);
    }
    expect(await attempts(b)).toEqual([[api, "attempted", "pending"], [web, "attempted", "pending"]]);
    for (let i = 0; i < 4; i++) {
      await advance(TICK);
      await tick(b);
      if (i === 1) expect(await attempts(b)).toEqual([[api, "attempted", "unknown"], [web, "attempted", "pending"]]);
    }
    expect(h!.logs.filter((l) => l.includes("Marked interrupted dispatch attempts unknown"))).toHaveLength(1);

    for (const { hold, answered } of [dead, alive]) {
      hold.release();
      await answered;
    }
    expect(await attempts(b)).toEqual([[api, "attempted", "unknown"], [web, "attempted", "accepted"]]);
    expect(h!.logs.filter((l) => l.includes("no longer pending"))).toHaveLength(1);
  });

  test("an attempt of the release before, which names no copy, is given the time of a dead one", async () => {
    const a = await first();
    const { id } = await h!.createSchedule();
    const occurrence = await a.store.insertOccurrence(id, "manual", h!.clock.t, "claimed", h!.clock.t);
    const { attemptId } = (await a.store.beginAttempt(occurrence!, h!.clock.t))!;
    await db!`UPDATE attempts SET copy_id = NULL WHERE id = ${attemptId}`;
    const states = [];
    for (let i = 0; i < 4; i++) {
      await tick(a);
      states.push((await a.store.getAttempt(attemptId))!.state);
      await advance(TICK);
    }
    expect(states).toEqual(["pending", "pending", "pending", "unknown"]);
  });

  test("one copy does the background work, and another takes over a minute after it dies or a tick after it stops", async () => {
    const a = await first();
    const b = await h!.start();
    await tick(a, b);
    expect(await works(a, b)).toEqual([true, false]);
    // Dead: it says nothing more.
    for (let i = 0; i < 3; i++) {
      expect(await works(b)).toEqual([false]);
      await advance(TICK);
      await tick(b);
    }
    expect(await works(a, b)).toEqual([false, true]);
    const c = await h!.start();
    await tick(b, c);
    expect(await works(b, c)).toEqual([true, false]);
    await b.drain();
    await b.close();
    await tick(c);
    expect(await works(c)).toEqual([true]);
  });

  test("a copy that ticks less often is given three of its ticks before it is taken for dead", async () => {
    const a = await first({ TICK_SECONDS: "60" });
    const b = await h!.start({ TICK_SECONDS: "60" });
    await tick(a);
    await advance(3 * MINUTE - 1);
    await tick(b);
    expect(await works(a, b)).toEqual([true, false]);
    await advance(1);
    await tick(b);
    expect(await works(a, b)).toEqual([false, true]);
  });

  /** The requests ten minutes of ticks make: a run to follow, a webhook to catch up on and hear from, saved answers and an automatic patch. */
  async function tenMinutes(count: number) {
    const copies = [await first()];
    while (copies.length < count) copies.push(await h!.start());
    for (const repository of REPOS) {
      h!.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
      await h!.call("POST", "/api/release-repositories", { repository, patchAfterDays: 30 });
    }
    const { secret } = await call(copies[0]!, "POST", "/api/webhook");
    const { id } = await h!.createSchedule();
    await h!.call("POST", `/api/schedules/${id}/trigger`);
    for (const copy of copies) await copy.drain();
    const before = h!.fake.requests.length;
    for (let i = 0; i < 40; i++) {
      await advance(TICK);
      // The load balancer gives this one to the copy that does no background work, when there is one.
      if (i % 10 === 5) await deliver({ app: copies.at(-1)! }, secret, "push", { ref: "refs/heads/main", repository: { full_name: web } });
      await copies.at(-1)!.drain();
      await tick(...copies);
    }
    const states = await Promise.all(copies.map(async (copy) => (await get(copy, "/api/webhook")).badge.label));
    const requests = h!.fake.requests.slice(before).sort();
    await db!.close();
    await h!.cleanup();
    return { requests, states };
  }

  test("two copies ask GitHub in the background for what one does, and both know the webhook works", async () => {
    const one = await tenMinutes(1);
    const two = await tenMinutes(2);
    expect(one.requests.filter((r) => /actions\/runs\/\d+$/.test(r))).toHaveLength(10);
    expect(two.requests).toEqual(one.requests);
    expect([...one.states, ...two.states]).toEqual(["Working", "Working", "Working"]);
  });

  test("a delivery to the copy without the background work is told to its pages, and leaves the reading to whoever asks", async () => {
    const a = await first();
    const b = await h!.start();
    await h!.call("POST", "/api/release-repositories", { repository: api });
    const { secret } = await call(a, "POST", "/api/webhook");
    await tick(a, b);
    const reader = (await b.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers }))).body!.getReader();
    const heard = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data: ")[1]!).changes;
    await heard();
    const asked = h!.fake.requests.length;
    await deliver({ app: b }, secret, "push", { ref: "refs/heads/main", repository: { full_name: api } });
    expect(await heard()).toEqual([{ resource: "webhook" }]);
    await b.drain();
    expect(await heard()).toContainEqual(expect.objectContaining({ resource: "release", repository: api }));
    expect(h!.fake.requests).toHaveLength(asked);
    expect(await a.store.markedAnswers(a.source)).toEqual([{ kind: "release", repository: api }]);
    await tick(a);
    expect(await a.store.markedAnswers(a.source)).toEqual([]);
    await reader.cancel();
  });

  test("a due occurrence is dispatched once with both copies running, and on time by the other once the one with the background work is dead", async () => {
    const a = await first();
    const b = await h!.start();
    await h!.createSchedule({ cron: "* * * * *" });
    await tick(a, b);
    await advance(MINUTE);
    await Promise.all([a.tick(), b.tick()]);
    expect(h!.fake.dispatchRequests).toHaveLength(1);
    await advance(MINUTE - TICK);
    await tick(a);
    await advance(TICK);
    await b.tick();
    expect(await works(b)).toEqual([false]);
    expect(h!.fake.dispatchRequests).toHaveLength(2);
  });

  test("a copy that wakes from a pause while checking runs keeps no old answer and checks no more of them", async () => {
    const a = await first();
    const b = await h!.start();
    for (const repository of REPOS) await h!.call("POST", `/api/schedules/${(await h!.createSchedule({ repository })).id}/trigger`);
    const [run] = h!.fake.runs;
    const hold = h!.fake.holdNext(`/repos/${api}/actions/runs/${run!.id}`);
    const paused = a.tick();
    await hold.captured;
    run!.status = "in_progress";
    await advance(MINUTE);
    await tick(b);
    const asked = h!.fake.requests.length;
    hold.release();
    await paused;
    await tick(a);
    expect(h!.fake.requests).toHaveLength(asked);
    expect((await get(b, "/api/occurrences")).occurrences.map((o: any) => o.latestAttempt.workflow.status).sort()).toEqual(["in_progress", "queued"]);
  });

  test("a copy that wakes from a pause while catching up on deliveries leaves what the other found", async () => {
    const a = await first();
    const b = await h!.start();
    await h!.call("POST", "/api/release-repositories", { repository: api });
    await h!.call("POST", "/api/webhook");
    const hold = h!.fake.holdNext("/app/hook/deliveries");
    const paused = a.tick();
    await hold.captured;
    await advance(MINUTE);
    h!.fake.addDelivery("push", web, 502);
    await tick(b);
    const found = await b.store.getWebhook();
    expect(found?.catchUp?.failed).toBe(1);
    hold.release();
    await paused;
    await a.drain();
    expect(await b.store.getWebhook()).toEqual(found);
    expect(await b.store.markedAnswers(b.source)).toEqual([]);
  });
});
