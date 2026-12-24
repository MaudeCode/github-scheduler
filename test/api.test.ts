import { afterEach, describe, expect, test } from "bun:test";
import { Logger } from "../src/log";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const VALID = { name: "Nightly", repository: REPOS[0], workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC", inputs: {} };

describe("authentication", () => {
  test("API and UI require the operator credential; health endpoints do not", async () => {
    h = await harness();
    expect((await h.call("GET", "/healthz", undefined, { authorization: "" })).status).toBe(200);
    expect((await h.call("GET", "/api/meta")).body.version).toBe("0.0.0-dev");
    expect((await h.call("GET", "/readyz", undefined, { authorization: "" })).status).toBe(200);
    expect((await h.call("GET", "/api/schedules", undefined, { authorization: "" })).status).toBe(401);
    expect((await h.call("GET", "/api/schedules", undefined, { authorization: "Bearer wrong-token-0123456789" })).status).toBe(401);
    for (const path of ["/", "/history"]) {
      const ui = await h.call("GET", path, undefined, { authorization: "" });
      expect(ui.text).toContain('action="/login"');
      expect(ui.text).toContain('href="/favicon.png"');
      expect(ui.text).not.toContain("/schedules.js");
      expect(ui.text).not.toContain('id="first-view"');
    }
    const icon = await h.app.fetch(new Request("http://scheduler.test/favicon.png"));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");

    const form = (token: string) =>
      h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token }) }));
    expect((await form("wrong-token-0123456789")).status).toBe(401);
    const signedIn = await form(OPERATOR_TOKEN);
    expect(signedIn.status).toBe(303);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    // Lax sends the valid session when returning through an external top-level link.
    expect(signedIn.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Lax; Max-Age=2592000");

    const session = { authorization: "", cookie };
    expect((await h.call("GET", "/", undefined, session)).text).toContain("/schedules.js");
    expect((await h.call("POST", "/api/schedules", VALID, { ...session, "content-type": "text/plain" })).status).toBe(415);
    expect((await h.call("POST", "/api/schedules", VALID, session)).status).toBe(201);
    await h.restart(); // an image update keeps the session
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(200);

    await h.app.fetch(new Request("http://scheduler.test/logout", { method: "POST", headers: { cookie } }));
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(401);

    const fresh = { authorization: "", cookie: (await form(OPERATOR_TOKEN)).headers.get("set-cookie")!.split(";")[0]! };
    h.clock.advance(30 * 24 * 60 * MINUTE);
    expect((await h.call("GET", "/api/schedules", undefined, fresh)).status).toBe(401);
  });
});

test("a release's file is kept for good at its own version's address, and not at all at another's", async () => {
  h = await harness({ env: { PIPELINE_VERSION: "2.0.0" } });
  const kept = async (path: string) => {
    const { status, headers } = await h.call("GET", path);
    return [status, headers.get("cache-control")];
  };
  // While an update rolls out, either release's copy may be asked for the other's.
  expect(await kept("/v/2.0.0/lib/api.js")).toEqual([200, "public, max-age=31536000, immutable"]);
  for (const other of ["2.0.1", "1.9.0", "2.0.0-rc.1"]) expect(await kept(`/v/${other}/lib/api.js`)).toEqual([200, "no-store"]);
  expect(await kept("/lib/api.js")).toEqual([200, "no-cache"]);
});

describe("schedule validation", () => {
  test.each([
    { field: "cron", patch: { cron: "61 * * * *" } },
    { field: "cron", patch: { cron: "0 0 3 * * *" } },
    { field: "cron", patch: { cron: "0 0 31 2 *" } },
    { field: "timezone", patch: { timezone: "Mars/Olympus" } },
    { field: "repository", patch: { repository: "example-org/unconfigured" } },
    { field: "workflow", patch: { workflow: "../secrets" } },
    { field: "ref", patch: { ref: "main..evil" } },
    { field: "inputs", patch: { inputs: ["a"] } },
    { field: "inputs", patch: { inputs: { nested: { a: 1 } } } },
    { field: "inputs", patch: { inputs: Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`k${i}`, "v"])) } },
    { field: "name", patch: { name: "" } },
  ])("rejects invalid $field: $patch", async ({ field, patch }) => {
    h = await harness();
    const res = await h.call("POST", "/api/schedules", { ...VALID, ...patch });
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.fields)).toEqual([field]);
  });
});

describe("schedule management", () => {
  test("create, edit, pause, resume and delete schedules across two repositories", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const a = await h.createSchedule({ name: "API", repository: REPOS[0] });
    const b = await h.createSchedule({ name: "Web", repository: "EXAMPLE-ORG/WEB", timezone: "Asia/Tokyo" });
    expect(b).toMatchObject({ repository: REPOS[1], nextRunAt: "2026-11-02T18:00:00.000Z", nextRunLocal: "2026-11-03 03:00 Asia/Tokyo" });

    const edited = await h.call("PUT", `/api/schedules/${a.id}`, { ...VALID, name: "API nightly", workflow: "123456" });
    expect(edited.body.schedule).toMatchObject({ name: "API nightly", workflow: "123456" });
    expect((await h.call("POST", `/api/schedules/${a.id}/pause`)).body.schedule.enabled).toBe(false);
    expect((await h.call("POST", `/api/schedules/${a.id}/resume`)).body.schedule.enabled).toBe(true);

    const list = (await h.call("GET", "/api/schedules")).body.schedules;
    expect(list.map((s: any) => [s.name, s.repository])).toEqual([["API nightly", REPOS[0]], ["Web", REPOS[1]]]);

    expect((await h.call("DELETE", `/api/schedules/${b.id}`)).status).toBe(204);
    expect((await h.call("GET", `/api/schedules/${b.id}`)).status).toBe(404);
    expect((await h.call("POST", `/api/schedules/${b.id}/trigger`)).status).toBe(404);
  });
});

describe("secret handling", () => {
  test("configured and minted secrets never appear in API responses, logs or client assets", async () => {
    h = await harness();
    const bodies: string[] = [];
    const s = await h.createSchedule();
    for (const [method, path] of [
      ["POST", `/api/schedules/${s.id}/trigger`],
      ["GET", "/api/schedules"],
      ["GET", `/api/schedules/${s.id}`],
      ["GET", "/api/occurrences"],
      ["GET", "/api/meta"],
      ["GET", "/"],
      ["GET", "/history"],
      ["GET", "/app.js"],
      ["GET", "/common.js"],
      ["GET", "/history.js"],
      ["GET", "/style.css"],
    ] as const) {
      bodies.push((await h.call(method, path)).text);
    }
    h.fake.faults.dispatch.push({ kind: "status", status: 422, body: { message: "rejected" } });
    await h.call("POST", `/api/schedules/${s.id}/trigger`);
    bodies.push((await h.call("GET", "/api/occurrences")).text);

    const secrets = [OPERATOR_TOKEN, h.fake.privateKeyPem.split("\n")[1]!, ...h.fake.issuedTokens];
    expect(h.fake.issuedTokens.length).toBeGreaterThan(0);
    const exposed = [...bodies, ...h.logs].join("\n");
    for (const secret of secrets) expect(exposed).not.toContain(secret);
  });

  test("the logger redacts registered secrets and credential-named fields", () => {
    const lines: string[] = [];
    const log = new Logger((l) => lines.push(l));
    log.addSecret("ghs_secretvalue123");
    log.error("failed", { error: new Error("token ghs_secretvalue123 rejected"), authorization: "Bearer abc", nested: { privateKey: "pem" }, detail: `sent gsch_${"A-z_9".repeat(8)}abc twice` });
    expect(JSON.parse(lines[0]!)).toMatchObject({ error: "token [redacted] rejected", authorization: "[redacted]", nested: { privateKey: "[redacted]" }, detail: "sent [redacted] twice" });
  });
});

test("a session lasts while it is used: each visit starts its 30 days again, and one left unused ends", async () => {
  h = await harness();
  const DAY = 24 * 60 * 60_000;
  const signedIn = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
  const session = { authorization: "", cookie: signedIn.headers.get("set-cookie")!.split(";")[0]! };
  const visit = () => h.call("GET", "/", undefined, session);

  // Within a day of signing in there is nothing to renew, so the visit writes nothing and sends no cookie.
  expect((await visit()).headers.get("set-cookie")).toBeNull();

  // Twenty days on, a visit moves the expiry out and sends the cookie again at its full length.
  h.clock.advance(20 * DAY);
  expect((await visit()).headers.get("set-cookie")).toContain(`${session.cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);

  // So twenty days after that, past the first expiry, the session still stands. A page left open loads nothing
  // new, so the requests it makes renew the session as well.
  h.clock.advance(20 * DAY);
  const background = await h.call("GET", "/api/schedules", undefined, session);
  expect([background.status, background.headers.get("set-cookie")]).toEqual([200, expect.stringContaining("Max-Age=2592000")]);
  h.clock.advance(20 * DAY);
  expect((await visit()).text).toContain("/schedules.js");

  // Left alone for longer than the window, it is over.
  h.clock.advance(31 * DAY);
  expect((await visit()).text).toContain('action="/login"');
  expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(401);
});

test("SESSION_DAYS sets how long an unused session lasts, and a session of a day or less still renews with use", async () => {
  h = await harness({ env: { SESSION_DAYS: "1" } });
  const HOUR = 60 * 60_000;
  const signedIn = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
  expect(signedIn.headers.get("set-cookie")).toContain("Max-Age=86400");
  const session = { authorization: "", cookie: signedIn.headers.get("set-cookie")!.split(";")[0]! };
  // Used at hour 13, it runs to hour 37, so it is still good at hour 30, past its first expiry.
  h.clock.advance(13 * HOUR);
  expect((await h.call("GET", "/api/schedules", undefined, session)).headers.get("set-cookie")).toContain("Max-Age=86400");
  h.clock.advance(17 * HOUR);
  expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(200);
});
