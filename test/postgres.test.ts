import { afterEach, describe, expect, jest, test } from "bun:test";
import type { Socket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { TAG_LAST_RELEASE } from "../src/fake-github";
import { MINUTE, OPERATOR_TOKEN, POSTGRES, REPOS, emptyDatabase, harness, type Harness } from "./harness";

let h: Harness | undefined;
const after: (() => unknown)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  await h?.cleanup();
  h = undefined;
  for (const undo of after.splice(0).reverse()) await undo();
});

test("with Postgres unreachable the process exits and says why, without the password", async () => {
  const closed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = closed;
  closed.stop(true);
  const started = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { OPERATOR_TOKEN, DATABASE_URL: `postgres://pipeline:hunter2-hunter2@127.0.0.1:${port}/pipeline`, FAKE_GITHUB: "1", PORT: "0" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
  expect(err).toBe("Could not open the Postgres database that DATABASE_URL names: Failed to connect\n");
  expect(code).toBe(1);
  expect(out).not.toContain("hunter2");
});

test.each(["mysql://pipeline:hunter2-hunter2@db/pipeline", "hunter2-hunter2", ""])("a DATABASE_URL_FILE that holds no Postgres URL stops the start instead of choosing SQLite: %p", async (content) => {
  const dir = mkdtempSync(join(tmpdir(), "database-url-"));
  after.push(() => rmSync(dir, { recursive: true }));
  await Bun.write(join(dir, "url"), content);
  const load = () => loadConfig({ OPERATOR_TOKEN, FAKE_GITHUB: "1", DATABASE_URL_FILE: join(dir, "url") });
  expect(load).toThrow(new ConfigError("Invalid configuration:\n- DATABASE_URL (or DATABASE_URL_FILE) must be a postgres:// URL"));
});

/** What stands between an app and the server, and can take it away: refusing connections, or leaving them unanswered. */
async function between(url: string) {
  const target = new URL(url);
  type Link = { up?: Socket; early: Buffer[] };
  const links = new Set<Socket<Link>>();
  let silent = false;
  const listen = (port: number) => Bun.listen<Link>({
    hostname: "127.0.0.1", port, data: { early: [] },
    socket: {
      async open(down) {
        down.data = { early: [] };
        links.add(down);
        const up = await Bun.connect({ hostname: target.hostname, port: Number(target.port || 5432), socket: { data: (_, bytes) => void (silent || down.write(bytes)), close: () => void down.end() } });
        for (const bytes of down.data.early) up.write(bytes);
        down.data.up = up;
      },
      data(down, bytes) {
        if (silent) return;
        if (down.data.up) down.data.up.write(bytes);
        else down.data.early.push(Buffer.from(bytes));
      },
      close(down) {
        links.delete(down);
        down.data.up?.end();
      },
    },
  });
  let listener = listen(0);
  const { port } = listener;
  after.push(() => listener.stop(true));
  return {
    url: Object.assign(new URL(url), { hostname: "127.0.0.1", port: String(port) }).href,
    stop() {
      listener.stop(true);
      for (const link of links) link.terminate();
    },
    start: () => void (listener = listen(port)),
    silence: (on: boolean) => void (silent = on),
  };
}

describe.if(Boolean(POSTGRES))("on Postgres", () => {
  test("two copies started at once on an empty database migrate it once, and both serve", async () => {
    h = await harness();
    const { url, drop } = await emptyDatabase();
    after.push(drop);
    const copies = await Promise.all([h.start({ DATABASE_URL: url }), h.start({ DATABASE_URL: url })]);
    after.push(() => Promise.all(copies.map((copy) => copy.close())));
    expect([...(await copies[0]!.store.query("SELECT version FROM migrations", []))]).toEqual([{ version: 18 }, { version: 19 }, { version: 20 }, { version: 21 }]);
    await copies[0]!.store.addReleaseRepository(REPOS[0], 1);
    expect(await copies[1]!.store.listReleaseRepositories()).toEqual([REPOS[0]]);
    expect(copies[0]!.store.database).toBe(copies[1]!.store.database);
  });

  test("while the server is away requests get 503, and once it is back what GitHub did meanwhile is recorded", async () => {
    h = await harness({ start: "2026-11-02T02:59:55Z" });
    const server = await between(h.env.DATABASE_URL!);
    await h.restart({ DATABASE_URL: server.url });
    const schedule = await h.createSchedule();
    const status = async (path: string) => (await h!.call("GET", path)).status;

    // It goes away between a dispatch and its outcome.
    const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/workflows/nightly.yml/dispatches`);
    h.clock.advance(5_000);
    const tick = h.tick();
    await hold.captured;
    server.stop();
    hold.release();
    await tick;
    expect([await status("/readyz"), await status("/api/schedules"), await status("/"), await status("/healthz")]).toEqual([503, 503, 503, 200]);
    expect((await h.call("POST", "/api/webhook")).body).toEqual({ error: "The database is unavailable" });

    server.start();
    h.clock.advance(MINUTE);
    await h.tick();
    expect([await status("/readyz"), await status("/api/schedules")]).toEqual([200, 200]);
    expect((await h.history(schedule.id)).map((o) => o.latestAttempt.dispatch.state)).toEqual(["accepted"]);
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect(h.logs.join("\n")).not.toContain(new URL(POSTGRES!).password);
  });

  test("a release dispatched as the server goes away is found once it is back, and holds nothing up", async () => {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    await h.restart({ DATABASE_URL: server.url });
    h.fake.setWorkflows(REPOS[0], [TAG_LAST_RELEASE]);
    const sha = h.fake.commit(REPOS[0], "Fix a bug");
    const cut = async () => h!.call("POST", "/api/releases", { repository: REPOS[0], tag: "v1.1.0", sha });
    const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/workflows/release.yml/dispatches`);
    const cutting = cut();
    await hold.captured;
    server.stop();
    hold.release();
    expect((await cutting).status).toBe(503);
    server.start();
    await h.tick();
    expect(await cut()).toMatchObject({ status: 200, body: { release: { run: { id: h.fake.runs.at(-1)!.id } } } });
    expect(h.fake.dispatchRequests).toHaveLength(1);
  });

  test("a query that finds every connection taken gets 503, and there are never more than four", async () => {
    h = await harness();
    const { store } = h.app;
    const taken = Array.from({ length: 4 }, () => store.query("SELECT pg_sleep(1)", []));
    jest.useFakeTimers();
    const refused = h.call("GET", "/readyz");
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    jest.advanceTimersByTime(5_000);
    expect((await refused).status).toBe(503);
    jest.useRealTimers();
    await Promise.all(taken);
    await Promise.all(Array.from({ length: 20 }, () => store.leads()));
    expect([...(await store.query("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database()", []))]).toEqual([{ n: 4 }]);
  });

  test("a server that stops answering is given up on, and a new connection finds it once it answers", async () => {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    await h.restart({ DATABASE_URL: server.url });
    server.silence(true);
    jest.useFakeTimers();
    const unanswered = h.call("GET", "/api/schedules");
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    jest.advanceTimersByTime(15_000);
    expect((await unanswered).status).toBe(503);
    jest.useRealTimers();
    server.silence(false);
    expect((await h.call("GET", "/api/schedules")).status).toBe(200);
  });
});
