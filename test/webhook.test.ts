import { afterEach, expect, spyOn, test } from "bun:test";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC, type FakeRun, type FakeWorkflow } from "../src/fake-github";
import { deliver as sendDelivery, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";

let h: Harness;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
afterEach(async () => {
  await reader?.cancel();
  reader = undefined;
  await h?.cleanup();
});

const deliver = (secret: string, event: string, payload: unknown) => sendDelivery(h, secret, event, payload);

const repository = REPOS[0];
/** How often GitHub was asked for a repository's release view, which starts with its default branch's head, and for its run list. */
const reads = () => ({
  release: h.fake.requests.filter((r) => r === `GET /repos/${repository}/commits/main`).length,
  runs: h.fake.requests.filter((r) => r === `GET /repos/${repository}/actions/runs`).length,
});

/** v1.0.0 on the Releases page, its view and the run list read and saved. Returns what a delivery about a run has read again. */
async function saved(workflows: FakeWorkflow[]) {
  h = await harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  h.fake.setWorkflows(repository, workflows);
  await h.call("POST", "/api/release-repositories", { repository });
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  for (const path of ["/api/releases", "/api/runs"]) await h.call("GET", `${path}?repository=${repository}`);
  const send = (event: "workflow_run" | "workflow_job", run: Partial<FakeRun>, fields: object = {}) => {
    const payload: any = h.fake.webhookPayload(event, { id: 42, repository, workflow: "ci.yml", event: "pull_request", ref: "topic", inputs: {}, status: "in_progress", conclusion: null, createdAt: h.clock.now(), ...run });
    Object.assign(payload[event], fields);
    return deliver(secret, event, payload);
  };
  return { secret, send, async reread(work: () => Promise<unknown>) {
    const before = reads();
    await work();
    await h.app.drain();
    const after = reads();
    return { release: after.release - before.release, runs: after.runs - before.runs };
  } };
}

test("deliveries about CI do not read the release again, and those about its jobs read nothing", async () => {
  const { send, reread } = await saved([TAG_LAST_RELEASE]);
  const thirty = (event: "workflow_run" | "workflow_job") => reread(async () => {
    for (let id = 1; id <= 30; id++) expect((await send(event, { id })).status).toBe(204);
  });
  expect(await thirty("workflow_job")).toEqual({ release: 0, runs: 0 });
  expect(await thirty("workflow_run")).toEqual({ release: 0, runs: 1 });
});

test.each([
  ["by tag", []],
  ["tag last", [TAG_LAST_RELEASE]],
  ["by tag with deployments", [DEPLOY_STAGING, PROMOTE_PRODUCTION, TESTFLIGHT_PUBLIC]],
  ["tag last with deployments", [TAG_LAST_RELEASE, DEPLOY_STAGING, PROMOTE_PRODUCTION, TESTFLIGHT_PUBLIC]],
])("a repository releasing %s has its release read again for each run that can change it, and no other", async (_, workflows) => {
  const { send, reread } = await saved(workflows);
  const tagLast = workflows.includes(TAG_LAST_RELEASE);
  const deploys = workflows.includes(DEPLOY_STAGING);
  const dispatched = (workflow: string) => ({ workflow, event: "workflow_dispatch", ref: "main" });
  const push = { event: "push", ref: "main", sha: h.fake.head(repository).sha };
  const cases: [string, boolean, Partial<FakeRun>, object?][] = [
    ["release workflow", tagLast, dispatched("release.yml")],
    ["make-public workflow", deploys, dispatched("testflight-public.yml")],
    ["staging workflow", deploys, dispatched("deploy-staging.yml")],
    ["promotion workflow", deploys, dispatched("promote-production.yml")],
    ["path with a ref", deploys, {}, { path: ".github/workflows/deploy-staging.yml@refs/heads/main" }],
    ["file whose name only starts the same", false, {}, { path: ".github/workflows/deploy-staging.yml.yml" }],
    ["CI of a version's tag", !tagLast, { event: "push", ref: "v1.1.0" }],
    ["CI of another tag or branch", false, { event: "push", ref: "topic" }],
    ["CI of the saved head", false, push],
    ["CI of a new head", true, { ...push, sha: "f".repeat(40) }],
    ["pull request from a branch called main", false, { ref: "main" }],
    ["no path", true, {}, { path: undefined }],
    ["no event", true, {}, { event: undefined }],
    ["push of no branch", true, { event: "push" }, { head_branch: undefined }],
    ["push of no commit", true, push, { head_sha: undefined }],
  ];
  for (const [what, relevant, run, fields] of cases) expect([what, (await reread(() => send("workflow_run", run, fields))).release]).toEqual([what, relevant ? 1 : 0]);
});

test("the end of the CI run that keeps staging's commit from production has the release read again", async () => {
  const { send, reread } = await saved([DEPLOY_STAGING, PROMOTE_PRODUCTION]);
  const { sha } = h.fake.head(repository);
  h.fake.addRun({ repository, workflow: "deploy-staging.yml", event: "repository_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion: "success", createdAt: h.clock.now() });
  await send("workflow_run", { workflow: "deploy-staging.yml" });
  await h.app.drain();
  h.fake.ranCi(repository, sha);
  const ci = { event: "push", ref: "main", sha };
  expect((await reread(() => send("workflow_run", ci))).release).toBe(1);
  // It is promotable now, so CI has nothing more to say about it.
  expect((await reread(() => send("workflow_run", ci))).release).toBe(0);
});

test("only a push to the default branch, or a version's tag pushed, created or deleted, has the release read again", async () => {
  const { secret, reread } = await saved([TAG_LAST_RELEASE]);
  type Ref = Parameters<typeof h.fake.refPayload>;
  const cases: [Ref[0], Ref[2], string, number][] = [
    ["push", "branch", "main", 1],
    ["push", "branch", "topic", 0],
    ["push", "branch", "v1.1.0", 0],
    ["push", "tag", "v1.1.0", 1],
    ["push", "tag", "nightly", 0],
    ["push", "tag", "main", 0],
    ["create", "tag", "v1.1.0-rc.1", 1],
    ["create", "tag", "vnext", 0],
    ["create", "branch", "v1.1.0", 0],
    ["delete", "tag", "v1.0.0", 1],
    ["delete", "tag", "nightly", 0],
    ["delete", "branch", "topic", 0],
  ];
  for (const [event, type, name, release] of cases) {
    expect([event, type, name, await reread(() => deliver(secret, event, h.fake.refPayload(event, repository, type, name)))]).toEqual([event, type, name, { release, runs: 0 }]);
  }
  expect(await reread(() => deliver(secret, "push", { repository: { full_name: repository } }))).toEqual({ release: 1, runs: 0 });
});

test("a push, a new tag and a deleted one are in the saved release with no page open", async () => {
  const { secret } = await saved([TAG_LAST_RELEASE]);
  const after = async (...[event, type, name]: ["push" | "create" | "delete", "branch" | "tag", string]) => {
    await deliver(secret, event, h.fake.refPayload(event, repository, type, name));
    await h.app.drain();
    const asked = h.fake.requests.length;
    const { latest, commits } = (await h.call("GET", `/api/releases?repository=${repository}`)).body;
    expect(h.fake.requests).toHaveLength(asked);
    return [latest.tag, commits.map((c: { message: string }) => c.message)];
  };
  h.fake.commit(repository, "fix: a pushed commit");
  expect(await after("push", "branch", "main")).toEqual(["v1.0.0", ["fix: a pushed commit"]]);
  const tagged = (tags: string[]) => h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags });
  tagged(["v1.0.0", "v1.1.0"]);
  expect(await after("create", "tag", "v1.1.0")).toEqual(["v1.1.0", []]);
  tagged(["v1.0.0"]);
  expect(await after("delete", "tag", "v1.1.0")).toEqual(["v1.0.0", []]);
});

test("any delivery has a listed repository's release read when none is saved yet", async () => {
  const { send, reread } = await saved([TAG_LAST_RELEASE]);
  await h.call("DELETE", `/api/release-repositories?repository=${repository}`);
  await h.call("POST", "/api/release-repositories", { repository });
  expect(await reread(() => send("workflow_job", {}))).toEqual({ release: 1, runs: 0 });
  expect(await reread(() => send("workflow_job", {}))).toEqual({ release: 0, runs: 0 });
});

/** Follow the changes an operator's page is told of. */
async function listen() {
  reader = (await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }))).body!.getReader();
  await reader.read();
}
const heard = async () => JSON.parse(new TextDecoder().decode((await reader!.read()).value).split("data: ")[1]!).changes.map(({ seen: _, ...change }: { seen?: string }) => change);

test("open pages are told of a release read again after a restart, though no delivery follows", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  await send("workflow_run", { workflow: "release.yml" });
  await h.call("DELETE", "/api/webhook"); // so what that delivery marked is all there is to read, with no catch-up
  await h.app.close();
  await h.restart();
  await listen();
  await h.tick();
  await h.app.drain();
  expect((await heard()).toSorted((a: { resource: string }, b: { resource: string }) => a.resource.localeCompare(b.resource))).toEqual([{ resource: "release", repository }, { resource: "runs", repository }]);
});

test("open pages are told of the run a job is in, of the run list for a run, and of the release for its own", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  await listen();
  const told = async (event: "workflow_run" | "workflow_job", run: Partial<FakeRun>) => {
    await send(event, run);
    await h.app.drain();
    await heard(); // the delivery itself; the rest follows once it can be read
    return heard();
  };
  expect(await told("workflow_job", {})).toEqual([{ resource: "run", repository, id: 42 }]);
  expect(await told("workflow_run", {})).toEqual([{ resource: "runs", repository, id: 42 }]);
  expect(await told("workflow_run", { workflow: "release.yml" })).toEqual([{ resource: "runs", repository, id: 42 }, { resource: "release", repository }]);
});

test("an answer read before a delivery's marks is not taken to show what it told of, though pages hear of something else meanwhile", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  await listen();
  const { store } = h.app;
  const mark = store.markSaved.bind(store);
  let early = 0;
  const count = (revision: string) => Number(revision.split(":")[1]);
  spyOn(store, "markSaved").mockImplementationOnce(async (...args) => {
    await h.createSchedule(); // tells pages of all that is logged by now
    early = count((await h.call("GET", `/api/runs?repository=${repository}`)).headers.get("x-scheduler-revision")!);
    await mark(...args);
  });
  await send("workflow_run", {});
  await h.app.drain();
  let seen: string | undefined;
  while (!seen) seen = JSON.parse(new TextDecoder().decode((await reader!.read()).value).split("data: ")[1]!).changes.find((c: { resource: string }) => c.resource === "runs")?.seen;
  expect(early).toBeGreaterThan(0);
  expect(count(seen)).toBeGreaterThan(early);
});

const job = { action: "in_progress", repository: { full_name: REPOS[0] }, workflow_job: { id: 1, status: "in_progress" } };
const started = { action: "in_progress", repository: job.repository, workflow_run: { id: 1, status: "in_progress" } };

test("a signed delivery is recorded, refreshes the all-repositories run list at once, and tells open pages", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const stream = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  reader = stream.body!.getReader();
  await reader.read(); // the retry line

  // The list across repositories reuses each one's runs for a minute; a delivery about one makes it read that one again.
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(0);
  h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(0);

  expect((await deliver(secret, "workflow_run", started)).status).toBe(204);
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
  expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("event: change\n");
  expect((await h.call("GET", "/api/webhook")).body).toMatchObject({ badge: { label: "Catching up" }, delivery: { at: new Date(h.clock.now()).toISOString(), event: "workflow_run", repository: REPOS[0] } });
});

test("a webhook supersedes any run list captured before its delivery", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs`);
  const old = h.call("GET", "/api/runs");
  try {
    await hold.captured;
    h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
    expect((await deliver(secret, "workflow_run", started)).status).toBe(204);
    expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
  } finally {
    hold.release();
    await old;
  }
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
});

test("a delivery updates the linked workflow in History and Schedules before its next poll", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const schedule = await h.createSchedule();
  const result = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  const id = result.body.occurrence.latestAttempt.run.id;
  const change = { ...job, action: "completed", workflow_job: { run_id: id, status: "completed" } };
  await deliver(secret, "workflow_job", { ...change, repository: { full_name: REPOS[1] } });
  await h.app.drain();
  expect((await h.history())[0].latestAttempt.workflow.status).toBeNull();
  await deliver(secret, "workflow_job", change);
  await h.app.drain();
  expect((await h.history())[0].latestAttempt.workflow.status).toBe("queued");

  h.fake.completeRun(id, "failure");
  const done = { repository: job.repository, workflow_run: { id } };
  await deliver(secret, "workflow_run", done);
  await h.app.drain();
  const latest = (await h.call("GET", "/api/schedules")).body.schedules[0].lastOccurrence;
  expect(latest.latestAttempt.workflow).toMatchObject({ status: "completed", conclusion: "failure" });
  expect((await h.history())[0].outcome).toBe("attention");
  const before = h.fake.requests.length;
  await deliver(secret, "workflow_job", change);
  await h.app.drain();
  expect(h.fake.requests).toHaveLength(before);
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("a signed burst is acknowledged before GitHub replies and drains one final status read", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s = await h.createSchedule();
  const id = (await h.call("POST", `/api/schedules/${s.id}/trigger`)).body.occurrence.latestAttempt.run.id;
  const path = `/repos/${REPOS[0]}/actions/runs/${id}`;
  const hold = h.fake.holdNext(path);
  const send = () => deliver(secret, "workflow_run", { repository: job.repository, workflow_run: { id } });
  try {
    expect((await send()).status).toBe(204);
    await hold.captured;
    h.fake.completeRun(id, "success");
    await Promise.all(Array.from({ length: 6 }, send));
  } finally {
    hold.release();
    await h.app.drain();
  }
  expect(h.fake.requests.filter((r) => r === "GET " + path)).toHaveLength(2);
  expect((await h.history())[0].latestAttempt.workflow.conclusion).toBe("success");
});

test("a delivery is refused with no secret, a wrong signature, or the secret a new one replaced", async () => {
  h = await harness();
  expect((await deliver("anything", "workflow_job", job)).status).toBe(404);

  const first = (await h.call("POST", "/api/webhook")).body.secret;
  expect((await deliver("not-the-secret", "workflow_job", job)).status).toBe(401);
  const second = (await h.call("POST", "/api/webhook")).body.secret;
  expect(second).not.toBe(first);
  expect((await deliver(first, "workflow_job", job)).status).toBe(401);
  expect((await h.call("GET", "/api/webhook")).body).toMatchObject({ badge: { label: "No delivery yet" }, delivery: null });
});

test("each event the App should send is on or missing, as GitHub says, and one it cannot be asked about is neither", async () => {
  h = await harness();
  const events = () => h.call("GET", "/api/webhook/events");
  const labels = (body: any) => body.events.map((e: any) => [e.name, e.badge.label, e.late !== null]);
  expect(labels((await events()).body)).toEqual([["Workflow runs", "On", false], ["Workflow jobs", "On", false], ["Pushes", "On", false], ["Branch or tag creation", "On", false], ["Branch or tag deletion", "On", false]]);
  h.fake.appEvents = ["workflow_run", "push", "issues"];
  const { body } = await events();
  expect(labels(body)).toEqual([["Workflow runs", "On", false], ["Workflow jobs", "Missing", true], ["Pushes", "On", false], ["Branch or tag creation", "Missing", true], ["Branch or tag deletion", "Missing", true]]);
  expect(body.settingsUrl).toBe(`${h.fake.url}/organizations/example-org/settings/apps/example-scheduler/permissions`);
  h.fake.faults.app.push({ kind: "status", status: 503, body: { message: "Unavailable" } });
  expect(await events()).toMatchObject({ status: 502, body: { error: expect.stringContaining("Unavailable") } });
});

test("the webhook's secret is the operator's alone", async () => {
  h = await harness();
  const token = (await h.call("POST", "/api/tokens", { name: "agent", repositories: null, permissions: { read: "all", runs: true, release: true } })).body.secret;
  for (const [method, path] of [["GET", "/api/webhook"], ["POST", "/api/webhook"], ["GET", "/api/webhook/events"]] as const) expect((await h.call(method, path, undefined, { authorization: `Bearer ${token}` })).status).toBe(403);
});
