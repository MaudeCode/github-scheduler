import { afterEach, expect, test } from "bun:test";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION } from "../src/fake-github";
import { MINUTE, REPOS, deliver, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const repository = REPOS[0];
const release = async () => (await h.call("GET", `/api/releases?repository=${repository}&fresh=1`)).body;
const list = () => h.call("POST", "/api/release-repositories", { repository });
const rows = () => (h.app.store.db.query("SELECT kind, COUNT(*) AS n FROM fixed_answers GROUP BY kind ORDER BY kind").all() as { kind: string; n: number }[]).map((r) => `${r.kind} ${r.n}`);
/** The requests `work` made about commits, tags and jobs, whose answers cannot change. */
async function fixedReads(work: () => Promise<unknown>) {
  const before = h.fake.requests.length;
  await work();
  return h.fake.requests.slice(before).filter((r) => /\/compare\/|\/commits\/[0-9a-f]{40}$|\/git\/(ref|tags)\/|\/jobs$/.test(r)).map((r) => r.replace(/^GET \/repos\/[^/]+\/[^/]+\//, ""));
}
const tagHead = () => h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
const deployed = (workflow: "deploy-staging.yml" | "promote-production.yml", sha: string) =>
  h.fake.addRun({ repository, workflow, event: "workflow_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion: "success", createdAt: h.clock.now() });

/** v1.0.0 with a commit since, on the Releases page, with that commit on staging and production. */
async function listed() {
  h = harness();
  h.fake.setWorkflows(repository, [DEPLOY_STAGING, PROMOTE_PRODUCTION]);
  tagHead();
  h.clock.advance(MINUTE);
  const sha = h.fake.commit(repository, "feat: something new");
  const staging = deployed("deploy-staging.yml", sha);
  deployed("promote-production.yml", sha);
  await list();
  return { sha, staging };
}

test.each(["a commit", "a tag object"])("a release tagged as %s and read again, also after a restart, asks for no comparison, date or finished deployment", async (kind) => {
  const { sha } = await listed();
  if (kind === "a tag object") {
    expect((await h.call("POST", "/api/releases", { repository, tag: "v1.1.0", sha })).status).toBe(201);
    h.fake.commit(repository, "fix: something else");
  }
  const first = await release();
  expect(first).toMatchObject({ unreleased: 1, latest: { releasedAt: expect.any(String) }, deployment: { staging: { deployedSha: sha }, production: { deployedSha: sha } } });
  const again = await fixedReads(async () => expect(await release()).toEqual(first));
  h.app.close();
  h.restart();
  const restarted = await fixedReads(async () => expect(await release()).toEqual(first));
  expect({ again, restarted }).toEqual({ again: [], restarted: [] });
});

test("a tag moved to another commit is compared and dated again", async () => {
  await listed();
  const before = await release();
  expect(before).toMatchObject({ unreleased: 1, suggested: { bump: "minor" } });
  tagHead();
  h.fake.commit(repository, "fix: after the move");
  expect(await release()).toMatchObject({ unreleased: 1, commits: [{ message: "fix: after the move" }], latest: { tag: "v1.0.0", releasedAt: new Date(Date.parse(before.latest.releasedAt) + MINUTE).toISOString() } });
});

test("a tag of a tag is followed to its commit, and one nested without end costs few requests", async () => {
  await listed();
  h.fake.nestTag(repository, "v1.0.0", 3);
  expect(await release()).toMatchObject({ unreleased: 1, commits: [{ message: "feat: something new" }] });
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  h.fake.nestTag(repository, "v1.0.0", 40);
  const reads = await fixedReads(async () => expect((await release()).error).toContain("v1.0.0"));
  expect(reads.filter((r) => r.startsWith("git/tags/")).length).toBeLessThanOrEqual(5);
});

test("a deployment is saved only once its jobs finished, and a re-run is read again", async () => {
  const { sha, staging } = await listed();
  const stagingSha = async () => (await release()).deployment.staging.deployedSha;
  staging.jobsTrail = true;
  expect(await stagingSha()).toBeNull();
  staging.jobsTrail = false;
  expect(await stagingSha()).toBe(sha);
  // Run again without its credentials, it skips the deploying job.
  Object.assign(staging, { attempt: 2, undeployed: true });
  expect(await stagingSha()).toBeNull();
});

test("twenty answers of a kind are kept per repository, and none once it leaves Releases", async () => {
  await listed();
  await h.call("POST", "/api/release-repositories", { repository: REPOS[1] });
  await h.call("GET", `/api/releases?repository=${REPOS[1]}`);
  for (let i = 0; i < 25; i++) {
    h.fake.commit(repository, `fix: number ${i}`);
    await release();
  }
  expect(rows()).toEqual(["comparison 20", "deployment 2", "tag 1"]);
  expect(await fixedReads(release)).toEqual([]);

  // Taken off the page while a read is still out, which must not put anything back.
  h.fake.commit(repository, "fix: one more");
  const hold = h.fake.holdNext(`/repos/${repository}/commits/main`);
  const reading = release();
  await hold.captured;
  await h.call("DELETE", `/api/release-repositories?repository=${repository}`);
  hold.release();
  await reading;
  expect(rows()).toEqual([]);
});

const added = "example-org/added";
const installed = async () => (await h.call("GET", "/api/meta")).body.repositories as string[];

test.each(["installation", "installation_repositories"])("an %s delivery makes a new repository appear on the next read, whatever an older read still brings", async (event) => {
  h = harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const hold = h.fake.holdNext("/installation/repositories");
  const older = installed();
  await hold.captured;
  h.fake.install(added);
  expect((await deliver(h, secret, event, { action: "added" })).status).toBe(204);
  expect(await installed()).toContain(added);
  hold.release();
  expect(await older).not.toContain(added);
  expect(await installed()).toContain(added);
});

test("without a delivery a new repository appears after an hour, or at once when added by name", async () => {
  h = harness();
  await installed();
  h.fake.install(added);
  h.clock.advance(60 * MINUTE - 1);
  expect(await installed()).not.toContain(added);
  h.clock.advance(1);
  expect(await installed()).toContain(added);

  const named = "example-org/named";
  h.fake.install(named);
  expect((await h.call("POST", "/api/release-repositories", { repository: named })).status).toBe(201);
  expect(await installed()).toContain(named);
});
