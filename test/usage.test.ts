import { afterEach, expect, test } from "bun:test";
import { MINUTE, OPERATOR_TOKEN, REPOS, deliver, harness, type Harness } from "./harness";

let h: Harness;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
afterEach(async () => {
  await reader?.cancel();
  reader = undefined;
  await h?.cleanup();
});

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
type Row = { hour: string; cause: string; answer: string; n: number };

const usage = async (query = "") => (await h.call("GET", `/api/github-usage${query}`)).body as { usage: Row[]; installations: { installation: number; remaining: number; resetAt: string }[] };
/** The saved counts added up by one column. */
async function totals(by: "cause" | "answer") {
  const sums: Record<string, number> = {};
  for (const row of (await usage("?hours=720")).usage ?? []) sums[row[by]] = (sums[row[by]] ?? 0) + row.n;
  return sums;
}

/** Headers of a signed-in browser, which an open page's requests carry. */
async function session() {
  const res = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
  return { authorization: "", cookie: res.headers.getSetCookie()[0]!.split(";")[0]! };
}

test("every GitHub request counts once, for what caused it", async () => {
  h = await harness();
  const browser = await session();
  h.fake.setRefs(REPOS[1], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  const made: Record<string, number> = {};
  const during = async (cause: string, work: () => Promise<unknown>) => {
    const before = h.fake.requests.length;
    await work();
    const n = h.fake.requests.length - before;
    expect([cause, n > 0]).toEqual([cause, true]);
    made[cause] = (made[cause] ?? 0) + n;
  };

  await during("api", () => h.call("POST", "/api/release-repositories", { repository: REPOS[1], patchAfterDays: 1 }));
  h.clock.advance(2 * DAY);
  await during("patch", () => h.tick());
  expect(h.fake.taggedCommit(REPOS[1], "v1.0.1")).not.toBeNull();
  await h.createSchedule({ cron: "* * * * *" });
  h.clock.advance(MINUTE);
  await during("scheduler", () => h.tick());
  await during("page", () => h.call("GET", "/api/runs", undefined, browser));
  await during("webhook", async () => {
    const { secret } = (await h.call("POST", "/api/webhook")).body;
    await h.tick(); // the catch-up; nothing else is due yet
    await deliver(h, secret, "workflow_run", { repository: { full_name: REPOS[0] }, workflow_run: { id: h.fake.runs.at(-1)!.id } });
    await h.app.drain();
  });
  h.clock.advance(MINUTE);
  await during("scheduler", () => h.tick());

  expect(await totals("cause")).toEqual(made);
  expect(Object.values(made).reduce((a, b) => a + b)).toBe(h.fake.requests.length);
});

test("a read shared by two callers counts for the one that started it", async () => {
  h = await harness();
  const browser = await session();
  const path = `/repos/${REPOS[0]}/actions/runs`;
  await h.call("GET", "/api/meta", undefined, browser);
  const hold = h.fake.holdNext(path);
  const read = (headers?: Record<string, string>) => h.call("GET", `/api/runs?repository=${REPOS[0]}`, undefined, headers);
  const first = read(browser);
  await hold.captured;
  const second = read();
  hold.release();
  await Promise.all([first, second]);
  await h.tick();
  expect(h.fake.requests.filter((r) => r === `GET ${path}`)).toHaveLength(1);
  expect(await totals("cause")).toEqual({ page: h.fake.requests.length });
});

test("a request counts by its answer, and one refused here during a rate limit does not count", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  /** Past the lists' lifetime, with the installed repositories to be listed again too. */
  const expire = () => {
    h.clock.advance(MINUTE + 1000);
    return deliver(h, secret, "installation", { action: "created" });
  };
  const refs = () => h.call("GET", `/api/refs?repository=${REPOS[0]}`);
  await refs();
  const ok = h.fake.requests.length;
  await expire();
  h.fake.faults.repositories.push({ kind: "status", status: 503 });
  await refs(); // lists the repositories again after the 503; the repository, its branches and its tags have not changed
  await expire();
  h.fake.faults.repositories.push({ kind: "status", status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
  await refs();
  await refs();
  const answered = h.fake.requests.length;
  await expire();
  h.fake.stop();
  await h.call("GET", "/api/meta");
  await h.app.drain();
  // ok: the installations and their repositories after the 503, and the installations before it and before the 429.
  // failed: the 503, and the request that reached nobody, which GitHub never saw.
  expect(await totals("answer")).toEqual({ ok: ok + 4, unchanged: 3, limited: 1, failed: 2 });
  expect(answered).toBe(ok + 4 + 3 + 1 + 1);
});

test("counts add up across a restart, and go after 30 days", async () => {
  h = await harness();
  await h.call("GET", "/api/meta");
  await h.app.drain(); // as at shutdown, with no tick since
  await h.restart();
  await h.call("GET", "/api/meta");
  await h.tick();
  const hour = new Date(h.clock.now()).toISOString();
  expect((await usage()).usage).toEqual([{ hour, cause: "api", answer: "ok", n: h.fake.requests.length }]);

  h.clock.advance(HOUR);
  expect((await usage("?hours=1")).usage).toEqual([]);
  expect((await usage("?hours=2")).usage).toHaveLength(1);

  h.clock.advance(30 * DAY);
  await h.call("GET", "/api/meta");
  await h.tick();
  const saved = await h.sql("SELECT DISTINCT hour FROM github_usage");
  expect(saved).toEqual([{ hour: h.clock.now() }]);
});

test("the usage route shows the operator what each installation has left, and refuses an API token", async () => {
  h = await harness({ repositories: [REPOS[0], "other-org/tools"] });
  await h.call("GET", "/api/meta");
  const answer = await h.call("GET", "/api/github-usage");
  expect(answer.status).toBe(200);
  const before = answer.body.installations;
  await h.call("GET", `/api/runs?repository=${REPOS[0]}`);
  const after = (await usage()).installations;
  expect(before.map((i: { installation: number }) => i.installation)).toEqual([1000, 1001]);
  expect(after).toEqual([{ ...before[0]!, remaining: before[0].remaining - 1 }, before[1]]);
  expect(after[0]!.resetAt).toBe(new Date(h.clock.now() + HOUR).toISOString());

  const { secret } = (await h.call("POST", "/api/tokens", { name: "agent", repositories: null, permissions: { read: "all", runs: true, release: true } })).body;
  expect((await h.call("GET", "/api/github-usage", undefined, { authorization: `Bearer ${secret}` })).status).toBe(403);
});

test("saving counts tells no open page to reload, and a tick with none to save writes nothing", async () => {
  h = await harness();
  const stream = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  reader = stream.body!.getReader();
  await reader.read(); // the retry line
  await h.call("GET", "/api/meta");
  await h.tick();
  expect(await totals("cause")).toEqual({ api: h.fake.requests.length });
  const writes = await h.writes();
  await h.tick();
  expect(await h.writes()).toBe(writes);

  // A frame names the change it is about, so the first one being the schedule's means the ticks sent none.
  await h.createSchedule();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(`event: change\ndata: ${await h.app.store.revision()}\n\n`);
});
