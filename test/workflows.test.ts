import { afterEach, expect, test } from "bun:test";
import type { FakeWorkflow } from "../src/fake-github";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const file = (name: string, on: string): FakeWorkflow => ({ name, path: `.github/workflows/${name.toLowerCase()}.yml`, content: `name: ${name}\non: ${on}\njobs: {}\n` });
const WORKFLOWS: FakeWorkflow[] = [
  file("Map", "\n  workflow_dispatch:\n    inputs: {}\n  push:"),
  file("List", "[push, workflow_dispatch]"),
  file("Scalar", "workflow_dispatch"),
  file("Push", "push"),
  { ...file("Disabled", "workflow_dispatch"), state: "disabled_manually" },
  { name: "CodeQL", path: "dynamic/github-code-scanning/codeql" },
];
const listed = (body: { workflows: { name: string }[] }) => body.workflows.map((w) => w.name);

test("only active workflows with a workflow_dispatch trigger are listed, lists are reused for a minute, and unchanged files are read once", async () => {
  h = await harness();
  h.fake.setWorkflows(REPOS[0], WORKFLOWS);

  const first = await h.call("GET", `/api/workflows?repository=${REPOS[0]}`);
  expect(first.status).toBe(200);
  expect(first.body.filtered).toBe(true);
  expect(listed(first.body)).toEqual(["Map", "List", "Scalar"]);
  expect(first.body.workflows[0]).toMatchObject({ file: "map.yml", dispatchable: true });
  // Only the four active files in .github/workflows are read; the disabled one is skipped.
  expect(h.fake.blobRequests).toHaveLength(4);

  // Within a minute the list is served without asking GitHub, for workflows and refs alike.
  expect((await h.call("GET", `/api/refs?repository=${REPOS[0]}`)).status).toBe(200);
  const requests = h.fake.requests.length;
  for (const route of ["workflows", "refs"]) expect((await h.call("GET", `/api/${route}?repository=${REPOS[0].toUpperCase()}`)).status).toBe(200);
  expect(h.fake.requests).toHaveLength(requests);

  // After that it is listed again; an edited file has a new blob SHA and is read again, the others are not.
  h.clock.advance(MINUTE);
  h.fake.setWorkflows(REPOS[0], [file("Push", "[push, workflow_dispatch]"), ...WORKFLOWS.filter((w) => w.name !== "Push")]);
  expect(listed((await h.call("GET", `/api/workflows?repository=${REPOS[0]}`)).body)).toContain("Push");
  expect(h.fake.blobRequests).toHaveLength(5);
});

test("without Contents: read, every active workflow is listed, refs fall back to the default branch, and dispatch still works", async () => {
  h = await harness();
  h.fake.contentsGranted = false;
  h.fake.setWorkflows(REPOS[0], WORKFLOWS);
  h.fake.setRefs(REPOS[0], { defaultBranch: "trunk", branches: ["trunk", "dev"], tags: ["v1"] });

  const workflows = await h.call("GET", `/api/workflows?repository=${REPOS[0]}`);
  expect(workflows.body.filtered).toBe(false);
  expect(listed(workflows.body)).toEqual(["Map", "List", "Scalar", "Push", "CodeQL"]);
  expect(workflows.body.workflows.every((w: { dispatchable: unknown }) => w.dispatchable === null)).toBe(true);

  const refs = await h.call("GET", `/api/refs?repository=${REPOS[0]}`);
  expect(refs.body).toEqual({ defaultBranch: "trunk", branches: ["trunk"], tags: [], available: false, truncated: false });

  const s = await h.createSchedule();
  const triggered = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(triggered.body.occurrence.latestAttempt.dispatch.state).toBe("accepted");
});

test("unchanged reference pages revalidate without bodies and retain pagination through a changed page", async () => {
  h = await harness();
  h.fake.pageSize = 1;
  const refs = (last: string) => h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main", last], tags: ["v1"] });
  const read = async () => (await h.call("GET", `/api/refs?repository=${REPOS[0]}`)).body;
  refs("dev");
  const first = await read();
  expect(first.branches).toEqual(["main", "dev"]);
  const cold = h.fake.transfers.splice(0);
  expect(cold).toHaveLength(4);
  expect(cold.every((r) => r.bytes > 0 && r.status === 200)).toBe(true);
  h.clock.advance(MINUTE);
  expect(await read()).toEqual(first);
  const unchanged = h.fake.transfers.splice(0);
  expect(unchanged).toHaveLength(4);
  expect(unchanged.map((r) => r.bytes)).toEqual([0, 0, 0, 0]);
  expect(unchanged.every((r) => r.status === 304)).toBe(true);
  refs("preview");
  h.clock.advance(MINUTE);
  expect((await read()).branches).toEqual(["main", "preview"]);
  expect(h.fake.transfers.filter((r) => r.status === 200)).toHaveLength(1);
});

test("refs list the default branch first, then branches and tags, and report truncation at the page cap", async () => {
  h = await harness();
  h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["develop", "main", "release"], tags: ["v1.0.0", "v2.0.0"] });
  const refs = await h.call("GET", `/api/refs?repository=${REPOS[0]}`);
  expect(refs.body).toEqual({ defaultBranch: "main", branches: ["main", "develop", "release"], tags: ["v1.0.0", "v2.0.0"], available: true, truncated: false });

  h.clock.advance(MINUTE);
  h.fake.pageSize = 1;
  h.fake.setRefs(REPOS[0], { defaultBranch: "b0", branches: Array.from({ length: 12 }, (_, i) => `b${i}`), tags: [] });
  const capped = await h.call("GET", `/api/refs?repository=${REPOS[0]}`);
  expect(capped.body.branches).toHaveLength(10);
  expect(capped.body.truncated).toBe(true);
});

test("the listing routes require the operator credential, reject uninstalled repositories, and report GitHub failures", async () => {
  h = await harness();
  for (const route of ["workflows", "refs"]) {
    expect((await h.call("GET", `/api/${route}?repository=${REPOS[0]}`, undefined, { authorization: "" })).status).toBe(401);
    expect((await h.call("GET", `/api/${route}?repository=other-org/elsewhere`)).status).toBe(404);
  }
  h.fake.faults.token.push({ kind: "status", status: 500 });
  const failed = await h.call("GET", `/api/workflows?repository=${REPOS[0]}`);
  expect(failed.status).toBe(502);
  expect(failed.body.error).toContain("HTTP 500");
  for (const secret of [OPERATOR_TOKEN, ...h.fake.issuedTokens]) expect(failed.text).not.toContain(secret);
});

test("a workflow whose file name cannot be scheduled is offered by ID, and any valid git ref name can be saved", async () => {
  h = await harness();
  h.fake.setWorkflows(REPOS[0], [file("Nightly", "workflow_dispatch"), { ...file("Odd", "workflow_dispatch"), path: ".github/workflows/my workflow.yml" }]);
  const { workflows } = (await h.call("GET", `/api/workflows?repository=${REPOS[0]}`)).body;
  const [nightly, odd] = workflows;
  expect(nightly.value).toBe("nightly.yml");
  expect(odd.value).toBe(String(odd.id));
  for (const [workflow, ref] of [[odd.value, "v1.0.0+build"], [nightly.value, "feature/über"]]) {
    expect((await h.call("POST", "/api/schedules", { name: "Odd", repository: REPOS[0], workflow, ref, cron: "0 3 * * *", timezone: "UTC", inputs: {} })).status).toBe(201);
  }
});

test("a revoked token is dropped after a 401 on a paginated read, so the next listing recovers", async () => {
  h = await harness();
  h.fake.setWorkflows(REPOS[0], [file("Nightly", "workflow_dispatch")]);
  expect((await h.call("GET", `/api/workflows?repository=${REPOS[0]}`)).status).toBe(200);
  h.fake.revokeTokens({ actions: "read" });
  h.clock.advance(MINUTE);
  expect((await h.call("GET", `/api/workflows?repository=${REPOS[0]}`)).status).toBe(502);
  expect((await h.call("GET", `/api/workflows?repository=${REPOS[0]}`)).status).toBe(200);
});
