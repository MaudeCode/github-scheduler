import { afterEach, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, REBUILD_RELEASE, TESTFLIGHT_PUBLIC } from "../src/fake-github";

let h: Harness;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await h?.cleanup();
});

const MCP = "http://scheduler.test/mcp";
const FIELDS = { name: "Nightly", repository: REPOS[0], workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" };
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** Every tool and the hint it must carry. */
const TOOLS: Record<string, "read" | "destructive" | undefined> = {
  list_repositories: "read",
  list_workflows: "read",
  list_refs: "read",
  preview_cron: "read",
  list_schedules: "read",
  get_schedule: "read",
  create_schedule: undefined,
  update_schedule: undefined,
  pause_schedule: undefined,
  resume_schedule: undefined,
  trigger_schedule: undefined,
  delete_schedule: "destructive",
  list_occurrences: "read",
  reconcile_attempt: undefined,
  resolve_attempt: undefined,
  list_runs: "read",
  get_run: "read",
  get_job_log: "read",
  get_release: "read",
  cut_release: undefined,
  rebuild_release: undefined,
  make_release_public: undefined,
  deploy_staging: undefined,
  promote_release: undefined,
  list_release_repositories: "read",
  add_release_repository: undefined,
};

async function issue(permissions: object = {}, repositories: string[] | null = null) {
  const res = await h.call("POST", "/api/tokens", { name: "agent", permissions, repositories });
  expect(res.status).toBe(201);
  return { id: res.body.token.id as number, secret: res.body.secret as string };
}

/** An SDK client on the current protocol, which has no `initialize` handshake. */
async function connect(secret: string) {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { fetch: (url, init) => h.app.fetch(new Request(url, init)), requestInit: { headers: bearer(secret) } }));
  expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { type: "text"; text: string }[];
  return { isError: result.isError === true, text: content!.text, json: () => JSON.parse(content!.text) };
}

const post = (headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
  h.app.fetch(new Request(MCP, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) }));

/** One message of the legacy flow, read from the event stream that flow answers on. */
async function legacy(secret: string, message: object) {
  const res = await post(bearer(secret), { jsonrpc: "2.0", ...message });
  const text = await res.text();
  const data = text.match(/^data: (.*)$/m)?.[1];
  return { status: res.status, message: data ? JSON.parse(data) : null };
}

const INITIALIZE = { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

const decoder = new TextDecoder();
/** Whether the open event stream reports a change, skipping the comments it opens with. */
async function sawChange(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const timeout = Bun.sleep(1_000).then(() => null);
  for (;;) {
    const chunk = await Promise.race([reader.read(), timeout]);
    if (!chunk || chunk.done) return false;
    if (decoder.decode(chunk.value).includes("event: change")) return true;
  }
}

describe("the current protocol", () => {
  test("a token with create lists the tools, finds what it needs, and creates a schedule it then owns", async () => {
    h = await harness();
    h.fake.setWorkflows(REPOS[0], [{ name: "Nightly", path: ".github/workflows/nightly.yml", content: "name: Nightly\non: workflow_dispatch\njobs: {}\n" }]);
    const { secret } = await issue({ create: true });
    const client = await connect(secret);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint === true).toBe(TOOLS[t.name] === "read");
      expect(t.annotations?.destructiveHint === true).toBe(TOOLS[t.name] === "destructive");
    }
    expect(client.getInstructions()).toContain("list_repositories");

    expect((await tool(client, "list_repositories")).json()).toEqual({ repositories: REPOS });
    expect((await tool(client, "list_workflows", { repository: REPOS[0] })).json().workflows.map((w: { value: string }) => w.value)).toContain("nightly.yml");
    expect((await tool(client, "list_refs", { repository: REPOS[0] })).json().branches).toContain("main");
    expect((await tool(client, "preview_cron", { cron: FIELDS.cron, timezone: "UTC" })).json().next).toHaveLength(3);

    const created = await tool(client, "create_schedule", { ...FIELDS, inputs: { suite: "full" } });
    expect(created.isError).toBe(false);
    const [schedule] = (await h.call("GET", "/api/schedules")).body.schedules;
    expect(schedule).toMatchObject({ name: "Nightly", inputs: { suite: "full" }, createdByToken: { name: "agent", revoked: false } });
    expect(created.json().schedule.id).toBe(schedule.id);
  });

  test("the tools reach their routes: a token with everything edits, pauses, resumes, triggers, reads and deletes a schedule", async () => {
    h = await harness();
    const { secret } = await issue({ read: "all", create: true, edit: "all", pause: "all", trigger: "all", delete: "all" });
    const client = await connect(secret);
    const { id } = (await tool(client, "create_schedule", FIELDS)).json().schedule;

    expect((await tool(client, "update_schedule", { id, ...FIELDS, name: "Edited" })).json().schedule.name).toBe("Edited");
    expect((await tool(client, "pause_schedule", { id })).json().schedule.enabled).toBe(false);
    expect((await tool(client, "resume_schedule", { id })).json().schedule.enabled).toBe(true);
    expect((await tool(client, "trigger_schedule", { id })).json().occurrence.latestAttempt.dispatch.state).toBe("accepted");
    expect((await tool(client, "list_schedules")).json().schedules.map((s: { id: number }) => s.id)).toEqual([id]);
    expect((await tool(client, "get_schedule", { id })).json().occurrences).toHaveLength(1);
    expect((await tool(client, "list_occurrences", { scheduleId: id, limit: 1 })).json().occurrences).toHaveLength(1);
    expect((await tool(client, "list_occurrences", { scheduleId: id + 1 })).json().occurrences).toEqual([]);
    expect((await tool(client, "delete_schedule", { id })).isError).toBe(false);
    expect((await h.call("GET", `/api/schedules/${id}`)).status).toBe(404);
  });

  test("the run tools follow a run from the list to its job's log", async () => {
    h = await harness();
    const run = h.fake.addRun({ repository: REPOS[0], workflow: "release.yml", event: "push", ref: "v1.0.0", status: "completed", conclusion: "success", createdAt: h.clock.t });
    h.fake.jobLogs.set(run.id * 10 + 1, "released\n");
    const client = await connect((await issue({ runs: true })).secret);
    expect((await tool(client, "list_runs", { repository: REPOS[0], branch: "v1.0.0", event: "push" })).json().runs.map((r: { id: number }) => r.id)).toEqual([run.id]);
    const [job] = (await tool(client, "get_run", { id: run.id, repository: REPOS[0] })).json().jobs;
    expect((await tool(client, "get_job_log", { id: job.id, repository: REPOS[0] })).text).toBe("released\n");
  });

  test("the release tools cut a release from the head get_release returns, then follow its runs", async () => {
    h = await harness();
    h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    h.fake.commit(REPOS[0], "Change");
    const client = await connect((await issue({ release: true })).secret);
    const { head, next } = (await tool(client, "get_release", { repository: REPOS[0] })).json();
    expect((await tool(client, "cut_release", { repository: REPOS[0], tag: next.minor, sha: head.sha })).json().release.tag).toBe("v1.1.0");
    expect((await tool(client, "get_release", { repository: REPOS[0] })).json().runs.map((r: { branch: string }) => r.branch)).toEqual(["v1.1.0"]);
  });

  test("rebuild_release uses the advertised stable version even after a newer candidate", async () => {
    h = await harness();
    const repository = REPOS[0];
    h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0", "v1.1.0-rc.1"] });
    h.fake.setWorkflows(repository, [REBUILD_RELEASE]);
    const sha = h.fake.commit(repository, "Fix startup");
    const client = await connect((await issue({ release: true })).secret);
    const { rebuild } = (await tool(client, "get_release", { repository })).json();
    expect(rebuild).toMatchObject({ tag: "v1.0.0", available: true });
    const result = await tool(client, "rebuild_release", { repository, tag: rebuild.tag, sha });
    expect(result.json().release.sha).toBe(sha);
  });

  test("make_release_public starts the TestFlight Public workflow for a version get_release shows, and get_release follows it", async () => {
    h = await harness();
    h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    h.fake.setWorkflows(REPOS[0], [TESTFLIGHT_PUBLIC]);
    const client = await connect((await issue({ release: true })).secret);
    await tool(client, "add_release_repository", { repository: REPOS[0] });
    const { latest, public: promotion } = (await tool(client, "get_release", { repository: REPOS[0] })).json();
    expect(promotion).toEqual({ workflow: "testflight-public.yml", runs: [] });
    expect((await tool(client, "make_release_public", { repository: REPOS[0], tag: latest.tag })).json().promotion.tag).toBe("v1.0.0");
    expect((await tool(client, "get_release", { repository: REPOS[0] })).json().public.runs).toMatchObject([{ tag: "v1.0.0", state: "queued" }]);
  });

  test("deploy_staging and promote_release take the head to staging and what staging runs to production, as get_release shows", async () => {
    h = await harness();
    h.fake.setWorkflows(REPOS[0], [DEPLOY_STAGING, PROMOTE_PRODUCTION]);
    const client = await connect((await issue({ release: true })).secret);
    const deployment = async () => (await tool(client, "get_release", { repository: REPOS[0] })).json().deployment;
    expect(await deployment()).toMatchObject({ staging: { deployedSha: null }, canPromote: false });
    const { sha, run } = (await tool(client, "deploy_staging", { repository: REPOS[0] })).json().deployment;
    h.fake.completeRun(run.id);
    h.fake.ranCi(REPOS[0], sha);
    expect(await deployment()).toMatchObject({ staging: { deployedSha: sha }, canPromote: true });
    expect((await tool(client, "promote_release", { repository: REPOS[0] })).json().deployment).toMatchObject({ environment: "production", sha });
    expect(await deployment()).toMatchObject({ production: { latestRun: { title: `Promote Production ${sha}`, active: true } }, canPromote: false });
  });

  test("the release list tools put a repository on the Releases page with its automatic patch days", async () => {
    h = await harness();
    h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    const client = await connect((await issue({ release: true })).secret);
    expect((await tool(client, "add_release_repository", { repository: REPOS[0], patchAfterDays: 80 })).json().repositories).toEqual([REPOS[0]]);
    expect((await tool(client, "list_release_repositories")).json().repositories).toEqual([REPOS[0]]);
    expect((await tool(client, "get_release", { repository: REPOS[0] })).json().patch.afterDays).toBe(80);
  });

  test("the operator token works through the same path", async () => {
    h = await harness();
    const client = await connect(OPERATOR_TOKEN);
    expect((await tool(client, "create_schedule", FIELDS)).isError).toBe(false);
    expect((await h.call("GET", "/api/schedules")).body.schedules[0].createdByToken).toBeNull();
  });
});

describe("the legacy protocol", () => {
  test("initialize, initialized, tools/list and tools/call work with no session", async () => {
    h = await harness();
    const { secret } = await issue({ read: "all" });
    const schedule = await h.createSchedule();

    const init = await post(bearer(secret), { jsonrpc: "2.0", id: 1, ...INITIALIZE });
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const initialized = (await init.text()).match(/^data: (.*)$/m)![1]!;
    expect(JSON.parse(initialized).result.serverInfo.name).toBe("pipeline");

    const notified = await post(bearer(secret), { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notified.status).toBe(202);

    const listed = await legacy(secret, { id: 2, method: "tools/list" });
    expect(listed.message.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());

    const called = await legacy(secret, { id: 3, method: "tools/call", params: { name: "list_schedules", arguments: {} } });
    expect(called.message.result.isError).toBeUndefined();
    expect(JSON.parse(called.message.result.content[0].text).schedules[0].id).toBe(schedule.id);
  });
});

describe("the endpoint", () => {
  test("no credential, a wrong or revoked token, or only a session cookie gets 401 with a Bearer challenge", async () => {
    h = await harness();
    const revoked = await issue();
    expect((await h.call("DELETE", `/api/tokens/${revoked.id}`)).status).toBe(204);
    const signedIn = await h.app.fetch(new Request("http://scheduler.test/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;

    const refused: Record<string, string>[] = [{}, bearer(`gsch_${"x".repeat(43)}`), bearer(revoked.secret), { cookie }];
    for (const headers of refused) {
      const res = await post(headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
  });

  test("a request with an Origin header gets 403, and GET and DELETE get 405", async () => {
    h = await harness();
    const { secret } = await issue();
    expect((await post({ ...bearer(secret), origin: "https://example.com" })).status).toBe(403);
    for (const method of ["GET", "DELETE"]) {
      expect((await h.app.fetch(new Request(MCP, { method, headers: bearer(secret) }))).status).toBe(405);
    }
  });

  test("one log line per POST /mcp, whatever the tool calls, and no token in the logs", async () => {
    h = await harness();
    const { secret } = await issue({ create: true, read: "all" });
    const client = await connect(secret);
    h.logs.length = 0;

    await tool(client, "create_schedule", FIELDS);
    await tool(client, "list_schedules");
    await legacy(secret, { id: 1, method: "tools/list" });

    const lines = h.logs.map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.msg, l.method, l.path, l.status])).toEqual(Array(3).fill(["request", "POST", "/mcp", 200]));
    expect(h.logs.join("\n")).not.toContain(secret);
  });
});

describe("permissions", () => {
  test("a refusal reaches the agent as a tool error carrying the API's message", async () => {
    h = await harness();
    const { secret } = await issue({ read: "own", create: true }, [REPOS[1]]);
    const client = await connect(secret);
    const schedule = await h.createSchedule();

    const denied = await tool(client, "delete_schedule", { id: schedule.id });
    expect(denied.isError).toBe(true);
    expect(denied.json().error).toBe("This token needs the delete permission");
    expect((await h.call("GET", `/api/schedules/${schedule.id}`)).status).toBe(200);

    const hidden = await tool(client, "get_schedule", { id: schedule.id });
    expect(hidden.isError).toBe(true);
    expect(hidden.json().error).toBe("Schedule not found");

    const outside = await tool(client, "create_schedule", FIELDS);
    expect(outside.isError).toBe(true);
    expect(outside.json().fields.repository).toBe("Choose a repository the GitHub App is installed on");

    const cron = await tool(client, "create_schedule", { ...FIELDS, repository: REPOS[1], cron: "not a cron" });
    expect(cron.isError).toBe(true);
    expect(cron.json().fields.cron).toStartWith("Invalid five-field cron expression");
  });

  test("changing a token's permissions changes its next call, with no reconnect", async () => {
    h = await harness();
    const { id, secret } = await issue();
    const client = await connect(secret);
    expect((await tool(client, "list_schedules")).isError).toBe(true);

    const res = await h.call("PUT", `/api/tokens/${id}`, { name: "agent", permissions: { read: "all" }, repositories: null });
    expect(res.status).toBe(200);
    expect((await tool(client, "list_schedules")).isError).toBe(false);
  });

  test("a token with attempts reconciles and resolves an unknown attempt as the API does", async () => {
    h = await harness();
    const { secret } = await issue({ read: "all", attempts: "all" });
    const client = await connect(secret);
    const schedule = await h.createSchedule();
    h.fake.faults.dispatch.push({ kind: "status", status: 500 });
    const triggered = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
    const attemptId = triggered.body.occurrence.latestAttempt.id;
    h.clock.advance(MINUTE);

    const reconciled = await tool(client, "reconcile_attempt", { id: attemptId });
    expect(reconciled.json().occurrence.latestAttempt.dispatch.state).toBe("unknown");

    const incomplete = await tool(client, "resolve_attempt", { id: attemptId, outcome: "dispatched" });
    expect(incomplete.isError).toBe(true);
    expect(incomplete.json().error).toStartWith("Send ");

    const resolved = await tool(client, "resolve_attempt", { id: attemptId, outcome: "not_dispatched" });
    expect(resolved.json().occurrence.latestAttempt.dispatch.state).toBe("abandoned");

    const again = await tool(client, "resolve_attempt", { id: attemptId, outcome: "not_dispatched" });
    expect(again.isError).toBe(true);
    expect(again.json().error).toBe("Only unknown attempts can be resolved");
  });
});

describe("live updates", () => {
  // The legacy flow answers on a stream that starts before its tool runs, so the two eras reach the change differently.
  const eras: [string, (secret: string, args: object) => Promise<unknown>][] = [
    ["current", async (secret, args) => tool(await connect(secret), "create_schedule", { ...args })],
    ["legacy", (secret, args) => legacy(secret, { id: 1, method: "tools/call", params: { name: "create_schedule", arguments: args } })],
  ];

  for (const [era, create] of eras) {
    test(`an open event stream hears about a schedule created by a ${era} client`, async () => {
      h = await harness();
      const { secret } = await issue({ read: "all", create: true });
      // A token's first use writes lastUsedAt, which is a change of its own. Get that out of the way.
      await h.call("GET", "/api/meta", undefined, bearer(secret));
      await h.tick();
      const stream = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: bearer(secret) }));
      const reader = stream.body!.getReader();

      await create(secret, FIELDS);

      expect(await sawChange(reader)).toBe(true);
      await reader.cancel();
    });
  }
});
