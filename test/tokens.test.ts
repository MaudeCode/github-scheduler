import { afterEach, describe, expect, test } from "bun:test";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const EVERYTHING = { read: "all", create: true, edit: "all", pause: "all", trigger: "all", delete: "all", attempts: "all", runs: true, release: true };
const NO_PERMISSIONS = { read: "none", create: false, edit: "none", pause: "none", trigger: "none", delete: "none", attempts: "none", runs: false, release: false };
const FIELDS = { name: "Nightly", repository: REPOS[0], workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC", inputs: {} };

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

async function issue(permissions: object = {}, repositories: string[] | null = null, name = "agent", limits?: object) {
  const res = await h.call("POST", "/api/tokens", { name, permissions, repositories, limits });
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
    h = await harness();
    const res = await h.call("POST", "/api/tokens", { name: "agent", permissions: { read: "own" }, repositories: [REPOS[0].toUpperCase()] });
    expect(res.status).toBe(201);
    const secret = res.body.secret as string;
    expect(secret).toMatch(/^gsch_[A-Za-z0-9_-]{43}$/);
    expect(res.body.token).toEqual({
      id: expect.any(Number),
      name: "agent",
      permissions: { ...NO_PERMISSIONS, read: "own" },
      repositories: [REPOS[0]],
      limits: {},
      createdAt: expect.any(String),
      lastUsedAt: null,
    });

    const [row] = await h.sql("SELECT * FROM api_tokens");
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
    h = await harness();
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
    h = await harness();
    const t = await issue({}, [REPOS[1]]);
    const meta = await t.send("GET", "/api/meta");
    expect(meta.body.session).toEqual({ method: "apiToken", label: "Token agent" });
    expect(meta.body.repositories).toEqual([REPOS[1]]);
    expect((await h.call("GET", "/api/meta")).body.repositories).toEqual(REPOS);
  });
});

describe("permissions", () => {
  test("a token with no permissions gets 403 naming the permission, but can use meta and cron preview", async () => {
    h = await harness();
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
    h = await harness();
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
      h = await harness();
      const t = await issue(grant("none"));
      for (const x of [await target(t), await target()]) {
        const res = await run(t, x);
        expect(res.status).toBe(403);
        expect(res.body.error).toContain(`${permission} permission`);
      }
    });

    test("own allows only schedules this token created", async () => {
      h = await harness();
      const t = await issue(grant("own"));
      const other = await target();
      const denied = await run(t, other);
      expect(denied.status).toBe(permission === "read" ? 404 : 403);
      expect((await run(t, await target(t))).status).toBeLessThan(300);
    });

    test("all allows others' schedules within its repositories", async () => {
      h = await harness();
      const t = await issue(grant("all"), [REPOS[0]]);
      expect((await run(t, await target())).status).toBeLessThan(300);
      expect((await run(t, await target(t))).status).toBeLessThan(300);
    });
  });

  test("a schedule it can't read is 404, the same as a missing one; one it can read but can't act on is 403; neither changes it", async () => {
    h = await harness();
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
    h = await harness();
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
    h = await harness();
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
    h = await harness();
    const t = await issue(EVERYTHING, [REPOS[1]]);
    const moved = await target();
    expect((await h.call("PUT", `/api/schedules/${moved.scheduleId}`, { ...FIELDS, repository: REPOS[1] })).status).toBe(200);
    expect((await t.send("POST", `/api/attempts/${moved.attemptId}/resolve`, { outcome: "not_dispatched" })).status).toBe(404);
    expect((await h.call("POST", `/api/attempts/${moved.attemptId}/resolve`, { outcome: "not_dispatched" })).status).toBe(200);
  });

  test("a token with every permission and no list does everything the operator can, except managing tokens", async () => {
    h = await harness();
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
    h = await harness();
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
    h = await harness();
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
    h = await harness({ start: "2026-11-02T12:00:30Z" });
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
    h = await harness();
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
    { field: "limits", patch: { limits: { maxSchedules: 0 } } },
    { field: "limits", patch: { limits: { minIntervalMinutes: -5 } } },
    { field: "limits", patch: { limits: { triggerCooldownMinutes: 1.5 } } },
    { field: "limits", patch: { limits: { maxSchedules: "2" } } },
    { field: "limits", patch: { limits: { maxSchedules: null } } },
    { field: "limits", patch: { limits: { maxRuns: 2 } } },
    { field: "limits", patch: { limits: JSON.parse('{"__proto__":2}') } },
    { field: "limits", patch: { limits: [2] } },
    { field: "limits", patch: { limits: null } },
  ])("rejects invalid $field: $patch", async ({ field, patch, message }: { field: string; patch: object; message?: string }) => {
    h = await harness();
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
    h = await harness();
    const t = await issue({}, null, "one");
    await issue({}, null, "two");
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "one", repositories: null })).status).toBe(200);
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "two", repositories: null })).body.fields).toHaveProperty("name");
  });

  test("last used is written at most once a minute per token", async () => {
    h = await harness();
    const t = await issue();
    const lastUsed = async () => (await h.call("GET", "/api/tokens")).body.tokens[0].lastUsedAt;
    expect(await lastUsed()).toBeNull();

    await t.send("GET", "/api/meta");
    const first = await lastUsed();
    expect(first).toBe(new Date(h.clock.t).toISOString());

    const before = await h.writes();
    h.clock.advance(MINUTE - 1);
    await t.send("GET", "/api/meta");
    expect(await lastUsed()).toBe(first);
    expect(await h.writes()).toBe(before);

    h.clock.advance(1);
    await t.send("GET", "/api/meta");
    expect(await lastUsed()).toBe(new Date(h.clock.t).toISOString());
  });
});

describe("limits", () => {
  const CAN_DO_ALL = { read: "own", create: true, edit: "own", trigger: "own", delete: "own" };
  const schedules = async () => (await h.call("GET", "/api/schedules")).body.schedules as { id: number; name: string; cron: string }[];

  test("a token has no limits unless the operator sets them", async () => {
    h = await harness();
    const t = await issue(CAN_DO_ALL);
    for (let i = 0; i < 26; i++) expect((await t.send("POST", "/api/schedules", { ...FIELDS, name: `Schedule ${i}`, cron: "* * * * *" })).status).toBe(201);
    const [s] = await schedules();
    for (let i = 0; i < 3; i++) {
      expect((await t.send("POST", `/api/schedules/${s!.id}/trigger`)).status).toBe(201);
      h.clock.advance(1000); // a manual trigger needs its own instant
    }
  });

  test("limits round-trip through the token API; an edit that leaves them out keeps them, and {} clears them", async () => {
    h = await harness();
    const limits = { minIntervalMinutes: 15, maxSchedules: 2, triggerCooldownMinutes: 5 };
    const t = await issue({}, null, "agent", limits);
    const listed = async () => (await h.call("GET", "/api/tokens")).body.tokens[0].limits;
    expect(await listed()).toEqual(limits);

    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "agent", repositories: null, limits: { maxSchedules: 1 } })).body.token.limits).toEqual({ maxSchedules: 1 });
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "agent", repositories: null })).body.token.limits).toEqual({ maxSchedules: 1 });
    expect((await h.call("POST", `/api/tokens/${t.id}/regenerate`)).body.token.limits).toEqual({ maxSchedules: 1 });
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "agent", repositories: null, limits: {} })).body.token.limits).toEqual({});
  });

  test("minIntervalMinutes refuses a faster cron on a token's create and edit; the operator is not limited", async () => {
    h = await harness();
    const t = await issue(CAN_DO_ALL, null, "agent", { minIntervalMinutes: 15 });
    const created = await t.send("POST", "/api/schedules", { ...FIELDS, cron: "*/15 * * * *" });
    expect(created.status).toBe(201);
    const id = created.body.schedule.id;

    for (const cron of ["* * * * *", "*/10 * * * *", "0,59 * * * *"]) {
      for (const [method, path] of [["POST", "/api/schedules"], ["PUT", `/api/schedules/${id}`]] as const) {
        const res = await t.send(method, path, { ...FIELDS, name: "Faster", cron });
        expect([cron, method, res.status]).toEqual([cron, method, 400]);
        expect(res.body.fields).toEqual({ cron: "This token's schedules must run at least 15 minutes apart" });
      }
    }
    expect((await schedules()).map((s) => [s.name, s.cron])).toEqual([[FIELDS.name, "*/15 * * * *"]]);

    expect((await t.send("PUT", `/api/schedules/${id}`, { ...FIELDS, cron: "0 9 * * 1" })).status).toBe(200);
    expect((await t.send("POST", "/api/schedules", { ...FIELDS, name: "Weekly", cron: "0 9 * * 1" })).status).toBe(201);
    expect((await t.send("POST", "/api/schedules", { ...FIELDS, name: "Every 15", cron: "*/15 * * * *" })).status).toBe(201);

    expect((await h.call("PUT", `/api/schedules/${id}`, { ...FIELDS, cron: "* * * * *" })).status).toBe(200);
    expect((await h.call("POST", "/api/schedules", { ...FIELDS, name: "Operator", cron: "* * * * *" })).status).toBe(201);
  });

  test("maxSchedules counts undeleted schedules, paused ones too, and an idempotent retry at the cap still succeeds", async () => {
    h = await harness();
    const t = await issue({ ...CAN_DO_ALL, pause: "own" }, null, "agent", { maxSchedules: 2 });
    const a = (await t.send("POST", "/api/schedules", { ...FIELDS, name: "First" })).body.schedule;
    await t.send("POST", "/api/schedules", { ...FIELDS, name: "Second" });
    await t.send("POST", `/api/schedules/${a.id}/pause`);

    const refused = await t.send("POST", "/api/schedules", { ...FIELDS, name: "Third" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("This token may create at most 2 schedules");
    expect(await schedules()).toHaveLength(2);

    const retry = await t.send("POST", "/api/schedules", { ...FIELDS, name: "Second" });
    expect(retry.status).toBe(200);
    expect(await schedules()).toHaveLength(2);

    expect((await t.send("DELETE", `/api/schedules/${a.id}`)).status).toBe(204);
    expect((await t.send("POST", "/api/schedules", { ...FIELDS, name: "Third" })).status).toBe(201);
    expect((await h.call("POST", "/api/schedules", { ...FIELDS, name: "Operator" })).status).toBe(201);
  });

  test("triggerCooldownMinutes refuses a second trigger of a schedule with Retry-After until it passes; the operator is not limited", async () => {
    h = await harness();
    const t = await issue(CAN_DO_ALL, null, "agent", { triggerCooldownMinutes: 5 });
    const s = (await t.send("POST", "/api/schedules", FIELDS)).body.schedule;
    const other = (await t.send("POST", "/api/schedules", { ...FIELDS, name: "Other" })).body.schedule;
    const trigger = () => t.send("POST", `/api/schedules/${s.id}/trigger`);
    expect((await trigger()).status).toBe(201);

    h.clock.advance(MINUTE);
    const refused = await trigger();
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("240");
    expect(refused.body.error).toBe("This token may trigger a schedule once every 5 minutes");
    expect(await h.history(s.id)).toHaveLength(1);
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect((await t.send("POST", `/api/schedules/${other.id}/trigger`)).status).toBe(201);

    h.clock.advance(4 * MINUTE - 1);
    expect((await trigger()).headers.get("retry-after")).toBe("1");
    expect(await h.history(s.id)).toHaveLength(1);

    h.clock.advance(1);
    expect((await trigger()).status).toBe(201);
    h.clock.advance(1);
    expect((await h.call("POST", `/api/schedules/${s.id}/trigger`)).status).toBe(201);
  });

  test("lowering a limit leaves existing schedules running and applies to the token's next write or trigger", async () => {
    h = await harness({ start: "2026-11-02T12:00:30Z" });
    const t = await issue(CAN_DO_ALL);
    const body = { ...FIELDS, name: "First", cron: "* * * * *" };
    const a = (await t.send("POST", "/api/schedules", body)).body.schedule;
    await t.send("POST", "/api/schedules", { ...body, name: "Second" });
    expect((await t.send("POST", `/api/schedules/${a.id}/trigger`)).status).toBe(201);
    h.clock.advance(1000);

    const limits = { minIntervalMinutes: 15, maxSchedules: 1, triggerCooldownMinutes: 5 };
    expect((await h.call("PUT", `/api/tokens/${t.id}`, { name: "agent", permissions: CAN_DO_ALL, repositories: null, limits })).status).toBe(200);

    expect((await t.send("POST", "/api/schedules", { ...body, name: "Third", cron: "0 3 * * *" })).status).toBe(409);
    expect((await t.send("PUT", `/api/schedules/${a.id}`, body)).status).toBe(400);
    expect((await t.send("POST", `/api/schedules/${a.id}/trigger`)).status).toBe(429);
    expect((await schedules()).map((s) => s.cron)).toEqual(["* * * * *", "* * * * *"]);

    const dispatched = h.fake.dispatchRequests.length;
    h.clock.advance(MINUTE);
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(dispatched + 2);
  });
});

describe("retrying a create", () => {
  const CREATES = { read: "own", create: true, edit: "own" };
  const count = async () => (await h.sql("SELECT COUNT(*) AS n FROM schedules"))[0].n;

  test("an identical create returns the same schedule with 200, and only one dispatch happens", async () => {
    h = await harness({ start: "2026-11-02T12:00:30Z" });
    const t = await issue(CREATES);
    const body = { ...FIELDS, cron: "* * * * *", inputs: { a: "1", b: 2 } };
    const first = await t.send("POST", "/api/schedules", body);
    expect(first.status).toBe(201);

    // Spelled differently, but the same once validation has normalized it.
    const retries = [body, { ...body, name: `  ${body.name} `, repository: REPOS[0].toUpperCase(), cron: "*  *  * * *", inputs: { b: 2, a: "1" } }];
    for (const retry of retries) {
      const again = await t.send("POST", "/api/schedules", retry);
      expect(again.status).toBe(200);
      expect(again.body.schedule).toEqual(first.body.schedule);
    }
    expect(await count()).toBe(1);

    h.clock.advance(MINUTE);
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
  });

  test.each([{ repository: REPOS[1] }, { workflow: "other.yml" }, { ref: "develop" }, { cron: "0 4 * * *" }, { timezone: "Europe/Berlin" }, { inputs: { suite: "full" } }])(
    "the same name with a different field is a 409 naming the schedule, which stays unchanged: %j",
    async (change) => {
      h = await harness();
      const t = await issue(CREATES);
      const s = (await t.send("POST", "/api/schedules", FIELDS)).body.schedule;
      const res = await t.send("POST", "/api/schedules", { ...FIELDS, ...change });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: expect.stringContaining(FIELDS.name), scheduleId: s.id });
      expect((await t.send("GET", `/api/schedules/${s.id}`)).body.schedule).toEqual(s);
      expect(await count()).toBe(1);
    },
  );

  test("the name is only unique per token: two tokens can share one, and the operator can repeat one", async () => {
    h = await harness();
    expect((await (await issue(CREATES, null, "one")).send("POST", "/api/schedules", FIELDS)).status).toBe(201);
    expect((await (await issue(CREATES, null, "two")).send("POST", "/api/schedules", FIELDS)).status).toBe(201);
    for (let i = 0; i < 2; i++) expect((await h.call("POST", "/api/schedules", FIELDS)).status).toBe(201);
    expect(await count()).toBe(4);
  });

  test("renaming to a name the creating token already used is a 409 for the token and the operator", async () => {
    h = await harness();
    const t = await issue(CREATES);
    await t.send("POST", "/api/schedules", { ...FIELDS, name: "Taken" });
    const s = (await t.send("POST", "/api/schedules", FIELDS)).body.schedule;
    const operators = await h.createSchedule({ name: "Operator's" });
    const rename = { ...FIELDS, name: "Taken" };

    for (const res of [await t.send("PUT", `/api/schedules/${s.id}`, rename), await h.call("PUT", `/api/schedules/${s.id}`, rename)]) {
      expect(res.status).toBe(409);
      const error = "The token that created this schedule already has one named Taken";
      expect(res.body).toEqual({ error, fields: { name: error } });
    }
    expect((await h.call("GET", `/api/schedules/${s.id}`)).body.schedule.name).toBe(FIELDS.name);

    expect((await t.send("PUT", `/api/schedules/${s.id}`, { ...FIELDS, cron: "0 4 * * *" })).status).toBe(200);
    expect((await h.call("PUT", `/api/schedules/${s.id}`, { ...FIELDS, name: "Free" })).status).toBe(200);
    expect((await h.call("PUT", `/api/schedules/${operators.id}`, rename)).status).toBe(200);
  });

  test("a database with repeated names opens: the operator's stay, and a token's repeats get a unique name and keep running", async () => {
    h = await harness({ sqlite: true });
    const t = await issue(CREATES);
    const operators = [await h.createSchedule({ name: "Same" }), await h.createSchedule({ name: "Same" })];
    const first = (await t.send("POST", "/api/schedules", { ...FIELDS, name: "Mine" })).body.schedule;
    const second = (await t.send("POST", "/api/schedules", { ...FIELDS, name: "Other" })).body.schedule;
    const occupying = (await t.send("POST", "/api/schedules", { ...FIELDS, name: `Mine (${second.id})` })).body.schedule;
    await h.sql("DROP INDEX schedules_token_name; ALTER TABLE api_tokens DROP COLUMN limits; DROP TABLE release_repositories; DROP TABLE webhook; DROP TABLE page_snapshots; ALTER TABLE attempts DROP COLUMN copy_id; ALTER TABLE sessions DROP COLUMN renewing_until;");
    await h.sql("UPDATE schedules SET name = 'Mine' WHERE id = ?", second.id);
    await h.sql("PRAGMA user_version = 3");

    await h.restart();
    const named = async (id: number) => (await h.call("GET", `/api/schedules/${id}`)).body.schedule;
    for (const s of operators) expect((await named(s.id)).name).toBe("Same");
    expect((await named(first.id)).name).toBe("Mine");
    expect((await named(occupying.id)).name).toBe(`Mine (${second.id})`);
    expect(await named(second.id)).toMatchObject({ name: `Mine (${second.id}) (${second.id})`, enabled: true, nextRunAt: second.nextRunAt });
    expect((await h.call("GET", "/api/tokens")).body.tokens[0].limits).toEqual({});
  });
});

describe("the operator", () => {
  test("a database from before tokens opens with its schedules intact and no creator", async () => {
    h = await harness({ sqlite: true });
    const s = await h.createSchedule({ name: "Old" });
    await h.call("POST", `/api/schedules/${s.id}/trigger`);
    await h.sql(`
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
      DROP TABLE release_repositories;
      DROP TABLE webhook;
      DROP TABLE page_snapshots;
      ALTER TABLE attempts DROP COLUMN copy_id;
      ALTER TABLE sessions DROP COLUMN renewing_until;
      PRAGMA user_version = 2;
    `);

    await h.restart();
    expect((await h.call("GET", `/api/schedules/${s.id}`)).body.schedule).toMatchObject({ name: "Old", createdByToken: null, nextRunAt: s.nextRunAt });
    expect(await h.history(s.id)).toHaveLength(1);
    expect((await issue()).secret).toMatch(/^gsch_/);
  });

  test("an operator's schedule has no creator, and operators manage a token's schedule without changing its creator", async () => {
    h = await harness();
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
    h = await harness();
    const signedIn = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
    const session = { authorization: "", cookie: signedIn.headers.get("set-cookie")!.split(";")[0]! };
    const body = { name: "from-the-page", repositories: null };
    expect((await h.call("POST", "/api/tokens", body, { ...session, "content-type": "text/plain" })).status).toBe(415);
    expect((await h.call("POST", "/api/tokens", body, session)).status).toBe(201);
    expect((await h.call("GET", "/api/tokens", undefined, session)).body.tokens).toHaveLength(1);
  });
});
