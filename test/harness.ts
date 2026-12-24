import { SQL } from "bun";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type App } from "../src/app";
import { loadConfig } from "../src/config";
import { seedDemo } from "../src/demo";
import { FakeGitHub } from "../src/fake-github";
import { Logger } from "../src/log";

export const OPERATOR_TOKEN = "op-token-0123456789abcdef";
export const REPOS: [string, string] = ["example-org/api", "example-org/web"];
export const MINUTE = 60_000;

/** The Postgres server every harness gets a database of its own on, as a user who may create them; unset, each has an SQLite file. */
export const POSTGRES = process.env.TEST_DATABASE_URL;

/** Run one statement on that server, or on one database of it. */
export async function onServer(statement: string, url = POSTGRES!): Promise<void> {
  const server = new SQL(url, { adapter: "postgres", max: 1 });
  try {
    await server.unsafe(statement);
  } finally {
    await server.close();
  }
}

/** An empty Postgres database. */
export async function emptyDatabase() {
  const name = `pipeline_test_${randomBytes(6).toString("hex")}`;
  await onServer(`CREATE DATABASE ${name}`);
  return { url: Object.assign(new URL(POSTGRES!), { pathname: `/${name}` }).href, drop: () => onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}

/** Deterministic clock shared by the app and the fake GitHub API. */
export class Clock {
  t: number;
  constructor(iso: string) {
    this.t = Date.parse(iso);
  }
  now = () => this.t;
  set(iso: string) {
    this.t = Date.parse(iso);
  }
  advance(ms: number) {
    this.t += ms;
  }
}

export type Harness = Awaited<ReturnType<typeof harness>>;

/** A disposable database, a fake GitHub API, and a running app wired to both. */
export async function harness(opts: { start?: string; realTime?: boolean; repositories?: string[]; env?: Record<string, string>; /** Use the demo world (`FakeGitHub.demo`) and its Releases list. */ demo?: boolean; /** Reaches Cowtail. */ fetch?: typeof fetch; /** Always SQLite, for what is about a database of an earlier release. */ sqlite?: boolean } = {}) {
  const clock = new Clock(opts.start ?? "2026-11-02T12:00:00Z");
  const now = opts.realTime ? Date.now : clock.now;
  const repositories = opts.repositories ?? REPOS;
  const fake = opts.demo ? FakeGitHub.demo(now) : FakeGitHub.start(repositories, now);
  const dir = mkdtempSync(join(tmpdir(), "ghs-test-"));
  const postgres = POSTGRES && !opts.sqlite ? await emptyDatabase() : null;
  const logs: string[] = [];
  const env = {
    OPERATOR_TOKEN,
    GITHUB_APP_ID: fake.appId,
    GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem,
    GITHUB_API_URL: fake.url,
    DATA_DIR: dir,
    ...(postgres && { DATABASE_URL: postgres.url }),
    DISPATCH_TIMEOUT_SECONDS: "0.3",
    COOKIE_SECURE: "false",
    ...opts.env,
  };
  const apps: App[] = [];
  const start = async (overrides: Record<string, string> = {}) => {
    const app = await createApp({ config: loadConfig({ ...env, ...overrides }), now, log: new Logger((l) => logs.push(l), now), fetch: opts.fetch });
    apps.push(app);
    return app;
  };
  let app = await start();
  if (opts.demo) await seedDemo(app, fake, now());

  const caller = (to: () => App) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await to().fetch(
      new Request(`http://scheduler.test${path}`, {
        method,
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  const call = caller(() => app);

  return {
    clock,
    fake,
    dir,
    env,
    logs,
    get app() {
      return app;
    },
    /** Open a second app on the same database, as a restarted or overlapping process would. */
    start,
    /** A new process in place of the app. On SQLite nothing tells it that the old one is gone, as after a crash; on Postgres the old one says so, or it would be waited for. */
    async restart(overrides?: Record<string, string>) {
      if (postgres) await app.close().catch(() => {});
      app = await start(overrides);
      return app;
    },
    call,
    /** One of several apps on the database, to call and deliver to. */
    at: (copy: App) => ({ app: copy, call: caller(() => copy) }),
    /** Run SQL on the app's database as it stands, while the app has nothing of its own running. */
    sql: async (text: string, ...values: unknown[]): Promise<any[]> => [...(await app.store.query(text, values))],
    /** Differs once anything has been written to the database, but for a copy saying that it is there. */
    async writes(): Promise<unknown> {
      if (!postgres) return (await app.store.query("SELECT total_changes() AS n", []))[0]!.n;
      const tables = await app.store.query("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'copies'", []);
      // The transaction that wrote each row, which an update to the same values changes too.
      return app.store.query(tables.map(({ name }) => `SELECT '${name}' AS name, COUNT(*) AS n, MAX(xmin::text::bigint) AS last FROM ${name}`).join(" UNION ALL ") + " ORDER BY name", []).then((rows) => JSON.stringify([...rows]));
    },
    tick: () => app.tick(),
    async createSchedule(fields: Record<string, unknown> = {}) {
      const res = await call("POST", "/api/schedules", {
        name: "Nightly",
        repository: REPOS[0],
        workflow: "nightly.yml",
        ref: "main",
        cron: "0 3 * * *",
        timezone: "UTC",
        inputs: {},
        ...fields,
      });
      if (res.status !== 201) throw new Error(`create failed: ${res.text}`);
      return res.body.schedule;
    },
    async history(scheduleId?: number) {
      return (await call("GET", `/api/occurrences${scheduleId ? `?scheduleId=${scheduleId}` : ""}`)).body.occurrences as any[];
    },
    async cleanup() {
      for (const a of apps) await a.close().catch(() => {});
      await postgres?.drop();
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A delivery as GitHub sends one: the JSON body, signed with `secret`. */
export function deliver(h: Pick<Harness, "app">, secret: string, event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return h.app.fetch(
    new Request("http://scheduler.test/webhooks/github", { method: "POST", body, headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature } }),
  );
}
