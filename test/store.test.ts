import { afterEach, expect, test } from "bun:test";
import { CHANGES_KEPT } from "../src/store";
import { MINUTE, POSTGRES, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

test("a write made during a transaction that rolls back is kept, and only it is logged", async () => {
  h = await harness();
  const { store } = h.app;
  const before = await store.revision();
  const wrote = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<never>();
  const undone = store.locked(async () => {
    await store.addReleaseRepository(REPOS[0], h.clock.now());
    wrote.resolve();
    await fail.promise;
  });
  await wrote.promise;
  // One is a single statement, the other a transaction of its own.
  const kept = Promise.all([store.insertSession("kept", "{}", h.clock.now() + MINUTE, h.clock.now()), store.addReleaseRepository(REPOS[1], h.clock.now())]);
  // Were they not to wait, they would be done by now, inside the other's transaction.
  await Promise.race([kept, Bun.sleep(20)]);
  fail.reject(new Error("rolled back"));
  await expect(undone).rejects.toThrow("rolled back");
  await kept;
  expect(await store.getSession("kept", h.clock.now())).toBe("{}");
  expect(await store.listReleaseRepositories()).toEqual([REPOS[1]]);
  expect(await store.changesBetween(before, await store.revision())).toEqual([{ resource: "releases", repository: REPOS[1] }]);
});

test("the change log keeps its newest entries and no more", async () => {
  h = await harness();
  const { store } = h.app;
  await store.record(Array.from({ length: CHANGES_KEPT }, (_, id) => ({ resource: "runs", id })));
  await store.record([{ resource: "tokens" }, { resource: "schedules" }]);
  const newest = await store.revision();
  expect(await h.sql("SELECT COUNT(*) AS n, MIN(revision) AS oldest, MAX(revision) AS newest FROM changes")).toEqual([{ n: CHANGES_KEPT, oldest: newest - CHANGES_KEPT + 1, newest }]);
});

test("a database from the release before the change log opens with every row", async () => {
  h = await harness({ demo: true, sqlite: true });
  const tables = (await h.sql("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT IN ('changes', 'change_counter', 'copies') ORDER BY name")).map((t) => t.name as string);
  const rows = async () => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await h.sql(`SELECT * FROM "${table}"`)])));
  await h.sql("DROP TABLE changes; DROP TABLE change_counter; DROP TABLE copies; ALTER TABLE attempts DROP COLUMN copy_id; ALTER TABLE webhook DROP COLUMN every_event; ALTER TABLE sessions DROP COLUMN renewing_until; PRAGMA user_version = 17;");
  const before = await rows();
  expect(before.schedules!.length).toBeGreaterThan(0);
  await h.restart();
  expect(await rows()).toMatchObject(before);
  expect(await h.app.store.revision()).toBe(0);
});

test("a database a later release has been at opens, works and keeps its number", async () => {
  h = await harness();
  await h.sql(POSTGRES ? "INSERT INTO migrations (version) VALUES (999)" : "PRAGMA user_version = 999");
  await h.restart();
  const s = await h.createSchedule();
  expect((await h.call("GET", `/api/schedules/${s.id}`)).status).toBe(200);
  expect(await h.sql(POSTGRES ? "SELECT MAX(version) AS user_version FROM migrations" : "PRAGMA user_version")).toEqual([{ user_version: 999 }]);
});

test("a sign-in past the limit takes the place of the oldest of its kind", async () => {
  h = await harness();
  const { store } = h.app;
  const now = h.clock.now();
  await store.saveSignIn("handoff", "other", "{}", now + 1, now, 2);
  for (const [i, key] of ["first", "second", "third"].entries()) await store.saveSignIn("login", key, key, now + 10 + i, now, 2);
  expect(await h.sql("SELECT key_hash FROM sign_ins ORDER BY expires_at")).toEqual([{ key_hash: "other" }, { key_hash: "second" }, { key_hash: "third" }]);
});
