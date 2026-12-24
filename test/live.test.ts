import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { CHANGES_KEPT } from "../src/store";
import { MINUTE, OPERATOR_TOKEN, POSTGRES, REPOS, deliver, harness, type Harness } from "./harness";

let h: Harness;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | undefined;
afterEach(async () => {
  await reader?.cancel();
  reader = pending = undefined;
  await h?.cleanup();
});

const decoder = new TextDecoder();
/** The next chunk on the stream, or "timeout" when nothing arrives in time (the read stays pending for the next call). */
async function next(): Promise<string> {
  pending ??= reader!.read();
  const chunk = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
  if (!chunk) return "timeout";
  pending = undefined;
  return decoder.decode(chunk.value);
}

/** The data a page arrives with; a stored name that closed the script element would leave "<" in it. */
function firstView(html: string) {
  const embedded = html.match(/<script id="first-view" type="application\/json">(.*?)<\/script>/s)?.[1];
  expect(embedded).toBeString();
  expect(embedded).not.toContain("<");
  return JSON.parse(embedded!);
}
const names = (list: { name: string }[]) => list.map((x) => x.name);

test("first paint after an upgrade retains releases through a failed refresh and replaces them on success", async () => {
  h = await harness({ demo: true, sqlite: true });
  const repository = REPOS[0];
  const path = `/api/releases?repository=${repository}`;
  const latest = async () => firstView((await h.call("GET", "/releases")).text).known[repository]?.latest.tag;
  expect((await h.call("GET", path)).body.latest.tag).toBe("v1.4.0");

  // The version before snapshots carried the time of their read.
  await h.sql("ALTER TABLE page_snapshots DROP COLUMN checked_at; ALTER TABLE page_snapshots DROP COLUMN marked_at; ALTER TABLE page_snapshots DROP COLUMN active; ALTER TABLE webhook DROP COLUMN catch_up; ALTER TABLE webhook DROP COLUMN every_event; ALTER TABLE attempts DROP COLUMN copy_id; ALTER TABLE sessions DROP COLUMN renewing_until; PRAGMA user_version = 13;");
  await h.restart({ PIPELINE_VERSION: "2.0.0" });
  const before = h.fake.requests.length;
  expect(await latest()).toBe("v1.4.0");
  expect(h.fake.requests).toHaveLength(before);
  h.fake.contentsGranted = false;
  expect((await h.call("GET", path)).status).toBeGreaterThanOrEqual(400);
  expect(await latest()).toBe("v1.4.0");
  h.fake.contentsGranted = true;
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.5.0"] });
  expect((await h.call("GET", path)).body.latest.tag).toBe("v1.5.0");
  expect(await latest()).toBe("v1.5.0");
  await h.call("DELETE", `/api/release-repositories?repository=${repository}`);
  await h.call("POST", "/api/release-repositories", { repository });
  expect(await latest()).toBeUndefined();
});

test("first paint after restart keeps global and repository run lists separate", async () => {
  h = await harness({ demo: true });
  const path = `/runs?repository=${REPOS[0]}`;
  const global = (await h.call("GET", "/api/runs")).body;
  const scoped = (await h.call("GET", `/api${path}`)).body;
  expect(global.runs.length).toBeGreaterThan(scoped.runs.length);
  expect(scoped.runs.length).toBeGreaterThan(0);
  await h.call("GET", "/api/runs?limit=1");
  await h.restart();
  expect(firstView((await h.call("GET", "/runs")).text).known?.runs).toEqual(global.runs);
  expect(firstView((await h.call("GET", path)).text).known?.runs).toEqual(scoped.runs);
});

test("a page embeds the answer whose read started last, whatever a webhook or a slower read does meanwhile", async () => {
  h = await harness();
  const repository = REPOS[0];
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  await h.call("POST", "/api/release-repositories", { repository });
  const push = () => deliver(h, secret, "push", { repository: { full_name: repository } });
  const run = () => h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.now() });
  const kinds = [
    {
      // The held answer is the one that says which version is the latest.
      path: "/api/releases", held: `/repos/${repository}/git/matching-refs/tags/v`,
      change: (n: number) => h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: Array.from({ length: n }, (_, i) => `v1.${i}.0`) }),
      told: (answer: any) => answer.latest.tag,
      embedded: async () => firstView((await h.call("GET", "/releases")).text).known[repository],
    },
    {
      path: "/api/runs", held: `/repos/${repository}/actions/runs`,
      change: run,
      told: (answer: any) => answer.runs.length,
      embedded: async () => firstView((await h.call("GET", `/runs?repository=${repository}`)).text).known,
    },
  ];
  for (const { path, held, change, told, embedded } of kinds) {
    const read = async () => (await h.call("GET", `${path}?repository=${repository}&fresh=1`)).body;
    change(1);
    await read();

    // Overtaken by a webhook, the read is still newer than what was saved.
    h.clock.advance(1_000);
    change(2);
    const overtaken = h.fake.holdNext(held);
    const answer = read();
    await overtaken.captured;
    await push();
    overtaken.release();
    const newer = await answer;
    expect([path, told(await embedded())]).toEqual([path, told(newer)]);

    // Of two reads at once, the first to start finishes last and replaces nothing.
    h.clock.advance(1_000);
    const slow = h.fake.holdNext(held);
    const first = read();
    await slow.captured;
    await push();
    h.clock.advance(1_000);
    change(3);
    const last = await read();
    slow.release();
    expect(told(await first)).toEqual(told(newer));
    expect([path, await embedded()]).toEqual([path, last]);
  }
});

test("/history arrives with schedules and runs embedded, with stored text unable to break out of the script element", async () => {
  h = await harness();
  const s = await h.createSchedule({ name: "</script><img src=x onerror=alert(1)>$`" });
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/history");
  expect(page.status).toBe(200);
  const first = firstView(page.text);
  expect(names(first.schedules)).toEqual([s.name]);
  expect(first.occurrences).toHaveLength(1);
  expect(first.session.label).toBe("Signed in with the operator token");
});

test("/ arrives with schedules embedded and has no history", async () => {
  h = await harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/");
  const first = firstView(page.text);
  expect(names(first.schedules)).toEqual([s.name]);
  expect(first.occurrences).toBeUndefined();
  expect(page.text).not.toContain('id="history"');
});

test("global and single-schedule history read newest first without sorting the full history", async () => {
  h = await harness();
  const a = await h.createSchedule({ name: "A" });
  const b = await h.createSchedule({ name: "B" });
  const at = h.clock.t;
  await h.sql(`WITH RECURSIVE times(t) AS (VALUES (1) UNION ALL SELECT t+1 FROM times WHERE t < 1000)
    INSERT INTO occurrences(schedule_id, kind, scheduled_at, status, created_at)
    SELECT s.id, 'scheduled', ${at} - t * 60000, 'skipped', ${at} FROM times CROSS JOIN schedules s`);
  const first = await h.app.store.insertOccurrence(a.id, "manual", at, "claimed", at);
  const second = await h.app.store.insertOccurrence(b.id, "manual", at, "claimed", at);

  if (first === null || second === null) throw new Error("Expected two distinct occurrences");

  // Explain the actual statements sent by the store, including the history limit and tie-breaker.
  for (const schedule of [null, a.id]) {
    const query = spyOn(h.app.store.db, "unsafe");
    const rows = await h.app.store.listOccurrences({ scheduleIds: schedule ? [schedule] : undefined, limit: 500 });
    const sql = query.mock.calls[0]![0];
    query.mockRestore();
    expect(rows).toHaveLength(500);
    expect(rows.slice(0, schedule ? 1 : 2).map((row) => row.id)).toEqual(schedule ? [first] : [second, first]);
    const plan = await h.app.store.locked(async () => {
      // Postgres would rather sort a history this short, so it is asked not to where an index will do.
      if (POSTGRES) await h.sql("SET LOCAL enable_sort = off");
      return h.sql((POSTGRES ? "EXPLAIN " : "EXPLAIN QUERY PLAN ") + sql, ...(schedule ? [schedule, 500] : [500]));
    });
    expect(JSON.stringify(plan)).not.toMatch(/TEMP B-TREE|Sort/);
  }
});

test("one and 100 populated schedules take the same number of reads for the API and first paint", async () => {
  h = await harness();
  const store = h.app.store;
  const at = h.clock.t;
  const seed = await h.createSchedule({ name: "A" });
  const populate = async (id: number) => {
    await store.insertOccurrence(id, "scheduled", at, "skipped", at);
    const current = (await store.insertOccurrence(id, "manual", at, "claimed", at))!;
    await store.beginAttempt(current, at);
  };
  await populate(seed.id);
  const read = async (path: string) => {
    const query = spyOn(store.db, "unsafe");
    try {
      const response = await h.call("GET", path);
      expect(response.status).toBe(200);
      const schedules = (response.body ?? firstView(response.text)).schedules;
      return { schedules, reads: query.mock.calls.length };
    } finally {
      query.mockRestore();
    }
  };
  const paths = ["/api/schedules", "/", "/history"];
  await h.call("GET", paths[0]!); // on Postgres, the first since something changed also hears of that
  const baseline = [];
  for (const path of paths) baseline.push((await read(path)).reads);
  for (let i = 1; i < 100; i++) await populate(await store.insertSchedule({ ...seed, name: `B${i}` }, at, null, at, null));
  const detail = (await h.call("GET", `/api/schedules/${seed.id}`)).body.schedule;
  expect(detail.lastOccurrence).toMatchObject({ trigger: "manual", latestAttempt: { dispatch: { state: "pending" } } });
  const actual = [];
  for (const path of paths) {
    const { schedules, reads } = await read(path);
    expect(schedules).toHaveLength(100);
    expect(schedules[0]).toEqual(detail);
    expect(new Set(schedules.map((s: any) => s.lastOccurrence.latestAttempt.id)).size).toBe(100);
    actual.push(reads);
  }
  expect(actual).toEqual(baseline);
});

describe("the /history filter", () => {
  async function twoSchedules() {
    h = await harness();
    const a = await h.createSchedule({ name: "A" });
    const b = await h.createSchedule({ name: "B" });
    for (const s of [a, b]) await h.call("POST", `/api/schedules/${s.id}/trigger`);
    return { a, b };
  }

  test("a schedule ID in the URL selects it, and its history is the first paint", async () => {
    const { a } = await twoSchedules();
    const first = firstView((await h.call("GET", `/history?schedule=${a.id}`)).text);
    expect(first.occurrences.map((o: { scheduleName: string }) => o.scheduleName)).toEqual(["A"]);
    expect(names(first.schedules)).toEqual(["A", "B"]);
  });

  test.each(["", "?schedule=", "?schedule=999", "?schedule=abc", "?schedule=-1"])("%p shows all history", async (query) => {
    await twoSchedules();
    expect(firstView((await h.call("GET", `/history${query}`)).text).occurrences).toHaveLength(2);
  });

  test("history narrows by repository and by how the dispatch turned out, in the first paint and in the API alike", async () => {
    h = await harness();
    const api = await h.createSchedule({ name: "Api" });
    const web = await h.createSchedule({ name: "Web", repository: REPOS[1] });
    h.fake.faults.dispatch.push({ kind: "status", status: 422, body: { message: "No ref found" } });
    for (const s of [api, web]) await h.call("POST", `/api/schedules/${s.id}/trigger`); // Api is rejected, Web accepted
    const shown = async (query: string) => {
      const page = firstView((await h.call("GET", `/history?${query}`)).text).occurrences.map((o: { scheduleName: string }) => o.scheduleName);
      const listed = (await h.call("GET", `/api/occurrences?${query}`)).body.occurrences.map((o: { scheduleName: string }) => o.scheduleName);
      expect([query, listed]).toEqual([query, page]);
      return page;
    };
    expect(await shown(`repository=${REPOS[1].toUpperCase()}`)).toEqual(["Web"]);
    expect(await shown("outcome=attention")).toEqual(["Api"]);
    expect(await shown(`outcome=attention&repository=${REPOS[1]}`)).toEqual([]);
    expect(await shown("outcome=sideways")).toEqual(["Web", "Api"]);
    const [rejected] = (await h.call("GET", "/api/occurrences?outcome=attention")).body.occurrences;
    expect(rejected).toMatchObject({ repository: REPOS[0], outcome: "attention" });
  });
});

test("/tokens arrives with tokens embedded, without secrets or hashes, and stored text can't break out; signed out it is the login page", async () => {
  h = await harness();
  const created = await h.call("POST", "/api/tokens", { name: "</script><img src=x onerror=alert(1)>$`", permissions: { read: "own" }, repositories: null });
  const [{ token_hash: hash }] = await h.sql("SELECT token_hash FROM api_tokens") as [{ token_hash: string }];

  const page = await h.call("GET", "/tokens");
  expect(page.status).toBe(200);
  expect(firstView(page.text).tokens).toEqual([created.body.token]);
  expect(page.text).not.toContain(created.body.secret);
  expect(page.text).not.toContain(hash);

  const signedOut = await h.app.fetch(new Request("http://scheduler.test/tokens"));
  const login = await signedOut.text();
  expect(login).toContain('action="/login"');
  expect(login).not.toContain('id="first-view"');
});

test("every entry page advertises the same installable app, whose launch URL and icons work without a session", async () => {
  h = await harness();
  const signedOut = await h.app.fetch(new Request("http://scheduler.test/"));
  const pages = [await signedOut.text()];
  for (const path of ["/", "/history", "/tokens"]) pages.push((await h.call("GET", path)).text);
  for (const html of pages) {
    expect(html).toContain('content="width=device-width, initial-scale=1, viewport-fit=contain"');
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
  }
  const response = await h.app.fetch(new Request("http://scheduler.test/manifest.webmanifest"));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/manifest+json");
  const manifest = await response.json();
  expect(manifest.display).toBe("standalone");
  expect(manifest.scope).toBe("/");
  expect(manifest.id).toBe("/");
  const launch = await h.app.fetch(new Request(new URL(manifest.start_url, "http://scheduler.test")));
  expect(await launch.text()).toContain('action="/login"');
  for (const size of [192, 512]) {
    const icon = manifest.icons.find((icon: { sizes: string }) => icon.sizes === `${size}x${size}`);
    expect(icon).toBeDefined();
    const asset = await h.app.fetch(new Request(new URL(icon.src, "http://scheduler.test")));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/png");
    const png = new DataView(await asset.arrayBuffer());
    expect(png.getUint32(16)).toBe(size);
    expect(png.getUint32(20)).toBe(size);
  }
});

test("every page has the same sidebar, marking itself or its section as the current page", async () => {
  h = await harness();
  const sidebar = async (path: string) => (await h.call("GET", path)).text.match(/<aside.*?<\/aside>/s)?.[0] ?? "";
  // Every link names itself, since narrow widths hide the visible label.
  const link = (path: string, label: string, current = false) => `<a href="${path}" aria-label="${label}" title="${label}"${current ? ' aria-current="page"' : ""}><svg aria-hidden="true"><use href="#i-`;
  const schedules = await sidebar("/");
  expect(schedules).toContain(link("/", "Schedules", true));
  expect(schedules).toContain(link("/history", "History"));
  // Tokens and the webhook are one entry, Settings, current on both.
  expect(schedules).toContain(link("/tokens", "Settings"));
  expect(schedules).not.toContain('href="/webhook"');
  expect(schedules).toContain('action="/logout"');
  for (const [path, current, label] of [["/history", "/history", "History"], ["/tokens", "/tokens", "Settings"], ["/webhook", "/tokens", "Settings"]]) {
    const page = await sidebar(path!);
    expect(page).toContain(link(current!, label!, true));
    expect(page.replace(' aria-current="page"', "")).toBe(schedules.replace(' aria-current="page"', ""));
  }
  // Each settings page has tabs for all of them, marking itself, and after them the way to sign out, which a tab bar has no room for.
  const tabs = (await h.call("GET", "/webhook")).text.match(/<nav class="subnav"[^]*?<\/nav>/)?.[0] ?? "";
  expect(tabs).toStartWith('<nav class="subnav" aria-label="Settings"><a href="/tokens">Tokens</a><a href="/webhook" aria-current="page">Webhook</a>');
  expect(tabs).toContain('action="/logout"');
  expect((await h.call("GET", "/")).text).not.toContain('class="subnav"');
});

test.each(["/", "/history", "/runs", "/releases", "/tokens", "/webhook"])("the icons %s uses are in the page itself, so they need no request", async (path) => {
  h = await harness();
  const { text } = await h.call("GET", path);
  const icons = [...text.matchAll(/<use href="([^"]+)"/g)].map((m) => m[1]!);
  expect(icons.length).toBeGreaterThan(0);
  for (const icon of icons) expect([icon, text.includes(`<symbol id="${icon.replace(/^#/, "")}"`)]).toEqual([icon, true]);
});

test.each(["/", "/history", "/tokens"])("the scripts %s loads are served, including what they import", async (path) => {
  h = await harness();
  const [, entry] = (await h.call("GET", path)).text.match(/<script type="module" src="([^"]+)"/) ?? [];
  const script = await h.call("GET", entry ?? "/missing");
  expect(script.status).toBe(200);
  const imported = await h.call("GET", script.text.match(/from "\.(\/[^"]+)"/)?.[1] ?? "/missing");
  expect(imported.status).toBe(200);
  expect(imported.headers.get("content-type")).toBe("text/javascript");
});

test("operator streams carry scoped changes, token streams stay opaque", async () => {
  h = await harness();
  const created = await h.call("POST", "/api/tokens", { name: "agent", permissions: { read: "own" }, repositories: [REPOS[1]] });
  const initial = firstView((await h.call("GET", "/")).text);
  const open = async (secret: string) => (await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", {
    headers: { authorization: `Bearer ${secret}` },
  }))).body!.getReader();
  reader = await open(OPERATOR_TOKEN);
  const parse = (chunk: string) => JSON.parse(chunk.split("data: ")[1]!);
  const greeting = await next();
  expect(greeting).toContain("event: sync");
  expect(parse(greeting).revision).toBe(initial.revision);
  const restricted = await open(created.body.secret);
  try {
    expect(decoder.decode((await restricted.read()).value)).toBe("retry: 3000\n\n");
    await h.tick();
    expect(parse(await next()).changes).toEqual([{ resource: "tokens" }]);
    await restricted.read();
    const s = await h.createSchedule();
    const event = parse(await next());
    expect(event.previous).not.toBe(initial.revision);
    expect(event.changes).toContainEqual({ resource: "schedules", id: s.id });
    expect(decoder.decode((await restricted.read()).value)).toMatch(/^event: change\ndata: [0-9]+\n\n$/);
    await h.call("POST", `/api/schedules/${s.id}/trigger`);
    const triggered = parse(await next());
    expect(triggered.previous).toBe(event.revision);
    expect(triggered.changes).toContainEqual({ resource: "attempts", id: s.id });
    expect(triggered.changes).toContainEqual({ resource: "runs", repository: REPOS[0] });
  } finally {
    await restricted.cancel();
  }
});

test("revisions go on after a restart, and a page that reconnects is told exactly what it missed", async () => {
  h = await harness();
  const revision = async () => firstView((await h.call("GET", "/")).text).revision as string;
  /** What a page that last heard `since` is told on connecting; undefined says to read everything. */
  const missed = async (since: string, headers: Record<string, string> = {}) => {
    const url = `http://scheduler.test/api/events?scoped=1&since=${encodeURIComponent(since)}`;
    const stream = (await h.app.fetch(new Request(url, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, ...headers } }))).body!.getReader();
    const greeting = decoder.decode((await stream.read()).value);
    await stream.cancel();
    return JSON.parse(greeting.split("data: ")[1]!).changes;
  };
  const first = await revision();
  const { id } = await h.createSchedule();
  const last = await revision();
  await h.restart();
  expect(await revision()).toBe(last);
  expect(await missed(last)).toEqual([]);
  await h.call("POST", `/api/schedules/${id}/pause`);
  expect(await missed(last)).toEqual([{ resource: "schedules", id }]);
  // A browser that reconnects by itself asks with its first address, and names the last event it got.
  expect(await missed(first, { "last-event-id": await revision() })).toEqual([]);
  // A log with other numbers is another database's, and one that no longer reaches back cannot say.
  expect(await missed(last.replace(/^[^:]+/, "another"))).toBeUndefined();
  await h.app.store.record(Array.from({ length: CHANGES_KEPT }, (_, n) => ({ resource: "runs", id: n })));
  await h.call("DELETE", `/api/schedules/${id}`);
  expect(await missed(last)).toBeUndefined();
  expect(await missed(await revision())).toEqual([]);
});

test("an API answer carries the revision its request arrived at, even when something changes before GitHub answers", async () => {
  h = await harness();
  const { revision } = firstView((await h.call("GET", "/")).text);
  const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs`);
  const pending = h.call("GET", `/api/runs?repository=${REPOS[0]}`);
  await hold.captured;
  await h.createSchedule();
  hold.release();
  const changed = firstView((await h.call("GET", "/")).text).revision;
  expect(changed).not.toBe(revision);
  expect((await pending).headers.get("x-scheduler-revision")).toBe(revision);
  expect((await h.call("GET", "/api/schedules")).headers.get("x-scheduler-revision")).toBe(changed);
});

test("review totals follow unknown attempts and return to zero without reloading the page", async () => {
  h = await harness();
  const a = await h.createSchedule();
  const b = await h.createSchedule({ repository: REPOS[1] });
  const res = await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  reader = res.body!.getReader();
  const count = async () => JSON.parse((await next()).split("data: ")[1]!).reviewCount;
  expect(await count()).toBe(0);
  const ids = [];
  for (const schedule of [a, b]) {
    h.fake.faults.dispatch.push({ kind: "status", status: 500 });
    const result = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
    ids.push(result.body.occurrence.latestAttempt.id);
    expect(await count()).toBe(ids.length);
  }
  for (const [index, id] of ids.entries()) {
    await h.call("POST", `/api/attempts/${id}/resolve`, { outcome: "not_dispatched" });
    expect(await count()).toBe(1 - index);
  }
});

test("an open event stream is told about API writes and scheduler ticks that change something, and nothing else", async () => {
  h = await harness({ start: "2026-11-02T12:00:30Z" });
  const res = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  reader = res.body!.getReader();
  expect(await next()).toBe("retry: 3000\n\n");

  await h.createSchedule({ cron: "* * * * *" });
  expect(await next()).toStartWith("event: change\n");

  await h.tick(); // nothing is due yet
  h.clock.advance(10_000);
  await h.tick(); // nor ten seconds on: a tick with nothing to do writes nothing
  await h.call("GET", "/api/schedules");
  expect(await next()).toBe("timeout");

  h.clock.advance(MINUTE);
  await h.tick(); // the minute's occurrence is dispatched
  expect(await next()).toStartWith("event: change\n");
});

test("an open event stream learns of a token's new last-used time at the next tick", async () => {
  h = await harness();
  const created = await h.call("POST", "/api/tokens", { name: "agent", repositories: null });
  const res = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  reader = res.body!.getReader();
  await next(); // the retry line

  await h.tick();
  expect(await next()).toBe("timeout");

  await h.call("GET", "/api/meta", undefined, { authorization: `Bearer ${created.body.secret}` });
  await h.tick();
  expect(await next()).toStartWith("event: change\n");
});

test("the event stream requires the operator credential", async () => {
  h = await harness();
  expect((await h.app.fetch(new Request("http://scheduler.test/api/events"))).status).toBe(401);
});
