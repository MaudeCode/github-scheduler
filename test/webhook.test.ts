import { afterEach, expect, test } from "bun:test";
import { deliver as sendDelivery, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";

let h: Harness;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
afterEach(async () => {
  await reader?.cancel();
  reader = undefined;
  h?.cleanup();
});

const deliver = (secret: string, event: string, payload: unknown) => sendDelivery(h, secret, event, payload);

test("scoped webhook changes identify the affected run, not its job", async () => {
  h = harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const stream = await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  reader = stream.body!.getReader();
  await reader.read();
  await deliver(secret, "workflow_job", { repository: { full_name: REPOS[0] }, workflow_job: { id: 101, run_id: 42 } });
  await h.app.drain();
  await reader.read(); // the delivery itself; the runs follow once they can be read
  const frame = new TextDecoder().decode((await reader.read()).value);
  expect(JSON.parse(frame.split("data: ")[1]!).changes).toMatchObject([{ resource: "runs", repository: REPOS[0], id: 42 }]);
});

const job = { action: "in_progress", repository: { full_name: REPOS[0] }, workflow_job: { id: 1, status: "in_progress" } };

test("a signed delivery is recorded, refreshes the all-repositories run list at once, and tells open pages", async () => {
  h = harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const stream = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  reader = stream.body!.getReader();
  await reader.read(); // the retry line

  // The list across repositories reuses each one's runs for a minute; a delivery about one makes it read that one again.
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(0);
  h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(0);

  expect((await deliver(secret, "workflow_job", job)).status).toBe(204);
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
  expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("event: change\n");
  expect((await h.call("GET", "/api/webhook")).body).toMatchObject({ badge: { label: "Receiving" }, delivery: { at: new Date(h.clock.now()).toISOString(), event: "workflow_job", repository: REPOS[0] } });
});

test("a webhook supersedes any run list captured before its delivery", async () => {
  h = harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs`);
  const old = h.call("GET", "/api/runs");
  try {
    await hold.captured;
    h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
    expect((await deliver(secret, "workflow_job", job)).status).toBe(204);
    expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
  } finally {
    hold.release();
    await old;
  }
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
});

test("a delivery updates the linked workflow in History and Schedules before its next poll", async () => {
  h = harness();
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
  h = harness();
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
  h = harness();
  expect((await deliver("anything", "workflow_job", job)).status).toBe(404);

  const first = (await h.call("POST", "/api/webhook")).body.secret;
  expect((await deliver("not-the-secret", "workflow_job", job)).status).toBe(401);
  const second = (await h.call("POST", "/api/webhook")).body.secret;
  expect(second).not.toBe(first);
  expect((await deliver(first, "workflow_job", job)).status).toBe(401);
  expect((await h.call("GET", "/api/webhook")).body).toMatchObject({ badge: { label: "No delivery yet" }, delivery: null });
});

test("the webhook's secret is the operator's alone", async () => {
  h = harness();
  const token = (await h.call("POST", "/api/tokens", { name: "agent", repositories: null, permissions: { read: "all", runs: true, release: true } })).body.secret;
  for (const method of ["GET", "POST"]) expect((await h.call(method, "/api/webhook", undefined, { authorization: `Bearer ${token}` })).status).toBe(403);
});
