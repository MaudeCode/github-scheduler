import { join } from "node:path";
import { Auth } from "./auth";
import type { Config } from "./config";
import { GitHubClient, GitHubError } from "./github";
import { Logger } from "./log";
import { occurrenceViews, scheduleView } from "./projection";
import { CATCH_UP_MS, Scheduler } from "./scheduler";
import { Store } from "./store";
import { validateSchedule } from "./validation";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const STATIC: Record<string, string> = { "/app.js": "text/javascript", "/style.css": "text/css" };
const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export type AppOptions = { config: Config; now?: () => number; log?: Logger };
export type App = ReturnType<typeof createApp>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? status));
  }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers });

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, { error: "Request body is not valid JSON" });
  }
}

function id(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, { error: "Not found" });
  return n;
}

export function createApp({ config, now = Date.now, log = new Logger(undefined, now) }: AppOptions) {
  log.addSecret(config.operatorToken);
  log.addSecret(config.github.privateKey);
  const store = new Store(config.dbPath);
  const github = new GitHubClient({ ...config.github, timeoutMs: config.dispatchTimeoutMs, now, log });
  const scheduler = new Scheduler(store, github, now, log);
  const auth = new Auth(config.operatorToken, config.cookieSecure, now);
  const canonicalRepository = (r: string) => config.github.repositories.find((c) => c.toLowerCase() === r.toLowerCase()) ?? null;
  let lastTickAt: number | null = null;

  scheduler.recover();

  async function tick(): Promise<void> {
    try {
      await scheduler.tick();
      lastTickAt = now();
    } catch (err) {
      log.error("Scheduler tick failed", { error: err });
    }
  }

  function scheduleOr404(scheduleId: number) {
    const s = store.getSchedule(scheduleId);
    if (!s) throw new HttpError(404, { error: "Schedule not found" });
    return s;
  }

  function occurrenceResponse(occurrenceId: number, status = 200): Response {
    const o = store.getOccurrence(occurrenceId);
    if (!o) throw new HttpError(404, { error: "Occurrence not found" });
    return json({ occurrence: occurrenceViews(store, [o])[0] }, status);
  }

  function attemptOr404(attemptId: number) {
    const a = store.getAttempt(attemptId);
    if (!a) throw new HttpError(404, { error: "Attempt not found" });
    return a;
  }

  async function api(req: Request, path: string, url: URL): Promise<Response> {
    const method = req.method;
    const parts = path.split("/").slice(2); // ["schedules", "1", "pause"]
    const [resource, rawId, action] = parts;

    if (resource === "meta" && parts.length === 1 && method === "GET") {
      return json({
        repositories: config.github.repositories,
        timeZones: ["UTC", ...Intl.supportedValuesOf("timeZone")],
        catchUpMinutes: CATCH_UP_MS / 60_000,
      });
    }

    if (resource === "schedules" && parts.length === 1) {
      if (method === "GET") return json({ schedules: store.listSchedules().map((s) => scheduleView(store, s)) });
      if (method === "POST") {
        const v = validateSchedule(await readJson(req), canonicalRepository);
        if (!v.ok) return json({ error: "Invalid schedule", fields: v.errors }, 400);
        return json({ schedule: scheduleView(store, scheduleOr404(scheduler.create(v.value))) }, 201);
      }
    }

    if (resource === "schedules" && parts.length === 2) {
      const scheduleId = id(rawId);
      if (method === "GET") {
        const s = scheduleOr404(scheduleId);
        const occurrences = occurrenceViews(store, store.listOccurrences({ scheduleId, limit: 50 }));
        return json({ schedule: scheduleView(store, s), occurrences });
      }
      if (method === "PUT") {
        scheduleOr404(scheduleId);
        const v = validateSchedule(await readJson(req), canonicalRepository);
        if (!v.ok) return json({ error: "Invalid schedule", fields: v.errors }, 400);
        scheduler.update(scheduleId, v.value);
        return json({ schedule: scheduleView(store, scheduleOr404(scheduleId)) });
      }
      if (method === "DELETE") {
        if (!scheduler.delete(scheduleId)) throw new HttpError(404, { error: "Schedule not found" });
        return new Response(null, { status: 204 });
      }
    }

    if (resource === "schedules" && parts.length === 3 && method === "POST") {
      const scheduleId = id(rawId);
      if (action === "pause" || action === "resume") {
        const done = action === "pause" ? scheduler.pause(scheduleId) : scheduler.resume(scheduleId);
        if (!done) throw new HttpError(404, { error: "Schedule not found" });
        return json({ schedule: scheduleView(store, scheduleOr404(scheduleId)) });
      }
      if (action === "trigger") {
        const result = await scheduler.trigger(scheduleId);
        if (result === "not_found") throw new HttpError(404, { error: "Schedule not found" });
        if (result === "conflict") throw new HttpError(409, { error: "A manual trigger for this schedule is already in progress" });
        return occurrenceResponse(result.occurrenceId, 201);
      }
    }

    if (resource === "occurrences" && parts.length === 1 && method === "GET") {
      const scheduleParam = url.searchParams.get("scheduleId");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
      const rows = store.listOccurrences({ scheduleId: scheduleParam ? id(scheduleParam) : undefined, limit });
      return json({ occurrences: occurrenceViews(store, rows) });
    }

    if (resource === "attempts" && parts.length === 3 && method === "POST") {
      const attempt = attemptOr404(id(rawId));
      if (action === "reconcile") {
        if (attempt.runId !== null || !["unknown", "accepted"].includes(attempt.state)) {
          throw new HttpError(409, { error: "Only unknown or unlinked accepted attempts can be reconciled" });
        }
        await scheduler.reconcile(attempt);
        return occurrenceResponse(attempt.occurrenceId);
      }
      if (action === "resolve") {
        if (attempt.state !== "unknown") throw new HttpError(409, { error: "Only unknown attempts can be resolved" });
        const body = (await readJson(req)) as { outcome?: unknown; runId?: unknown };
        if (body.outcome === "not_dispatched") {
          store.resolveAttempt(attempt.id, now(), null);
        } else if (body.outcome === "dispatched" && Number.isSafeInteger(body.runId) && (body.runId as number) > 0) {
          let run;
          try {
            run = await github.getRun(attempt.request.repository, body.runId as number);
          } catch (err) {
            const status = err instanceof GitHubError && err.status === 404 ? 400 : 502;
            throw new HttpError(status, { error: `Could not read run ${body.runId}: ${(err as Error).message}` });
          }
          if (store.linkedRunIds().has(run.id)) throw new HttpError(409, { error: `Run ${run.id} is already linked to another attempt` });
          store.resolveAttempt(attempt.id, now(), { runId: run.id, runUrl: run.url, htmlUrl: run.htmlUrl });
        } else {
          throw new HttpError(400, { error: 'Send {"outcome":"not_dispatched"} or {"outcome":"dispatched","runId":<id>}' });
        }
        return occurrenceResponse(attempt.occurrenceId);
      }
    }

    throw new HttpError(404, { error: "Not found" });
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path === "/healthz") return json({ status: "ok" });
    if (path === "/readyz") {
      let ready = false;
      try {
        ready = store.ping();
      } catch {}
      return json(
        { status: ready ? "ready" : "not_ready", version: config.version, lastTickAt: lastTickAt && new Date(lastTickAt).toISOString() },
        ready ? 200 : 503,
      );
    }
    if (method === "GET" && STATIC[path]) {
      return new Response(Bun.file(join(PUBLIC_DIR, path.slice(1))), { headers: { "Content-Type": STATIC[path]! } });
    }
    if (method === "POST" && path === "/login") {
      const form = await req.formData().catch(() => null);
      const token = form?.get("token");
      if (typeof token === "string" && auth.checkToken(token)) {
        return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": auth.startSession() } });
      }
      log.warn("Rejected sign-in attempt");
      return page("login.html", 401, "Invalid token");
    }
    if (method === "POST" && path === "/logout") {
      return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": auth.endSession(req) } });
    }
    if (method === "GET" && path === "/") {
      return auth.authenticate(req) ? page("index.html") : page("login.html");
    }
    if (path.startsWith("/api/")) {
      const via = auth.authenticate(req);
      if (!via) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      // Browsers cannot send a cross-site JSON request without a CORS preflight, which this server never grants.
      if (via === "session" && method !== "GET" && !req.headers.get("content-type")?.startsWith("application/json")) {
        return json({ error: "Content-Type must be application/json" }, 415);
      }
      return api(req, path, url);
    }
    return json({ error: "Not found" }, 404);
  }

  async function page(file: string, status = 200, error?: string): Promise<Response> {
    let html = await Bun.file(join(PUBLIC_DIR, file)).text();
    if (error) html = html.replace("<!--error-->", `<p class="error" role="alert">${error}</p>`);
    return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  async function fetch(req: Request): Promise<Response> {
    const started = performance.now();
    const path = new URL(req.url).pathname;
    let res: Response;
    try {
      res = await route(req);
    } catch (err) {
      if (err instanceof HttpError) res = json(err.body, err.status);
      else {
        log.error("Request failed", { method: req.method, path, error: err });
        res = json({ error: "Internal error" }, 500);
      }
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    if (path !== "/healthz" && path !== "/readyz") {
      log.info("request", { method: req.method, path, status: res.status, ms: Math.round(performance.now() - started) });
    }
    return res;
  }

  return { fetch, tick, store, close: () => store.close() };
}
