import { afterEach, describe, expect, test } from "bun:test";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const EVERYTHING = { read: "all", create: true, edit: "all", pause: "all", trigger: "all", delete: "all", attempts: "all" };
const NO_PERMISSIONS = { read: "none", create: false, edit: "none", pause: "none", trigger: "none", delete: "none", attempts: "none" };
const FIELDS = { name: "Nightly", repository: REPOS[0], workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC", inputs: {} };

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

async function issue(permissions: object = {}, repositories: string[] | null = null, name = "agent") {
  const res = await h.call("POST", "/api/tokens", { name, permissions, repositories });
  expect(res.status).toBe(201);
  const secret = res.body.secret as string;
  return { id: res.body.token.id as number, secret, send: (method: string, path: string, body?: unknown) => h.call(method, path, body, bearer(secret)) };
}
type Token = Awaited<ReturnType<typeof issue>>;

const openStream = (secret: string) => h.app.fetch(new Request("http://scheduler.test/api/events", { headers: bearer(secret) }));

type Target = { scheduleId: number; attemptId: number };

/** A schedule with an attempt awaiting review, created by the given token or else the operator. */
async function target(creator?: Token, fields: object = {}): Promise<Target> {
  const body = { ...FIELDS, ...fields };
  const created = creator ? await creator.send("POST", "/api/schedules", body) : await h.call("POST", "/api/schedules", body);
  expect(created.status).toBe(201);
  h.fake.faults.dispatch.push({ kind: "status", status: 500 });
  const triggered = await h.call("POST", `/api/schedules/${created.body.schedule.id}/trigger`);
  h.clock.advance(MINUTE); // a second manual trigger needs its own instant
  return { scheduleId: created.body.schedule.id, attemptId: triggered.body.occurrence.latestAttempt.id };
}

/** Every action a token can take on an existing schedule, and the permission it needs. Delete comes last: it removes the attempts too. */
const ACTIONS = [
  { label: "read", permission: "read", run: (t: Token, x: Target) => t.send("GET", `/api/schedules/${x.scheduleId}`) },
  { label: "edit", permission: "edit", run: (t: Token, x: Target) => t.send("PUT", `/api/schedules/${x.scheduleId}`, { ...FIELDS, name: "Edited" }) },
  { label: "pause", permission: "pause", run: (t: Token, x: Target) => t.send("POST", `/api/schedules/${x.scheduleId}/pause`) },
  { label: "resume", permission: "pause", run: (t: Token, x: Target) => t.send("POST", `/api/schedules/${x.scheduleId}/resume`) },
  { label: "trigger", permission: "trigger", run: (t: Token, x: Target) => t.send("POST", `/api/schedules/${x.scheduleId}/trigger`) },
  { label: "reconcile", permission: "attempts", run: (t: Token, x: Target) => t.send("POST", `/api/attempts/${x.attemptId}/reconcile`) },
  { label: "resolve", permission: "attempts", run: (t: Token, x: Target) => t.send("POST", `/api/attempts/${x.attemptId}/resolve`, { outcome: "not_dispatched" }) },
  { label: "delete", permission: "delete", run: (t: Token, x: Target) => t.send("DELETE", `/api/schedules/${x.scheduleId}`) },
];

describe("issuing tokens", () => {
  test("the secret is returned once, only its hash is stored, and it never reaches listings or logs", async () => {
    h = harness();
    const res = await h.call("POST", "/api/tokens", { name: "agent", permissions: { read: "own" }, repositories: [REPOS[0].toUpperCase()] });
    expect(res.status).toBe(201);
    const secret = res.body.secret as string;
    expect(secret).toMatch(/^gsch_[A-Za-z0-9_-]{43}$/);
    expect(res.body.token).toEqual({
      id: expect.any(Number),
      name: "agent",
      permissions: { ...NO_PERMISSIONS, read: "own" },
      repositories: [REPOS[0]],
      createdAt: expect.any(String),
      lastUsedAt: null,
    });

    const [row] = h.app.store.db.query("SELECT * FROM api_tokens").all() as Record<string, unknown>[];
    expect(row!.token_hash).toBe(new Bun.CryptoHasher("sha256").update(secret).digest("hex"));
    expect(Object.values(row!)).not.toContain(secret);

    const listed = await h.call("GET", "/api/tokens");
    expect(listed.body.tokens).toEqual([res.body.token]);
    expect(listed.text).not.toContain(secret);
    expect(listed.text).not.toContain(row!.token_hash as string);
    expect(h.logs.join("\n")).not.toContain(secret);
  });
});

describe("authentication", () => {
  test("a token authenticates on /api only; a wrong or revoked secret gets 401", async () => {
    h = harness();
    const t = await issue();
    expect((await t.send("GET", "/api/meta")).status).toBe(200);

    const login = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: t.secret }) }));
    expect(login.status).toBe(401);
    expect(login.headers.get("set-cookie")).toBeNull();
    for (const path of ["/", "/history", "/tokens"]) {
      const page = await t.send("GET", path);
      expect(page.text).toContain('action="/login"');
      expect(page.text).not.toContain('id="first-view"');
    }

    const wrong = await h.call("GET", "/api/meta", undefined, bearer(`gsch_${"x".repeat(43)}`));
    expect(wrong.status).toBe(401);
    expect((await h.call("DELETE", `/api/tokens/${t.id}`)).status).toBe(204);
    expect((await t.send("GET", "/api/meta")).status).toBe(401);
  });

  test("meta reports the token and only its repositories", async () => {
    h = harness();
    const t = await issue({}, [REPOS[1]]);
    const meta = await t.send("GET", "/api/meta");
    expect(meta.body.session).toEqual({ method: "apiToken", label: "Token agent" });
    expect(meta.body.repositories).toEqual([REPOS[1]]);
    expect((await h.call("GET", "/api/meta")).body.repositories).toEqual(REPOS);
  });
});

describe("permissions", () => {
  test("a token with no permissions gets 403 naming the permission, but can use meta and cron preview", async () => {
    h = harness();
    const t = await issue();
    const x = await target();
    const gated: [string, string, string, unknown?][] = [
      ["read", "GET", "/api/schedules"],
      ["read", "GET", "/api/occurrences"],
      ["read", "GET", "/api/events"],
      ["read", "GET", `/api/schedules/${x.scheduleId}`],
      ["create", "POST", "/api/schedules", FIELDS],
      ["edit", "PUT", `/api/schedules/${x.scheduleId}`, FIELDS],
      ["pause", "POST", `/api/schedules/${x.scheduleId}/pause`],
      ["pause", "POST", `/api/schedules/${x.scheduleId}/resume`],
      ["trigger", "POST", `/api/schedules/${x.scheduleId}/trigger`],
      ["delete", "DELETE", `/api/schedules/${x.scheduleId}`],
      ["attempts", "POST", `/api/attempts/${x.attemptId}/reconcile`],
      ["attempts", "POST", `/api/attempts/${x.attemptId}/resolve`, { outcome: "not_dispatched" }],
      ["create or edit", "GET", `/api/workflows?repository=${REPOS[0]}`],
      ["create or edit", "GET", `/api/refs?repository=${REPOS[0]}`],
    ];
    for (const [permission, method, path, body] of gated) {
      const res = await t.send(method, path, body);
      expect([path, res.status]).toEqual([path, 403]);
      expect(res.body.error).toContain(`${permission} permission`);
    }
    expect((await t.send("GET", "/api/meta")).status).toBe(200);
    expect((await t.send("GET", "/api/cron-preview?cron=0+3+*+*+*&timezone=UTC")).status).toBe(200);
  });

  test("create controls creating, and the workflow and ref lists need create or edit", async () => {
    h = harness();
    expect((await (await issue({ edit: "all" }, null, "edit-only")).send("POST", "/api/schedules", FIELDS)).status).toBe(403);
    for (const [name, permissions] of [["creator", { create: true }], ["editor", { edit: "own" }]] as const) {
      const t = await issue(permissions, null, name);
      for (const route of ["workflows", "refs"]) expect((await t.send("GET", `/api/${route}?repository=${REPOS[0]}`)).status).toBe(200);
    }

    const creator = await issue({ create: true }, null, "maker");
    const created = await creator.send("POST", "/api/schedules", FIELDS);
    expect(created.status).toBe(201);
    expect(created.body.schedule.createdByToken).toEqual({ name: "maker", revoked: false });
  });

  describe.each(ACTIONS)("$label", ({ permission, run }) => {
    // Every other action needs the schedule to be readable first, so read stays open while its permission is under test.
    const grant = (scope: string) => ({ create: true, ...(permission === "read" ? {} : { read: "all" }), [permission]: scope });

    test("none denies on any schedule", async () => {
      h = harness();
      const t = await issue(grant("none"));
      for (const x of [await target(t), await target()]) {
        const res = await run(t, x);
        expect(res.status).toBe(403);
        expect(res.body.error).toContain(`${permission} permission`);
      }
    });

    test("own allows only schedules this token created", async () => {
      h = harness();
      const t = await issue(grant("own"));
      const other = await target();
      const denied = await run(t, other);
      expect(denied.status).toBe(permission === "read" ? 404 : 403);
      expect((await run(t, await target(t))).status).toBeLessThan(300);
    });

    test("all allows others' schedules within its repositories", async () => {
      h = harness();
      const t = await issue(grant("all"), [REPOS[0]]);
      expect((await run(t, await target())).status).toBeLessThan(300);
      expect((await run(t, await target(t))).status).toBeLessThan(300);
    });
  });

  test("a schedule it can't read is 404, the same as a missing one; one it can read but can't act on is 403; neither changes it", async () => {
    h = harness();
    const other = await target();
    const missing = { scheduleId: 999_999, attemptId: 999_999 };
    const state = async () => [(await h.call("GET", `/api/schedules/${other.scheduleId}`)).text, h.fake.dispatchRequests.length];
    const before = await state();

    const blind = await issue({ ...EVERYTHING, read: "own" }, null, "blind");
    const stranger = await issue(EVERYTHING, [REPOS[1]], "stranger");
    const reader = await issue({ read: "all", edit: "own", pause: "own", trigger: "own", delete: "own", attempts: "own" }, null, "reader");
    for (const { label, permission, run } of ACTIONS) {
      for (const t of [blind, stranger]) {
        const hidden = await run(t, other);
        const absent = await run(t, missing);
        expect([label, hidden.status, hidden.body]).toEqual([label, 404, absent.body]);
      }
      if (permission === "read") continue;
      const refused = await run(reader, other);
      expect([label, refused.status]).toEqual([label, 403]);
      expect(refused.body.error).toContain(`${permission} permission`);
    }
    expect(await state()).toEqual(before);
  });

  test("lists hold only what read covers, and a limit counts what the token can see", async () => {
    h = harness();
    const t = await issue({ read: "own", create: true });
    const own = await target(t, { name: "Mine" });
    const other = await target(undefined, { name: "Theirs" });

    expect((await t.send("GET", "/api/schedules")).body.schedules.map((s: { id: number }) => s.id)).toEqual([own.scheduleId]);
    const history = await t.send("GET", "/api/occurrences?limit=1");
    expect(history.body.occurrences.map((o: { scheduleId: number }) => o.scheduleId)).toEqual([own.scheduleId]);
    expect((await t.send("GET", `/api/occurrences?scheduleId=${other.scheduleId}`)).body.occurrences).toEqual([]);
  });
});

describe("repository limits", () => {
  test("a limited token can't reach another repository even with every permission", async () => {
    h = harness();
    const t = await issue(EVERYTHING, [REPOS[0]]);
    const inside = await target();
    const outside = await target(undefined, { repository: REPOS[1], name: "Outside" });

    expect((await t.send("GET", "/api/schedules")).body.schedules.map((s: { id: number }) => s.id)).toEqual([inside.scheduleId]);
    const history = await t.send("GET", "/api/occurrences");
    expect(new Set(history.body.occurrences.map((o: { scheduleId: number }) => o.scheduleId))).toEqual(new Set([inside.scheduleId]));
    for (const { label, run } of ACTIONS) {
      expect([label, (await run(t, outside)).status]).toEqual([label, 404]);
    }

    for (const [method, path] of [["POST", "/api/schedules"], ["PUT", `/api/schedules/${inside.scheduleId}`]] as const) {
      const res = await t.send(method, path, { ...FIELDS, repository: REPOS[1] });
      expect(res.status).toBe(400);
      expect(Object.keys(res.body.fields)).toEqual(["repository"]);
    }

    for (const route of ["workflows", "refs"]) {
      expect((await t.send("GET", `/api/${route}?repository=${REPOS[0]}`)).status).toBe(200);
      const refused = await t.send("GET", `/api/${route}?repository=${REPOS[1]}`);
      expect(refused.status).toBe(404);
      expect(refused.body.error).toContain("not installed");
    }
  });

  test("an attempt that dispatched to another repository is out of reach after its schedule moves", async () => {
    h = harness();
    const t = await issue(EVERYTHING, [REPOS[1]]);
    const moved = await target();
    expect((await h.call("PUT", `/api/schedules/${moved.scheduleId}`, { ...FIELDS, repository: REPOS[1] })).status).toBe(200);
    expect((await t.send("POST", `/api/attempts/${moved.attemptId}/resolve`, { outcome: "not_dispatched" })).status).toBe(404);
    expect((await h.call("POST", `/api/attempts/${moved.attemptId}/resolve`, { outcome: "not_dispatched" })).status).toBe(200);
  });

  test("a token with every permission and no list does everything the operator can, except managing tokens", async () => {
    h = harness();
    const t = await issue(EVERYTHING);
    expect((await t.send("GET", "/api/meta")).body.repositories).toEqual(REPOS);
    for (const repository of REPOS) {
      for (const route of ["workflows", "refs"]) expect((await t.send("GET", `/api/${route}?repository=${repository}`)).status).toBe(200);
      const x = await target(t, { repository, name: repository });
      for (const { label, run } of ACTIONS) expect([label, (await run(t, x)).status < 300]).toEqual([label, true]);
    }
    const other = await target();
    for (const { label, run } of ACTIONS) expect([label, (await run(t, other)).status < 300]).toEqual([label, true]);
    expect((await t.send("GET", "/api/schedules")).status).toBe(200);
    expect((await t.send("GET", "/api/occurrences")).status).toBe(200);

    const stream = await openStream(t.secret);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    await stream.body!.cancel();

    for (const [method, path, body] of [
      ["GET", "/api/tokens"],
      ["POST", "/api/tokens", { name: "escalated", permissions: EVERYTHING, repositories: null }],
      ["PUT", `/api/tokens/${t.id}`, { name: "agent", permissions: EVERYTHING, repositories: null }],
      ["POST", `/api/tokens/${t.id}/regenerate`],
      ["DELETE", `/api/tokens/${t.id}`],
    ] as const) {
      expect([method, path, (await t.send(method, path, body)).status]).toEqual([method, path, 403]);
    }
    expect((await h.call("GET", "/api/tokens")).body.tokens.map((x: { name: string }) => x.name)).toEqual(["agent"]);
  });
});

describe("managing tokens", () => {
  test("changing a token takes effect on its next request", async () => {
    h = harness();
    const t = await issue({ read: "all" }, null);
    const x = await target();
    expect((await t.send("GET", `/api/schedules/${x.scheduleId}`)).status).toBe(200);

    const changed = await h.call("PUT", `/api/tokens/${t.id}`, { name: "renamed", permissions: { read: "all" }, repositories: [REPOS[1]] });
    expect(changed.body.token).toMatchObject({ id: t.id, name: "renamed", repositories: [REPOS[1]] });
    expect(changed.body.secret).toBeUndefined();
    expect((await t.send("GET", `/api/schedules/${x.scheduleId}`)).status).toBe(404);
    expect((await t.send("GET", "/api/meta")).body.session.label).toBe("Token renamed");

    await h.call("PUT", `/api/tokens/${t.id}`, { name: "renamed", repositories: null });
    expect((await t.send("GET", `/api/schedules/${x.scheduleId}`)).status).toBe(403);
    expect((await h.call("PUT", "/api/tokens/999999", { name: "ghost", repositories: null })).status).toBe(404);
  });

  test("regenerating invalidates the old secret at once and keeps the ID, settings and ownership", async () => {
    h = harness();
    const t = await issue({ read: "own", create: true, trigger: "own" }, [REPOS[0]]);
    const own = await target(t);

    const res = await h.call("POST", `/api/tokens/${t.id}/regenerate`);
    expect(res.status).toBe(200);
    expect(res.body.secret).toMatch(/^gsch_/);
    expect(res.body.secret).not.toBe(t.secret);
    expect(res.body.token).toMatchObject({ id: t.id, name: "agent", repositories: [REPOS[0]], permissions: { read: "own", create: true, trigger: "own" } });

    expect((await t.send("GET", `/api/schedules/${own.scheduleId}`)).status).toBe(401);
    const again = await h.call("POST", `/api/schedules/${own.scheduleId}/trigger`, undefined, bearer(res.body.secret));
    expect(again.status).toBe(201);
  });

  test("revoking invalidates the secret at once, leaves its schedules running under its name, and frees the name", async () => {
    h = harness({ start: "2026-11-02T12:00:30Z" });
    const t = await issue({ create: true }, null);
    const s = (await t.send("POST", "/api/schedules", { ...FIELDS, cron: "* * * * *" })).body.schedule;

    expect((await h.call("DELETE", `/api/tokens/${t.id}`)).status).toBe(204);
    expect((await h.call("DELETE", `/api/tokens/${t.id}`)).status).toBe(404);
    expect((await h.call("POST", `/api/tokens/${t.id}/regenerate`)).status).toBe(404);
    expect((await t.send("GET", "/api/meta")).status).toBe(401);
    expect((await h.call("GET", "/api/tokens")).body.tokens).toEqual([]);

    h.clock.advance(MINUTE);
    await h.tick();
    expect(await h.history(s.id)).toHaveLength(1);
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect((await h.call("GET", `/api/schedules/${s.id}`)).body.schedule.createdByToken).toEqual({ name: "agent", revoked: true });

    expect((await issue({}, null, "agent")).id).not.toBe(t.id);
  });

  test.each([
    { label: "changing", method: "PUT", path: "", body: { name: "agent", repositories: null } },
    { label: "regenerating", method: "POST", path: "/regenerate", body: undefined },
    { label: "revoking", method: "DELETE", path: "", body: undefined },
  ])("$label a token ends its open event streams and leaves others open", async ({ method, path, body }) => {
    h = harness();
    const t = await issue({ read: "all" });
    const other = await issue({ read: "all" }, null, "other");
    const readers = await Promise.all([t, other].map(async (x) => (await openStream(x.secret)).body!.getReader()));
    await Promise.all(readers.map((r) => r.read()));

    expect((await h.call(method, `/api/tokens/${t.id}${path}`, body)).status).toBeLessThan(300);
    expect((await readers[0]!.read()).done).toBe(true);
    expect((await readers[1]!.read()).value).toBeDefined(); // the write's change event
    h.app.endStreams();
  });

  test.each([
    { field: "name", patch: { name: "" } },
    { field: "name", patch: { name: "x".repeat(101) } },
    { field: "name", patch: { name: "Taken" } },
    { field: "permissions", patch: { permissions: { read: "everything" } } },
    { field: "permissions", patch: { permissions: { read: true } } },
    { field: "permissions", patch: { permissions: { create: "all" } } },
    { field: "permissions", patch: { permissions: { admin: "all" } } },
    { field: "permissions", patch: { permissions: JSON.parse('{"toString":"all"}') } },
    { field: "permissions", patch: { permissions: ["read"] } },
    { field: "repositories", patch: { repositories: [] }, message: "Choose at least one repository" },
    { field: "repositories", patch: { repositories: "example-org/api" } },
    { field: "repositories", patch: { repositories: undefined } },
    { field: "repositories", patch: { repositories: ["example-org/unconfigured"] } },
    { field: "repositories", patch: { repositories: [7] } },
  ])("rejects invalid $field: $patch", async ({ field, patch, message }: { field: string; patch: object; message?: string }) => {
    h = harness();
    await issue({}, null, "Taken");
    const before = (await h.call("GET", "/api/tokens")).text;
    const res = await h.call("POST", "/api/tokens", { name: "fresh", permissions: {}, repositories: null, ...patch });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid token");
    expect(Object.keys(res.body.fields)).toEqual([field]);
    if (message) expect(res.body.fields[field]).toBe(message);
    expect((await h.call("GET", "/api/tokens")).text).toBe(before);
  });

  test("a token keeps its own name on an edit, but can't take another active token's", async () => {
    h = harness();
    const t = await issue({}, null, "one");
    await issue({}, null, "two");
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "one", repositories: null })).status).toBe(200);
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "two", repositories: null })).body.fields).toHaveProperty("name");
  });

  test("last used is written at most once a minute per token", async () => {
    h = harness();
    const t = await issue();
    const lastUsed = async () => (await h.call("GET", "/api/tokens")).body.tokens[0].lastUsedAt;
    const writes = () => h.app.store.changes();
    expect(await lastUsed()).toBeNull();

    await t.send("GET", "/api/meta");
    const first = await lastUsed();
    expect(first).toBe(new Date(h.clock.t).toISOString());

    const before = writes();
    h.clock.advance(MINUTE - 1);
    await t.send("GET", "/api/meta");
    expect(await lastUsed()).toBe(first);
    expect(writes()).toBe(before);

    h.clock.advance(1);
    await t.send("GET", "/api/meta");
    expect(await lastUsed()).toBe(new Date(h.clock.t).toISOString());
    expect(writes()).toBe(before + 1);
  });
});

describe("the operator", () => {
  test("a database from before tokens opens with its schedules intact and no creator", async () => {
    h = harness();
    const s = await h.createSchedule({ name: "Old" });
    await h.call("POST", `/api/schedules/${s.id}/trigger`);
    h.app.store.db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE schedules_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repository TEXT NOT NULL, workflow TEXT NOT NULL, ref TEXT NOT NULL,
        inputs TEXT NOT NULL, cron TEXT NOT NULL, timezone TEXT NOT NULL, enabled INTEGER NOT NULL, cursor_at INTEGER NOT NULL,
        next_run_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO schedules_v2 SELECT id, name, repository, workflow, ref, inputs, cron, timezone, enabled, cursor_at, next_run_at, created_at, updated_at FROM schedules;
      DROP TABLE schedules;
      ALTER TABLE schedules_v2 RENAME TO schedules;
      DROP TABLE IF EXISTS api_tokens;
      PRAGMA user_version = 2;
    `);

    h.restart();
    expect((await h.call("GET", `/api/schedules/${s.id}`)).body.schedule).toMatchObject({ name: "Old", createdByToken: null, nextRunAt: s.nextRunAt });
    expect(await h.history(s.id)).toHaveLength(1);
    expect((await issue()).secret).toMatch(/^gsch_/);
  });

  test("an operator's schedule has no creator, and operators manage a token's schedule without changing its creator", async () => {
    h = harness();
    expect((await h.createSchedule()).createdByToken).toBeNull();

    const t = await issue({ create: true });
    const s = (await t.send("POST", "/api/schedules", FIELDS)).body.schedule;
    const creator = { name: "agent", revoked: false };
    expect((await h.call("GET", "/api/schedules")).body.schedules.map((x: { createdByToken: unknown }) => x.createdByToken)).toContainEqual(creator);
    expect((await h.call("PUT", `/api/schedules/${s.id}`, { ...FIELDS, name: "Operator edit" })).body.schedule).toMatchObject({ name: "Operator edit", createdByToken: creator });
    expect((await h.call("POST", `/api/schedules/${s.id}/pause`)).body.schedule).toMatchObject({ enabled: false, createdByToken: creator });
    expect((await h.call("POST", `/api/schedules/${s.id}/resume`)).body.schedule).toMatchObject({ enabled: true, createdByToken: creator });
    expect((await h.call("POST", `/api/schedules/${s.id}/trigger`)).status).toBe(201);
    expect((await h.call("GET", `/api/schedules/${s.id}`)).body.schedule.createdByToken).toEqual(creator);
    expect((await h.call("DELETE", `/api/schedules/${s.id}`)).status).toBe(204);
  });

  test("an operator session manages tokens, with the same JSON requirement as other writes", async () => {
    h = harness();
    const signedIn = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
    const session = { authorization: "", cookie: signedIn.headers.get("set-cookie")!.split(";")[0]! };
    const body = { name: "from-the-page", repositories: null };
    expect((await h.call("POST", "/api/tokens", body, { ...session, "content-type": "text/plain" })).status).toBe(415);
    expect((await h.call("POST", "/api/tokens", body, session)).status).toBe(201);
    expect((await h.call("GET", "/api/tokens", undefined, session)).body.tokens).toHaveLength(1);
  });
});
