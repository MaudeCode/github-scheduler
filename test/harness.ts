import { createHmac } from "node:crypto";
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
export async function harness(opts: { start?: string; realTime?: boolean; repositories?: string[]; env?: Record<string, string>; /** Use the demo world (`FakeGitHub.demo`) and its Releases list. */ demo?: boolean; /** Reaches Cowtail. */ fetch?: typeof fetch } = {}) {
  const clock = new Clock(opts.start ?? "2026-11-02T12:00:00Z");
  const now = opts.realTime ? Date.now : clock.now;
  const repositories = opts.repositories ?? REPOS;
  const fake = opts.demo ? FakeGitHub.demo(now) : FakeGitHub.start(repositories, now);
  const dir = mkdtempSync(join(tmpdir(), "ghs-test-"));
  const logs: string[] = [];
  const env = {
    OPERATOR_TOKEN,
    GITHUB_APP_ID: fake.appId,
    GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem,
    GITHUB_API_URL: fake.url,
    DATA_DIR: dir,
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

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.fetch(
      new Request(`http://scheduler.test${path}`, {
        method,
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  }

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
    async restart(overrides?: Record<string, string>) {
      app = await start(overrides);
      return app;
    },
    call,
    /** Run SQL on the app's database as it stands, while the app has nothing of its own running. */
    sql: async (text: string, ...values: unknown[]): Promise<any[]> => [...(await app.store.db.unsafe(text, values))],
    /** Rows the app has written since it opened its database. */
    writes: async (): Promise<number> => (await app.store.db.unsafe("SELECT total_changes() AS n"))[0].n,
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
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A delivery as GitHub sends one: the JSON body, signed with `secret`. */
export function deliver(h: Harness, secret: string, event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return h.app.fetch(
    new Request("http://scheduler.test/webhooks/github", { method: "POST", body, headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature } }),
  );
}
