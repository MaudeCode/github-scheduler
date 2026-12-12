import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { REBUILD_RELEASE, TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC } from "../src/fake-github";
import type { WorkflowRun } from "../src/github";
import { promotionRunTag, releaseRunTag } from "../src/projection";
import { tagPayload } from "../src/signing";
import { compareVersions, latestRelease, nextReleases, parseVersion, suggestRelease } from "../src/validation";
import { REPOS, OPERATOR_TOKEN, deliver, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const repository = REPOS[0];
const state = (headers?: Record<string, string>) => h.call("GET", `/api/releases?repository=${repository}`, undefined, headers);
const cut = (tag: string, sha: string, headers?: Record<string, string>) => h.call("POST", "/api/releases", { repository, tag, sha }, headers);
const refWrites = () => h.fake.requests.filter((r) => r === `POST /repos/${repository}/git/refs`).length;
/** The repositories in the Releases page's first view. */
const page = async () => JSON.parse((await h.call("GET", "/releases")).text.match(/<script id="first-view"[^>]*>(.*?)<\/script>/s)![1]!).repositories;
const tokenFor = async (name: string, permissions: object, repositories: string[] | null = null) => ({ authorization: `Bearer ${(await h.call("POST", "/api/tokens", { name, permissions, repositories })).body.secret}` });

/** v1.0.0 and v1.1.0-rc.1 at an older commit, and two commits since. */
function released() {
  h = harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0", "v1.1.0-rc.1", "nightly"] });
  h.fake.commit(repository, "Add a feature");
  return h.fake.commit(repository, "Fix a bug\n\nLonger body");
}

test("a release tags the default branch head with a repository-limited Contents: write token, and its runs follow", async () => {
  const head = released();
  const before = await state();
  expect(before.status).toBe(200);
  expect(before.body).toMatchObject({
    defaultBranch: "main",
    head: { sha: head, message: "Fix a bug" },
    latest: { tag: "v1.1.0-rc.1" },
    unreleased: 2,
    next: { patch: "v1.1.0", minor: "v1.2.0", major: "v2.0.0" },
    runs: [],
  });

  const created = await cut("v1.1.0", head);
  expect(created.status).toBe(201);
  expect(created.body.release).toMatchObject({ repository, tag: "v1.1.0", sha: head });
  expect(h.fake.taggedCommit(repository, "v1.1.0")).toBe(head);
  expect(h.fake.tokenRequests.at(-1)).toMatchObject({ repositories: ["api"], permissions: { contents: "write" } });
  expect(h.fake.tagObject(repository, "v1.1.0")).toMatchObject({ message: "api 1.1.0" });
  expect(h.fake.tagObject(repository, "v1.1.0")!.tagger).toBeUndefined(); // unsigned without a signing key

  // The tag started the release workflow, and the release view follows it.
  const after = await state();
  expect(after.body).toMatchObject({ latest: { tag: "v1.1.0" }, unreleased: 0, next: { patch: "v1.1.1" } });
  expect(after.body.runs).toMatchObject([{ branch: "v1.1.0", event: "push", active: true }]);

  // A retry, say after a lost answer, is the same release and writes nothing.
  const retried = await cut("v1.1.0", head);
  expect([retried.status, retried.body.release.tag]).toEqual([200, "v1.1.0"]);
  expect(refWrites()).toBe(1);
});

test("a release is refused, and nothing is tagged, for a malformed or older version, a moved head, a taken tag, or GitHub's refusal", async () => {
  const head = released();
  const refused = async (tag: string, sha: string, status: number, error: string) => {
    const res = await cut(tag, sha);
    expect([tag, res.status, res.body.fields?.tag ?? res.body.fields?.sha ?? res.body.error]).toEqual([tag, status, expect.stringContaining(error)]);
  };
  await refused("1.2.0", head, 400, "Enter a version tag");
  await refused("v1.2.0+build", head, 400, "Enter a version tag");
  await refused("v1.2.0", "abc123", 400, "full commit SHA");
  await refused("v1.1.0-rc.0", head, 400, "Choose a version after v1.1.0-rc.1");
  await refused("v1.0.0", head, 409, "v1.0.0 already exists");

  const moved = h.fake.commit(repository, "Land something else");
  await refused("v1.1.0", head, 409, `main has moved to ${moved.slice(0, 7)}`);

  h.fake.contentsWriteGranted = false;
  await refused("v1.1.0", moved, 409, "The permissions requested are not granted");
  h.fake.contentsWriteGranted = true;
  h.fake.refuseRefs = "Repository rule violations found\n\nCannot create ref due to creations being restricted.";
  await refused("v1.1.0", moved, 409, "GitHub refused v1.1.0: Creating the tag failed: HTTP 422 Repository rule violations found");
  expect(refWrites()).toBe(1); // the one the ruleset refused
  expect(h.fake.taggedCommit(repository, "v1.1.0")).toBeNull();
});

test("with a signing key, the tag names the signer and carries an SSH signature over git's tag payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tag-signing-"));
  const keyFile = join(dir, "key");
  expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", keyFile]).exitCode).toBe(0);
  const signer = { TAG_SIGNING_KEY_FILE: keyFile, TAG_SIGNER_NAME: "Release Bot", TAG_SIGNER_EMAIL: "release-bot@example.com" };
  h = harness({ env: signer });
  const head = (await state()).body.head.sha;
  expect((await cut("v1.0.0", head)).status).toBe(201);

  const { message, tagger } = h.fake.tagObject(repository, "v1.0.0")!;
  expect(tagger).toMatchObject({ name: "Release Bot", email: "release-bot@example.com", date: new Date(h.clock.t).toISOString().replace(/\.\d+Z$/, "Z") });
  // GitHub stores the message as sent, so the signature at its end covers the object GitHub writes. OpenSSH is the judge.
  const [text, signature] = message.split(/(?=-----BEGIN SSH SIGNATURE-----)/);
  expect(text).toBe("api 1.0.0\n");
  writeFileSync(join(dir, "sig"), signature!);
  const check = Bun.spawnSync(["ssh-keygen", "-Y", "check-novalidate", "-n", "git", "-s", join(dir, "sig")], { stdin: Buffer.from(tagPayload("v1.0.0", head, "api 1.0.0", tagger!)) });
  expect([check.exitCode, check.stdout.toString()]).toEqual([0, expect.stringContaining("Good \"git\" signature")]);

  // Half a setup would cut unsigned tags without saying so; it does not start.
  const base = { FAKE_GITHUB: "1", OPERATOR_TOKEN: "x".repeat(16) };
  expect(() => loadConfig({ ...base, TAG_SIGNER_NAME: "Release Bot" })).toThrow("Tag signing is partially configured");
  writeFileSync(keyFile, "not a key");
  expect(() => loadConfig({ ...base, ...signer })).toThrow("must be an OpenSSH ed25519 private key without a passphrase");
});

test("a signed progress event reuses the matching release snapshot until completion", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC]);
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const { id } = (await cut("v1.1.0", head)).body.release.run;
  const initial = (await state()).body;
  const stream = await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  const reader = stream.body!.getReader();
  try {
    await reader.read();
    const event = async (status: string) => {
      await deliver(h, secret, "workflow_run", { repository: { full_name: repository }, workflow_run: { id, status, event: "workflow_dispatch" } });
      const frame = new TextDecoder().decode((await reader.read()).value);
      return JSON.parse(frame.split("data: ")[1]!).changes.find((c: { resource: string }) => c.resource === "runs");
    };
    const change = await event("in_progress");
    expect(change.progress).toBe("release");
    const before = h.fake.requests.length;
    const result = await h.call("GET", `/api/releases?repository=${repository}&progress=${change.progress}`);
    expect(result.body).toEqual(initial);
    expect(h.fake.requests.slice(before)).toEqual([`GET /repos/${repository}/actions/workflows/release.yml/runs`]);
    h.fake.completeRun(id);
    expect((await event("completed")).progress).toBeUndefined();
    expect((await state()).body.latest.tag).toBe("v1.1.0");
  } finally {
    await reader.cancel();
  }
});

test("following a release reads just its runs until it succeeds and the tag appears", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  const start = await cut("v1.1.0", head);
  const follow = async () => (await h.call("GET", `/api/releases?repository=${repository}&progress=1`)).body;
  const cold = await state();
  expect(cold.body.attempt.state).toBe("running");
  const before = h.fake.requests.length;
  expect(await follow()).toEqual(cold.body);
  expect(h.fake.requests.slice(before)).toEqual([`GET /repos/${repository}/actions/workflows/release.yml/runs`]);

  h.fake.tagListLagMs = 10_000;
  h.fake.completeRun(start.body.release.run.id);
  expect((await follow()).attempt.state).toBe("running");
  h.clock.advance(11_000);
  const shipped = await follow();
  expect([shipped.latest.tag, shipped.attempt, shipped.unreleased]).toEqual(["v1.1.0", null, 0]);
  h.fake.commit(repository, "feat: external change");
  h.clock.advance(61_000);
  expect((await follow()).unreleased).toBe(1);
});

test("a tag-last repository releases by dispatching its release workflow, which tags only when it succeeds", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  const dispatches = () => h.fake.dispatchRequests.length;
  expect((await state()).body).toMatchObject({ mode: "dispatch", attempt: null, latest: { tag: "v1.1.0-rc.1" }, runs: [] });

  const started = await cut("v1.1.0", head);
  expect([started.status, started.body.release]).toEqual([202, expect.objectContaining({ tag: "v1.1.0", sha: head, run: expect.objectContaining({ id: expect.any(Number) }) })]);
  expect(h.fake.dispatchRequests).toEqual([{ repository, workflow: "release.yml", ref: "main", inputs: { tag: "v1.1.0", sha: head } }]);
  // The scheduler never tags a tag-last repository: it asks for no Contents: write and writes no ref.
  expect([h.fake.taggedCommit(repository, "v1.1.0"), refWrites(), h.fake.tokenRequests.some((t) => t.permissions.contents === "write")]).toEqual([null, 0, false]);
  expect((await state()).body.attempt).toMatchObject({ tag: "v1.1.0", state: "running", badge: { tone: "pending" }, run: { id: started.body.release.run.id, title: "Release v1.1.0" } });

  // While its run is going, cutting it again is the same release.
  const again = await cut("v1.1.0", head);
  expect([again.status, again.body.release.run.id, dispatches()]).toEqual([200, started.body.release.run.id, 1]);

  // A failed run leaves no tag, and the same version is cut again.
  h.fake.completeRun(started.body.release.run.id, "failure");
  const failed = (await state()).body;
  expect([failed.latest.tag, failed.attempt]).toEqual(["v1.1.0-rc.1", expect.objectContaining({ tag: "v1.1.0", state: "failed", badge: { label: "v1.1.0 failed", tone: "error" } })]);
  const retried = await cut("v1.1.0", head);
  expect([retried.status, dispatches(), h.fake.taggedCommit(repository, "v1.1.0")]).toEqual([202, 2, null]);

  // The run that succeeds creates the tag. Until GitHub's tag list holds it, the version is still being released,
  // so a page following it does not settle on the release before.
  h.fake.tagListLagMs = 10_000;
  h.fake.completeRun(retried.body.release.run.id);
  const settling = (await state()).body;
  expect([settling.latest.tag, settling.attempt]).toEqual(["v1.1.0-rc.1", expect.objectContaining({ tag: "v1.1.0", state: "running" })]);
  h.clock.advance(11_000);
  // Listed, the version is released and no longer an attempt.
  const shipped = (await state()).body;
  expect([h.fake.taggedCommit(repository, "v1.1.0"), shipped.latest.tag, shipped.attempt]).toEqual([head, "v1.1.0", null]);
  expect(shipped.runs.map((r: { id: number }) => r.id)).toEqual([retried.body.release.run.id, started.body.release.run.id]);
  expect([(await cut("v1.1.0", head)).status, dispatches()]).toEqual([200, 2]);
});

test("a tag-last repository releases a commit its default branch has moved past", async () => {
  const picked = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  h.fake.commit(repository, "Land something else");
  const started = await cut("v1.1.0", picked);
  expect([started.status, h.fake.dispatchRequests]).toEqual([202, [{ repository, workflow: "release.yml", ref: "main", inputs: { tag: "v1.1.0", sha: picked } }]]);
  // Its run is on the head, and cutting it again for the picked commit is still the same release.
  const again = await cut("v1.1.0", picked);
  expect([again.status, again.body.release.run.id, h.fake.dispatchRequests.length]).toEqual([200, started.body.release.run.id, 1]);
});

test("one version starts one release: cuts at the same moment, and a cut before GitHub lists the run, start nothing more", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  const dispatches = () => h.fake.dispatchRequests.length;
  // Both look for a run before either has dispatched; a dispatch has no uniqueness of its own.
  const both = await Promise.all([cut("v1.1.0", head), cut("v1.1.0", head)]);
  expect([both.map((r) => r.status).sort(), dispatches()]).toEqual([[200, 202], 1]);
  expect(both[0]!.body.release.run.id).toBe(both[1]!.body.release.run.id);

  // GitHub accepted the dispatch but its run list has not caught up: the start still stands.
  h.fake.completeRun(both[0]!.body.release.run.id, "failure");
  h.fake.runListLagMs = 10_000;
  const retried = await cut("v1.1.0", head);
  const again = await cut("v1.1.0", head);
  expect([retried.status, again.status, again.body.release.run.id, dispatches()]).toEqual([202, 200, retried.body.release.run.id, 2]);
  // Listed and failed, it is a retry again.
  h.clock.advance(11_000);
  h.fake.completeRun(retried.body.release.run.id, "failure");
  expect([(await cut("v1.1.0", head)).status, dispatches()]).toEqual([202, 3]);

  // GitHub made the run but its answer was a 5xx: the start is unknown, and cutting again must not make a second.
  h.clock.advance(11_000);
  h.fake.completeRun(h.fake.runs.at(-1)!.id, "failure");
  h.fake.faults.dispatch.push({ kind: "create-then-status", status: 502 });
  const lost = await cut("v1.1.0", head);
  expect([lost.status, lost.body.error]).toEqual([502, expect.stringContaining("Could not confirm v1.1.0 started")]);
  expect([(await cut("v1.1.0", head)).status, dispatches()]).toEqual([200, 4]);
  // Once the run GitHub made is listed, it is the release in progress.
  h.clock.advance(11_000);
  const found = await cut("v1.1.0", head);
  expect([found.status, found.body.release.run.id, dispatches()]).toEqual([200, h.fake.runs.at(-1)!.id, 4]);

  // A request GitHub turned away before any run could exist leaves nothing to remember: the next cut starts the release.
  h.fake.completeRun(found.body.release.run.id, "failure");
  h.clock.advance(31_000);
  h.fake.faults.dispatch.push({ kind: "status", status: 401, body: { message: "Bad credentials" } });
  const unsent = await cut("v1.1.0", head);
  expect([unsent.status, unsent.body.error]).toEqual([502, expect.stringContaining("Could not start v1.1.0")]);
  const before = dispatches();
  expect([(await cut("v1.1.0", head)).status, dispatches() - before]).toEqual([202, 1]);

  // The same when GitHub is rate limiting: an error saying when to try again, never "started".
  h.fake.completeRun(h.fake.runs.at(-1)!.id, "failure");
  h.clock.advance(31_000);
  h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
  const limited = await cut("v1.1.0", head);
  expect([limited.status, limited.body.error, limited.body.retryAt]).toEqual([503, expect.stringContaining("Could not start v1.1.0"), expect.any(String)]);
  h.clock.advance(61_000);
  expect((await cut("v1.1.0", head)).status).toBe(202);
});

test("a release still running is found behind many newer runs of the same workflow for other events", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  const started = await cut("v1.1.0", head);
  // The workflow also builds pushes, and a busy branch has made more of those than a first page holds.
  for (let i = 0; i < 40; i++) {
    h.clock.advance(1000);
    h.fake.addRun({ repository, workflow: "release.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  }
  const again = await cut("v1.1.0", head);
  expect([again.status, again.body.release.run.id, h.fake.dispatchRequests.length]).toEqual([200, started.body.release.run.id, 1]);
  expect((await state()).body.attempt).toMatchObject({ tag: "v1.1.0", state: "running" });
});

test("a version being released from one commit is refused for another, not answered as the same release", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  expect((await cut("v1.1.0", head)).status).toBe(202);
  const moved = h.fake.commit(repository, "Land something else");
  const other = await cut("v1.1.0", moved);
  expect([other.status, other.body.error, h.fake.dispatchRequests.length]).toEqual([409, `v1.1.0 is already being released from ${head.slice(0, 7)}`, 1]);
});

test("a version whose release run succeeded is not started again while its tag has yet to show", async () => {
  const head = released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  // The run finished between the tag check and the run list: it succeeded, and GitHub does not show the tag yet.
  const shipped = h.fake.addRun({ repository, workflow: "release.yml", event: "workflow_dispatch", ref: "main", sha: head, inputs: { tag: "v1.1.0" }, status: "completed", conclusion: "success", createdAt: h.clock.t });
  const again = await cut("v1.1.0", head);
  expect([again.status, again.body.release.run.id, h.fake.dispatchRequests.length]).toEqual([200, shipped.id, 0]);
});

test("release and workflow discovery share one directory and each blob across the named fallback", async () => {
  h = harness();
  const publish = { ...TAG_LAST_RELEASE, path: ".github/workflows/publish.yml" };
  h.fake.setWorkflows(repository, [publish, TESTFLIGHT_PUBLIC, { ...publish, name: "Copy", path: ".github/workflows/copy.yml" }]);
  const result = await state();
  expect(result.body).toMatchObject({ mode: "dispatch", public: { workflow: "testflight-public.yml" } });
  expect(h.fake.requests.filter((r) => r === `GET /repos/${repository}/contents/.github/workflows`)).toHaveLength(1);
  expect(h.fake.blobRequests).toHaveLength(2);
});

test("a later release lookup does not extend the directory freshness window", async () => {
  h = harness();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  expect((await h.call("GET", `/api/workflows?repository=${repository}`)).status).toBe(200);
  h.clock.advance(59_000);
  expect((await state()).body.mode).toBe("dispatch");
  h.fake.setWorkflows(repository, []);
  h.clock.advance(1_000);
  expect((await state()).body.mode).toBe("tag");
});

test("a repository releases by dispatch when release.yml, or else a workflow named Release, takes tag and sha", async () => {
  h = harness();
  const mode = async () => (await state()).body.mode;
  const other = { ...TAG_LAST_RELEASE, path: ".github/workflows/publish.yml" };
  const plain = { ...TAG_LAST_RELEASE, content: "name: Release\non: [push, workflow_dispatch]\n" };
  for (const [workflows, expected] of [
    [[], "tag"],
    [[plain], "tag"],
    [[other], "dispatch"],
    [[{ ...other, name: "Publish", content: other.content!.replace("name: Release", "name: Publish") }], "tag"],
    [[plain, other], "tag"],
  ] as const) {
    h.fake.setWorkflows(repository, [...workflows]);
    h.clock.advance(61_000); // past the cached answer
    expect([workflows.map((w) => w.path), await mode()]).toEqual([workflows.map((w) => w.path), expected]);
  }
  // The workflow named Release is the one dispatched.
  h.fake.setWorkflows(repository, [other]);
  h.clock.advance(61_000);
  expect((await cut("v0.0.1", (await state()).body.head.sha)).status).toBe(202);
  expect(h.fake.dispatchRequests.at(-1)?.workflow).toBe("publish.yml");
});

/** Released, on the Releases page, and with the TestFlight Public workflow. */
async function publishable() {
  released();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC]);
  await h.call("POST", "/api/release-repositories", { repository });
}
const makePublic = (tag: string, headers?: Record<string, string>) => h.call("POST", "/api/releases/public", { repository, tag }, headers);
const promotion = async () => (await state()).body.public;

test("a rebuild advances the public candidate only after success and leaves the release tag alone", async () => {
  h = harness();
  const tag = "v1.0.0";
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: [tag] });
  const original = h.fake.taggedCommit(repository, tag);
  const sha = h.fake.commit(repository, "Fix launch");
  h.fake.setWorkflows(repository, [REBUILD_RELEASE, TESTFLIGHT_PUBLIC]);
  await h.call("POST", "/api/release-repositories", { repository });
  const publicRun = await makePublic(tag);
  h.fake.completeRun(publicRun.body.promotion.run.id);
  const rebuild = () => h.call("POST", "/api/releases/rebuild", { repository, tag, sha });
  expect((await state()).body.rebuild.available).toBe(true);
  const result = await rebuild();
  expect(result.status).toBe(202);
  expect(h.fake.dispatchRequests.at(-1)).toEqual({ repository, workflow: "release.yml", ref: "main", inputs: { tag, sha, rebuild: "true" } });
  expect((await rebuild()).status).toBe(200);
  expect((await state()).body.runs[0].active).toBe(true);
  expect((await promotion()).runs[0].state).toBe("succeeded");
  h.fake.completeRun(result.body.release.run.id);
  const rebuilt = (await state()).body;
  expect(rebuilt.public.runs).toEqual([]);
  expect(rebuilt.rebuild.available).toBe(false);
  expect(h.fake.taggedCommit(repository, tag)).toBe(original);
  expect((await rebuild()).status).toBe(200);
  expect(h.fake.dispatchRequests).toHaveLength(2);
  h.fake.commit(repository, "Another correction");
  expect((await rebuild()).status).toBe(409);
});

test("a rebuild requires release permission and an opted-in workflow", async () => {
  await publishable();
  const { latest, head } = (await state()).body;
  const request = { repository, tag: latest.tag, sha: head.sha };
  expect((await h.call("POST", "/api/releases/rebuild", request, await tokenFor("reader", { runs: true }))).status).toBe(403);
  expect((await h.call("POST", "/api/releases/rebuild", request)).status).toBe(422);
  expect(h.fake.dispatchRequests).toHaveLength(0);
});

test("following a promotion leaves idle release runs alone", async () => {
  await publishable();
  const started = await makePublic("v1.0.0");
  expect(started.status).toBe(202);
  const cold = await state();
  const before = h.fake.requests.length;
  const poll = await h.call("GET", `/api/releases?repository=${repository}&progress=public`);
  expect(poll.body).toEqual(cold.body);
  expect(h.fake.requests.slice(before)).toEqual([`GET /repos/${repository}/actions/workflows/testflight-public.yml/runs`]);
});

test("a repository offers making a release public only with a testflight-public.yml that takes a tag", async () => {
  released();
  expect(await promotion()).toBeNull();
  h.fake.setWorkflows(repository, [{ ...TESTFLIGHT_PUBLIC, content: "name: TestFlight Public\non: workflow_dispatch\n" }]);
  h.clock.advance(61_000); // past the cached answer
  expect(await promotion()).toBeNull();
  h.fake.setWorkflows(repository, [TESTFLIGHT_PUBLIC]);
  h.clock.advance(61_000);
  expect(await promotion()).toEqual({ workflow: "testflight-public.yml", runs: [] });
});

test("a shipped version is made public by dispatching TestFlight Public with its tag, once while a run is going, again after one failed", async () => {
  await publishable();
  const dispatches = () => h.fake.dispatchRequests.length;
  const started = await makePublic("v1.1.0-rc.1");
  expect([started.status, started.body.promotion]).toEqual([202, { repository, tag: "v1.1.0-rc.1", run: expect.objectContaining({ id: expect.any(Number) }) }]);
  expect(h.fake.dispatchRequests).toEqual([{ repository, workflow: "testflight-public.yml", ref: "main", inputs: { tag: "v1.1.0-rc.1" } }]);
  const id = started.body.promotion.run.id;
  expect((await promotion()).runs).toEqual([{ tag: "v1.1.0-rc.1", state: "queued", run: expect.objectContaining({ id, title: "TestFlight Public v1.1.0-rc.1" }) }]);

  const again = await makePublic("v1.1.0-rc.1");
  expect([again.status, again.body.promotion.run.id, dispatches()]).toEqual([200, id, 1]);
  h.fake.runs.find((r) => r.id === id)!.status = "in_progress";
  expect((await promotion()).runs[0].state).toBe("running");

  h.fake.completeRun(id, "failure");
  expect((await promotion()).runs[0].state).toBe("failed");
  const retried = await makePublic("v1.1.0-rc.1");
  expect([retried.status, dispatches()]).toEqual([202, 2]);
  h.fake.completeRun(retried.body.promotion.run.id);
  expect((await promotion()).runs).toEqual([expect.objectContaining({ state: "succeeded", run: expect.objectContaining({ id: retried.body.promotion.run.id }) })]);
});

test("making a release public is refused for a tag that is no shipped version, a repository without the workflow or off the page, and a token without release", async () => {
  released();
  expect([(await makePublic("v1.0.0")).status, (await makePublic("v1.0.0")).body.error]).toEqual([404, `${repository} is not on the Releases page`]);
  await h.call("POST", "/api/release-repositories", { repository });
  const noWorkflow = await makePublic("v1.0.0");
  expect([noWorkflow.status, noWorkflow.body.error]).toEqual([422, expect.stringContaining(`${repository} has no TestFlight Public workflow`)]);
  h.fake.setWorkflows(repository, [TESTFLIGHT_PUBLIC]);
  h.clock.advance(61_000);
  for (const tag of ["v9.9.9", "nightly", "1.0.0", ""]) {
    const res = await makePublic(tag);
    expect([tag, res.status, res.body.fields?.tag]).toEqual([tag, 422, expect.any(String)]);
  }
  const none = await tokenFor("none", { runs: true });
  const refused = await makePublic("v1.0.0", none);
  expect([refused.status, refused.body.error]).toEqual([403, "This token needs the release permission"]);
  expect(h.fake.dispatchRequests).toEqual([]);
  expect((await makePublic("v1.0.0", await tokenFor("releaser", { release: true }))).status).toBe(202);
});

test("a run is a release or a promotion only by its exact title", () => {
  const titled = (title: string) => ({ title }) as WorkflowRun;
  expect(["TestFlight Public v1.2.3", "Release v1.2.3", "TestFlight Public v1.2.3 again", "TestFlight Public main"].map((t) => [promotionRunTag(titled(t)), releaseRunTag(titled(t))])).toEqual([
    ["v1.2.3", null],
    [null, "v1.2.3"],
    [null, null],
    [null, null],
  ]);
});

test("API tokens need the release permission and stay inside their repositories", async () => {
  const head = released();
  const issue = (name: string, permissions: object) => tokenFor(name, permissions, [REPOS[1]]);
  const none = await issue("none", { runs: true });
  const list = (headers: Record<string, string>) => h.call("GET", "/api/release-repositories", undefined, headers);
  const add = (name: string, headers: Record<string, string>) => h.call("POST", "/api/release-repositories", { repository: name }, headers);
  for (const res of [await state(none), await cut("v1.1.0", head, none), await list(none), await add(REPOS[1], none)]) {
    expect([res.status, res.body.error]).toEqual([403, "This token needs the release permission"]);
  }
  const releaser = await issue("releaser", { release: true });
  expect((await state(releaser)).status).toBe(404);
  expect((await cut("v1.1.0", head, releaser)).body.fields.repository).toBe("Choose a repository the GitHub App is installed on");
  expect((await h.call("GET", `/api/releases?repository=${REPOS[1]}`, undefined, releaser)).status).toBe(200);

  // On the Releases page's list too: another repository is not installed, and the operator's others are not shown.
  expect((await add(repository, releaser)).body.fields.repository).toBe("Choose a repository the GitHub App is installed on");
  expect(await page()).toEqual([]);
  await h.call("POST", "/api/release-repositories", { repository });
  expect((await list(releaser)).body.repositories).toEqual([]);
  expect((await add(REPOS[1], releaser)).body.repositories).toEqual([REPOS[1]]);
  expect(await page()).toEqual([repository, REPOS[1]]);
});

test("the Releases page lists only the repositories added to it, and shows what is unreleased", async () => {
  const head = released();
  expect(await page()).toEqual([]);

  const added = await h.call("POST", "/api/release-repositories", { repository: repository.toUpperCase() });
  expect([added.status, added.body.repositories]).toEqual([201, [repository]]);
  await h.call("POST", "/api/release-repositories", { repository });
  expect(await page()).toEqual([repository]);
  expect((await h.call("POST", "/api/release-repositories", { repository: "other-org/elsewhere" })).body.fields.repository).toContain("installed");

  // The newest unreleased commits come first, by their first line.
  const view = (await state()).body;
  expect(view.commits.map((c: { message: string; sha: string }) => [c.message, c.sha])).toEqual([["Fix a bug", head], ["Add a feature", expect.any(String)]]);

  // The list doesn't limit what a token with release may cut.
  const token = await tokenFor("releaser", { release: true });
  expect((await h.call("GET", `/api/releases?repository=${REPOS[1]}`, undefined, token)).status).toBe(200);

  // Only the operator takes one off.
  expect((await h.call("DELETE", `/api/release-repositories?repository=${repository}`, undefined, token)).status).toBe(403);
  // A repository the App left can still be taken off.
  h.fake.uninstall(repository);
  h.clock.advance(61_000);
  expect((await h.call("DELETE", `/api/release-repositories?repository=${repository}`)).body.repositories).toEqual([]);
  expect((await h.call("DELETE", `/api/release-repositories?repository=${repository}`)).status).toBe(404);
});

test("an API token with release puts a repository on the Releases page and sets its automatic patch release", async () => {
  released();
  const token = await tokenFor("releaser", { release: true });
  const add = (body: object) => h.call("POST", "/api/release-repositories", body, token);
  const added = await add({ repository });
  expect([added.status, added.body.repositories]).toEqual([201, [repository]]);
  expect((await add({ repository })).status).toBe(201); // safe to retry
  expect(await page()).toEqual([repository]);

  expect((await add({ repository, patchAfterDays: 80 })).status).toBe(201);
  expect((await state()).body.patch.afterDays).toBe(80);
  await add({ repository }); // left out, the days stay
  expect((await state()).body.patch.afterDays).toBe(80);
  for (const [name, days] of [[REPOS[1], 0], [REPOS[1], 3651], [REPOS[1], "80"], [repository, 0]] as const) {
    const res = await add({ repository: name, patchAfterDays: days });
    expect([name, days, res.status, res.body.fields?.patchAfterDays]).toEqual([name, days, 400, expect.stringContaining("whole number")]);
  }
  expect(await page()).toEqual([repository]);
  expect((await state()).body.patch.afterDays).toBe(80);
  await add({ repository, patchAfterDays: null });
  expect((await state()).body.patch).toBeNull();
});

test("a release a token cuts puts its repository on the Releases page, by tag and by dispatch; a refused one adds nothing", async () => {
  const head = released();
  const token = await tokenFor("releaser", { release: true });
  expect((await cut("v1.0.0", head, token)).status).toBe(409);
  expect((await cut("1.2.0", head, token)).status).toBe(400);
  expect(await page()).toEqual([]);
  expect((await cut("v1.1.0", head, token)).status).toBe(201);
  expect(await page()).toEqual([repository]);

  h.fake.setWorkflows(REPOS[1], [TAG_LAST_RELEASE]);
  const dispatched = await h.call("POST", "/api/releases", { repository: REPOS[1], tag: "v0.1.0", sha: h.fake.head(REPOS[1]).sha }, token);
  expect(dispatched.status).toBe(202);
  expect(await page()).toEqual([repository, REPOS[1]]);
});

const DAY = 24 * 60 * 60_000;
const setPatchDays = (patchAfterDays: unknown, headers?: Record<string, string>) => h.call("PUT", `/api/release-repositories?repository=${repository}`, { patchAfterDays }, headers);

/** v1.0.0 at the head, with nothing since, on the Releases page. */
async function listedRelease() {
  h = harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  await h.call("POST", "/api/release-repositories", { repository });
  return h.fake.head(repository).sha;
}

test("the automatic patch days are the operator's to set, in whole days, for a repository on the Releases page", async () => {
  await listedRelease();
  expect((await setPatchDays(0)).body.fields.patchAfterDays).toContain("whole number");
  expect((await setPatchDays(1.5)).status).toBe(400);
  expect((await setPatchDays(90, await tokenFor("releaser", { release: true }))).status).toBe(403);
  expect((await h.call("PUT", `/api/release-repositories?repository=${REPOS[1]}`, { patchAfterDays: 90 })).status).toBe(404); // not on the page

  expect((await setPatchDays(90)).body).toEqual({ repository, patchAfterDays: 90 });
  expect((await state()).body.patch).toEqual({ afterDays: 90, dueAt: new Date(h.clock.now() + 90 * DAY).toISOString() });
  expect((await setPatchDays(null)).body.patchAfterDays).toBeNull();
  expect((await state()).body.patch).toBeNull();
});

test("a repository with no release in its automatic patch days gets the next patch of its head, with nothing new in it", async () => {
  const head = await listedRelease();
  await setPatchDays(90);
  await h.tick();
  h.clock.advance(89 * DAY);
  await h.tick();
  expect(h.fake.taggedCommit(repository, "v1.0.1")).toBeNull();

  h.clock.advance(1 * DAY);
  await h.tick();
  expect(h.fake.taggedCommit(repository, "v1.0.1")).toBe(head);
  // The new tag is dated now, so the next patch is 90 days off.
  h.clock.advance(1 * DAY);
  await h.tick();
  expect(h.fake.taggedCommit(repository, "v1.0.2")).toBeNull();
  expect((await state()).body.patch.dueAt).toBe(new Date(h.clock.now() + 89 * DAY).toISOString());

  // Turned off, nothing more is cut however old the release gets.
  await setPatchDays(null);
  h.clock.advance(200 * DAY);
  await h.tick();
  expect(h.fake.taggedCommit(repository, "v1.0.2")).toBeNull();
});

/** A tag-last repository 90 days past its release, whose automatic patch of the unchanged head has just been started. */
async function patchStarted() {
  const head = await listedRelease();
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  await setPatchDays(90);
  h.clock.advance(90 * DAY);
  await h.tick();
  expect(h.fake.dispatchRequests).toEqual([{ repository, workflow: "release.yml", ref: "main", inputs: { tag: "v1.0.1", sha: head } }]);
  return (await state()).body.attempt.run.id as number;
}
const patchesStarted = () => h.fake.dispatchRequests.map((d) => d.inputs.tag);

test("an automatic patch whose tag carries no date of its own is not cut again the next day", async () => {
  // The release workflow tags the unchanged head with a lightweight tag, which is dated by its 90-day-old commit.
  const run = await patchStarted();
  h.fake.completeRun(run);
  expect((await state()).body.latest.tag).toBe("v1.0.1");
  h.clock.advance(1 * DAY);
  await h.tick();
  expect(patchesStarted()).toEqual(["v1.0.1"]);
  // The view dates the release by the cut, so the next patch is 90 days from it.
  expect((await state()).body.patch.dueAt).toBe(new Date(h.clock.now() + 89 * DAY).toISOString());
});

test("an automatic patch that failed left no release, and is started again at the next check", async () => {
  const run = await patchStarted();
  h.fake.completeRun(run, "failure");
  h.clock.advance(1 * DAY);
  await h.tick();
  expect(patchesStarted()).toEqual(["v1.0.1", "v1.0.1"]);
});

test("the release view suggests the bump the unreleased commits call for, and says when the latest release was tagged", async () => {
  h = harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  const suggested = async () => (await state()).body.suggested;
  expect((await state()).body.latest.releasedAt).toBe(new Date(h.clock.now()).toISOString());
  expect(await suggested()).toEqual({ bump: "patch", reason: "Nothing new since v1.0.0" });
  h.fake.commit(repository, "fix: a typo");
  h.fake.commit(repository, "Tidy up");
  expect(await suggested()).toEqual({ bump: "patch", reason: "No features since v1.0.0" });
  h.fake.commit(repository, "feat(ui): a new page");
  expect(await suggested()).toEqual({ bump: "minor", reason: "1 feature since v1.0.0" });
  // A breaking change is named by a `!` or by a footer in the body, under any type.
  h.fake.commit(repository, "refactor: move the config\n\nBREAKING CHANGE: the old path is gone");
  h.fake.commit(repository, "feat!: drop the v1 API");
  expect(await suggested()).toEqual({ bump: "major", reason: "2 breaking changes since v1.0.0" });
});

test("a suggested bump never guesses a first major, starts at v0.1.0, and finishes a prerelease", () => {
  expect(suggestRelease("v0.4.0", ["feat!: drop the old flags"])).toEqual({ bump: "minor", reason: "1 breaking change since v0.4.0" });
  expect(suggestRelease(null, ["feat: everything"])).toEqual({ bump: "minor", reason: "First release" });
  expect(suggestRelease("v1.1.0-rc.1", ["feat!: more"])).toEqual({ bump: "patch", reason: "Finishes v1.1.0-rc.1" });
  // Past what one comparison lists, the commits are not all read: no bump is suggested, and the reason says why.
  expect(suggestRelease("v1.0.0", [], 300)).toEqual({ bump: null, reason: "300 commits since v1.0.0, too many to read" });
});

test("versions order by Semantic Versioning precedence, ignoring tags that are not versions", () => {
  const ordered = ["v1.0.0-alpha", "v1.0.0-alpha.1", "v1.0.0-alpha.beta", "v1.0.0-beta", "v1.0.0-beta.2", "v1.0.0-beta.11", "v1.0.0-rc.1", "v1.0.0", "v1.0.1", "v1.10.0", "v2.0.0"];
  for (let i = 1; i < ordered.length; i++) expect([ordered[i - 1], compareVersions(parseVersion(ordered[i - 1]!)!, parseVersion(ordered[i]!)!) < 0]).toEqual([ordered[i - 1], true]);
  expect(latestRelease(["v1.10.0", "v1.9.0", "v2.0.0-rc.1", "nightly", "v3", "release-set-abc"])).toBe("v2.0.0-rc.1");
  expect(latestRelease(["nightly"])).toBeNull();
  expect(nextReleases(null)).toEqual({ patch: "v0.0.1", minor: "v0.1.0", major: "v1.0.0" });
  expect(parseVersion("v01.0.0")).toBeNull();
  expect(parseVersion("v1.0.0-01")).toBeNull();
});
