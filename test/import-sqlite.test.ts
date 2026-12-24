import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COPIED, LEFT_OUT } from "../src/import-sqlite";
import { NO_PERMISSIONS, SCHEMA_VERSION } from "../src/store";
import { OPERATOR_TOKEN, POSTGRES, emptyDatabase, harness, onServer, type Harness } from "./harness";

let h: Harness;
const after: (() => unknown)[] = [];
afterEach(async () => {
  await h?.cleanup();
  for (const undo of after.splice(0).reverse()) await undo();
});

/** Run the command as someone would, with nothing else set. */
async function importSqlite(file: string, url: string) {
  const started = Bun.spawn([process.execPath, join(import.meta.dir, "../src/import-sqlite.ts"), file], { env: { DATABASE_URL: url }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
  return { out, err, code };
}

/** The demo world in an SQLite file that nothing has open any more. */
async function stopped() {
  h = await harness({ demo: true, sqlite: true });
  return { file: join(h.dir, "scheduler.sqlite"), stop: () => h.app.close() };
}

async function target() {
  const { url, drop } = await emptyDatabase();
  after.push(drop);
  return url;
}

/** Every row of every table, whatever order the database gives rows and columns in. */
async function rows(tables: string[]): Promise<Record<string, string[]>> {
  const sorted = (row: object) => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
  return Object.fromEntries(await Promise.all(tables.map(async (table) => [table, (await h.sql(`SELECT * FROM "${table}"`)).map(sorted).sort()])));
}

test("the import names every table there is, as copied or as left out", async () => {
  h = await harness();
  const tables = await h.sql(POSTGRES ? "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'" : "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  expect(tables.map((t) => t.name).filter((name) => ![...COPIED, ...LEFT_OUT].includes(name))).toEqual([]);
});

test.each([
  [SCHEMA_VERSION - 1, "Start this release on it once without DATABASE_URL, stop it, and import again."],
  [SCHEMA_VERSION + 1, "Import it with that release."],
])("a file whose schema is number %d is refused with what to do", async (version, todo) => {
  const { file, stop } = await stopped();
  await h.sql(`PRAGMA user_version = ${version}`);
  await stop();
  const { out, err, code } = await importSqlite(file, "postgres://pipeline@127.0.0.1:1/never-asked");
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toContain(todo);
});

describe.if(Boolean(POSTGRES))("into Postgres", () => {
  test("the demo world reads the same afterwards, its credentials work, IDs go on above the highest, and a second import is refused", async () => {
    const { file, stop } = await stopped();
    const issued = await h.call("POST", "/api/tokens", { name: "importer", permissions: { ...NO_PERMISSIONS, read: "all" }, repositories: null, limits: {} });
    const signedIn = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
    const apiToken = { authorization: `Bearer ${issued.body.secret}` };
    const session = { authorization: "", cookie: signedIn.headers.get("set-cookie")!.split(";")[0]! };
    const deleted = await h.createSchedule({ repository: "example-org/api" });
    await h.call("DELETE", `/api/schedules/${deleted.id}`);
    // What the demo world has none of, with more rows than are sent at once and a character Postgres does not store.
    await h.sql("INSERT INTO deployments (repository, workflow, title, run_id, after_run, created_at) VALUES ('example-org/api', 'deploy.yml', 'It''s \"déployé\"', 29000000001, 1, 1)");
    await h.sql("INSERT INTO starts (id, repository, started_at, number, workflow, tag, sha, known, run_id) VALUES ('s', 'example-org/api', 1, 1, 'release.yml', 'v1.0.0', 'a', '[1]', 29000000002)");
    await h.sql("INSERT INTO fixed_answers (repository, kind, key, source, answer) VALUES ('example-org/api', 'tag', 'a' || char(0), 's', '{}')");
    await h.sql("INSERT INTO rate_limits (installation, ends_at) VALUES (1, 1)");
    await h.sql(`INSERT INTO github_usage (hour, cause, answer, n) WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM h WHERE n < 250) SELECT n, 'page', '200', n FROM h`);
    const answers = () => Promise.all([
      ...["/api/schedules", "/api/occurrences?limit=500", "/api/tokens", "/api/release-repositories", "/api/webhook"].map((path) => h.call("GET", path)),
      h.call("GET", "/api/schedules", undefined, apiToken),
      h.call("GET", "/api/schedules", undefined, session),
    ].map(async (call) => (({ status, body }) => ({ status, body }))(await call)));
    await answers(); // The token's first use is recorded.
    const before = { answers: await answers(), rows: await rows(COPIED) };
    expect(before.answers.map(({ status }) => status)).toEqual(Array(7).fill(200));
    expect(COPIED.filter((table) => !before.rows[table]!.length)).toEqual([]);
    await stop();

    const url = await target();
    const { out, err, code } = await importSqlite(file, url);
    expect({ err, code }).toEqual({ err: "", code: 0 });
    // Counts and no values.
    expect(out.trim().split("\n")).toEqual([...COPIED.map((table) => `${table.padEnd(22)}${before.rows[table]!.length}`), `Imported ${file} into Postgres. Every count matches.`]);
    await h.restart({ DATABASE_URL: url });
    expect(await rows(COPIED)).toEqual({ ...before.rows, fixed_answers: before.rows.fixed_answers!.map((row) => row.replace("\\u0000", "\ufffd")) });
    expect(await answers()).toEqual(before.answers);
    expect((await h.createSchedule({ repository: "example-org/api" })).id).toBeGreaterThan(deleted.id);

    const held = await rows(COPIED);
    const again = await importSqlite(file, url);
    expect(again).toEqual({ out: "", code: 1, err: "The Postgres database already holds data (in api_tokens). Import into an empty one.\nNothing was imported.\n" });
    expect(await rows(COPIED)).toEqual(held);
  });

  test("a failure half-way leaves the database empty and the file as it was, and quotes no value", async () => {
    const { file, stop } = await stopped();
    await stop();
    const source = new Database(file);
    source.run("PRAGMA foreign_keys = OFF");
    source.run("UPDATE attempts SET occurrence_id = 987654 WHERE id = (SELECT MAX(id) FROM attempts)");
    source.close();
    const bytes = readFileSync(file);

    const url = await target();
    expect(await importSqlite(file, url)).toEqual({ out: "", code: 1, err: "Could not copy attempts (error 23503).\nNothing was imported.\n" });
    // Not even the schema that schedules and occurrences were already copied into.
    await onServer("CREATE TABLE schedules (id INT)", url);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });
});
