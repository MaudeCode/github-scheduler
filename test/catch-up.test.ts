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
const [api, web] = REPOS;
const get = async (path: string) => (await h.call("GET", path)).body;
const release = (repository: string) => `/api/releases?repository=${repository}`;
const webhook = async () => {
  const { badge, working, catchUp } = await get("/api/webhook");
  return { badge: badge.label, working, found: catchUp?.found };
};
/** The scheduler loop runs once, and what it finds to read again is read. */
async function tick() {
  await h.tick();
  await h.app.drain();
}
/** How often each repository's release was read while `work` ran: a read starts with its default branch's head. */
async function checks(work: () => Promise<unknown>) {
  const before = h.fake.requests.length;
  await work();
  return REPOS.map((r) => h.fake.requests.slice(before).filter((request) => request === `GET /repos/${r}/commits/main`).length);
}
const nextCatchUp = () => {
  h.clock.advance(15 * MINUTE);
  return tick();
};

/** Both repositories on the Releases page at v1.0.0 and read, the webhook delivering, and the first catch-up done. */
async function working() {
  h = await harness();
  h.fake.tokenTtlMs = 30 * 24 * HOUR;
  for (const repository of REPOS) {
    h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    await h.call("POST", "/api/release-repositories", { repository });
  }
  const { secret } = await h.call("POST", "/api/webhook").then((r) => r.body);
  h.fake.addDelivery("ping", null);
  await deliver(h, secret, "ping", {});
  await tick();
  expect(await webhook()).toEqual({ badge: "Working", working: true, found: "First catch-up. Every repository was read again." });
  // An answer read in the millisecond its repository was marked in is dated one later.
  h.clock.advance(1000);
}

test("a release that ships while Pipeline is stopped is in the saved copy after the start, with no page open", async () => {
  await working();
  await h.app.close();
  h.clock.advance(MINUTE);
  h.fake.setRefs(api, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0", "v1.1.0"] });
  h.fake.addDelivery("create", api, 502);
  h.clock.advance(MINUTE);
  await h.restart();
  expect(await webhook()).toMatchObject({ badge: "Catching up", working: false });
  await tick();
  const asked = h.fake.requests.length;
  expect((await get(release(api))).latest.tag).toBe("v1.1.0");
  expect(h.fake.requests).toHaveLength(asked);
  expect(await webhook()).toEqual({ badge: "Working", working: true, found: "1 failed delivery. What it was about was read again." });
});

test("a failed delivery has its own repository read again, once, and one that arrived has none", async () => {
  await working();
  h.fake.addDelivery("push", web, 204);
  for (const event of ["workflow_run", "push"]) h.fake.addDelivery(event, api, 504);
  expect(await checks(nextCatchUp)).toEqual([1, 0]);
  expect(await webhook()).toMatchObject({ working: true, found: "2 failed deliveries. What they were about was read again." });
  expect(await checks(nextCatchUp)).toEqual([0, 0]);
  expect(await webhook()).toMatchObject({ working: true, found: "Nothing missed" });
});

const unreadable = { kind: "status", status: 500, body: { message: "Server Error" } } as const;
test.each<[string, () => unknown, object]>([
  ["the list can't be read, twice", () => h.fake.faults.deliveries.push(unreadable, unreadable), { badge: "Catch-up failed", working: false, found: "Listing webhook deliveries failed: HTTP 500 Server Error" }],
  ["the last delivery seen is more pages back than are read", () => {
    h.fake.pageSize = 1;
    for (let i = 0; i < 11; i++) h.fake.addDelivery("push", web);
  }, { badge: "Working", working: true, found: "Nothing missed" }],
  ["Pipeline was stopped for longer than GitHub keeps deliveries", () => h.clock.advance(3 * 24 * HOUR), { badge: "Working", working: true, found: "Nothing missed" }],
  ["a failed delivery is about a repository that is not installed", () => h.fake.addDelivery("push", "example-org/gone", 502), { badge: "Working", working: true, found: "Nothing missed" }],
])("every listed repository is read again, once, when %s", async (_, lose, after) => {
  await working();
  lose();
  expect(await checks(nextCatchUp)).toEqual([1, 1]);
  expect(await checks(nextCatchUp)).toEqual([0, 0]);
  expect(await webhook()).toEqual(after as Awaited<ReturnType<typeof webhook>>);
});

test("a quiet webhook, whose deliveries have all left GitHub's list, has nothing read again", async () => {
  await working();
  expect(await checks(async () => {
    for (let hours = 0; hours < 4 * 24; hours += 12) {
      h.clock.advance(12 * HOUR);
      await tick();
    }
  })).toEqual([0, 0]);
});

test("a repository the App has left is not tried again each minute after a catch-up", async () => {
  await working();
  h.fake.uninstall(web);
  h.fake.faults.deliveries.push(unreadable);
  h.fake.addDelivery("installation_repositories", null, 502);
  await nextCatchUp();
  await nextCatchUp();
  h.clock.advance(MINUTE);
  expect(await checks(tick)).toEqual([0, 0]);
  const asked = h.fake.requests.length;
  h.clock.advance(MINUTE);
  await tick();
  expect(h.fake.requests).toHaveLength(asked);
});

test("with webhooks working an hour of asking about idle repositories checks GitHub at most six times for each", async () => {
  await working();
  const count = async () => ((await get("/api/github-usage")).usage as { n: number }[]).reduce((sum, { n }) => sum + n, 0);
  /** What one check of each costs once GitHub's answers are known. */
  const cost = async (work: () => Promise<unknown>) => {
    const before = await count();
    await work();
    await h.app.drain();
    return (await count()) - before;
  };
  const both = () => Promise.all(REPOS.map((r) => get(release(r))));
  h.clock.advance(10 * MINUTE);
  const round = await cost(both);
  h.clock.advance(5 * MINUTE);
  const catchUp = await cost(tick);
  expect(round).toBeGreaterThan(0);
  expect(catchUp).toBe(2);
  const hour = await cost(async () => {
    for (let minute = 0; minute < 60; minute++) {
      h.clock.advance(MINUTE);
      await tick();
      await both();
    }
  });
  // The installed repositories are listed again once in that hour: the installations, then what the one covers.
  expect(hour).toBeLessThanOrEqual(6 * round + 4 * catchUp + 2);
});

test.each<[string, string, () => Promise<unknown>]>([
  ["an event is missing", "Events missing", async () => {
    h.fake.appEvents = ["workflow_run", "workflow_job"];
    await get("/api/webhook/events");
  }],
  ["the last catch-up failed", "Catch-up failed", async () => {
    h.fake.faults.app.push(unreadable);
    await nextCatchUp();
  }],
  ["the webhook is turned off", "Off", () => h.call("DELETE", "/api/webhook")],
  ["a new secret has signed no delivery", "No delivery yet", () => h.call("POST", "/api/webhook")],
])("an idle answer stands for ten minutes, and for one as soon as %s", async (_, badge, stop) => {
  await working();
  const unreleased = async () => (await get(release(api))).unreleased;
  await get(`${release(api)}&fresh=1`);
  h.fake.commit(api, "fix: one nobody delivered");
  h.clock.advance(10 * MINUTE - 1);
  expect(await unreleased()).toBe(0);
  h.clock.advance(1);
  expect(await unreleased()).toBe(1);

  h.fake.commit(api, "fix: another");
  await stop();
  h.clock.advance(1000);
  await get(`${release(api)}&fresh=1`);
  expect(await webhook()).toMatchObject({ badge, working: false });
  h.fake.commit(api, "fix: a third");
  h.clock.advance(MINUTE - 1);
  expect(await unreleased()).toBe(2);
  h.clock.advance(1);
  expect(await unreleased()).toBe(3);
});

/** What an open page hears next. */
const heard = async () => JSON.parse(new TextDecoder().decode((await reader!.read()).value).split("data: ")[1]!);
async function listen() {
  reader = (await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }))).body!.getReader();
}

test.each<[string, () => Promise<unknown>]>([
  ["delivered", async () => deliver(h, (await get("/api/webhook")).secret, "installation_repositories", { action: "added" })],
  ["missed", async () => {
    h.fake.addDelivery("installation_repositories", null, 502);
    await nextCatchUp();
  }],
])("an open run list is told that the App was added to a repository, its delivery %s", async (_, arrive) => {
  await working();
  const listed = async () => ((await get("/api/runs")).runs as { repository: string }[]).map((r) => r.repository);
  await listed();
  await listen();
  await heard();
  h.fake.install("example-org/added");
  h.fake.addRun({ repository: "example-org/added", workflow: "ci.yml", event: "push", ref: "main", createdAt: h.clock.now(), status: "completed", conclusion: "success" });
  await arrive();
  expect((await heard()).changes).toContainEqual({ resource: "runs" });
  expect(await listed()).toContain("example-org/added");
});

test("open pages are told whether webhooks are working, when they connect and when that changes", async () => {
  await working();
  await listen();
  const told = async () => (await heard()).webhooks;
  expect(await told()).toBe(true);
  const all = h.fake.appEvents;
  h.fake.appEvents = [];
  await get("/api/webhook/events");
  expect(await told()).toBe(false);
  h.fake.appEvents = all;
  await get("/api/webhook/events");
  expect(await told()).toBe(true);
  await h.call("DELETE", "/api/webhook");
  expect(await told()).toBe(false);
});
