import { afterEach, expect, test } from "bun:test";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, RECORD_STAGING, type FakeWorkflow } from "../src/fake-github";
import { MINUTE, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const repository = REPOS[0];
/** What runs where, as GitHub has it now. */
const view = async () => (await h.call("GET", `/api/releases?repository=${repository}&fresh=1`)).body.deployment;
const stage = (sha?: string, headers?: Record<string, string>) => h.call("POST", "/api/releases/staging", { repository, sha }, headers);
const promote = (sha?: string, headers?: Record<string, string>) => h.call("POST", "/api/releases/promote", { repository, sha }, headers);
const refusal = async (response: ReturnType<typeof stage>) => {
  const { status, body } = await response;
  return [status, body.fields?.sha ?? body.error];
};

/** A repository with both workflows and two commits that passed CI; returns them, oldest first. */
async function hosted(options: Parameters<typeof harness>[0] = {}, workflows: FakeWorkflow[] = [DEPLOY_STAGING, PROMOTE_PRODUCTION]) {
  h = await harness(options);
  h.fake.setWorkflows(repository, workflows);
  const commits = [h.fake.commit(repository, "Add a feature"), h.fake.commit(repository, "Fix a bug")] as const;
  for (const sha of commits) h.fake.ranCi(repository, sha);
  return commits;
}

/** A finished run of a deployment workflow. Staging's start by themselves when CI passes. */
function ran(environment: "staging" | "production", sha: string, options: { conclusion?: string; undeployed?: boolean; ref?: string; event?: string } = {}) {
  h.clock.advance(5 * MINUTE);
  const staging = environment === "staging";
  return h.fake.addRun({ repository, workflow: staging ? "deploy-staging.yml" : "promote-production.yml", event: staging ? "workflow_run" : "workflow_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion: "success", createdAt: h.clock.t, ...options });
}

test("a repository has a deployment only with a workflow named for it that takes a sha", async () => {
  await hosted({}, []);
  expect(await view()).toBeNull();
  const untaking = (w: FakeWorkflow) => ({ ...w, content: `name: ${w.name}\non: workflow_dispatch\n` });
  h.fake.setWorkflows(repository, [untaking(DEPLOY_STAGING), untaking(PROMOTE_PRODUCTION)]);
  h.clock.advance(61_000); // past the cached listing
  expect(await view()).toBeNull();
  h.fake.setWorkflows(repository, [DEPLOY_STAGING, untaking(PROMOTE_PRODUCTION)]);
  h.clock.advance(61_000);
  const none = { deployedSha: null, latestRun: null, badge: { label: "No deployment yet", tone: "neutral" } };
  expect(await view()).toEqual({ staging: { workflow: "deploy-staging.yml", ...none }, production: { workflow: null, ...none }, aheadOfProduction: false, canPromote: false, promoteBlocked: null });
  expect(await refusal(promote())).toEqual([422, expect.stringContaining("has no Promote Production workflow")]);
});

test("a run deploys a commit only when its title names it in full, and nothing else", async () => {
  const [, sha] = await hosted();
  // The fake titles a run `Deploy Staging <its sha input>`, as the workflow's run-name does.
  for (const named of [sha.slice(0, 7), sha.toUpperCase(), `${sha} again`, "main"]) ran("staging", named);
  expect((await view()).staging).toMatchObject({ deployedSha: null, latestRun: null });
  const run = ran("staging", sha);
  expect((await view()).staging).toMatchObject({ deployedSha: sha, latestRun: { id: run.id, title: `Deploy Staging ${sha}` } });
});

test("each environment shows the commit its last successful run deployed, and whether staging is ahead", async () => {
  const [older, newer] = await hosted();
  ran("staging", older);
  ran("production", older);
  expect(await view()).toMatchObject({ staging: { deployedSha: older }, production: { deployedSha: older }, aheadOfProduction: false, canPromote: false });
  const failed = ran("staging", newer, { conclusion: "failure" });
  expect(await view()).toMatchObject({ staging: { deployedSha: older, latestRun: { id: failed.id }, badge: { label: `${newer.slice(0, 7)} failure`, tone: "error" } }, aheadOfProduction: false });
  ran("staging", newer);
  expect(await view()).toMatchObject({ staging: { deployedSha: newer, badge: { label: "Success", tone: "ok" } }, aheadOfProduction: true, canPromote: true });
  // A commit whose CI failed ends its staging run as skipped, and one on another branch is no deployment of this one's.
  ran("staging", older, { conclusion: "skipped" });
  ran("staging", older, { ref: "develop" });
  expect(await view()).toMatchObject({ staging: { deployedSha: newer, latestRun: { conclusion: "success" } } });
});

test("a run that skipped its deploying job, or came from a pull request, deployed nothing and cannot be promoted", async () => {
  const [older, newer] = await hosted();
  ran("staging", newer, { undeployed: true });
  expect(await view()).toMatchObject({ staging: { deployedSha: null, badge: { label: "Nothing deployed", tone: "neutral" } }, canPromote: false });
  expect(await refusal(promote())).toEqual([409, `Staging has not deployed any commit of ${repository}`]);
  // A fork's pull request from its own "main" can title a run and name its job as it likes.
  ran("staging", newer, { event: "pull_request" });
  ran("staging", older);
  expect(await refusal(promote(newer))).toEqual([409, expect.stringContaining(`Staging has not deployed ${newer.slice(0, 7)}`)]);
  expect(h.fake.dispatchRequests).toEqual([]);
});

test("staging deploys the head or a named commit of the default branch, once while that commit's run is going", async () => {
  const [older, newer] = await hosted();
  const started = await stage();
  expect([started.status, started.body.deployment]).toEqual([202, { repository, environment: "staging", sha: newer, run: expect.objectContaining({ id: expect.any(Number) }) }]);
  expect(h.fake.dispatchRequests).toEqual([{ repository, workflow: "deploy-staging.yml", ref: "main", inputs: { sha: newer } }]);
  const again = await stage(newer.toUpperCase());
  expect([again.status, again.body.deployment.run.id]).toEqual([200, started.body.deployment.run.id]);
  expect((await stage(older)).status).toBe(202);
  // A run CI started for the commit stands as well.
  const automatic = h.fake.addRun({ repository, workflow: "deploy-staging.yml", event: "workflow_run", ref: "main", inputs: { sha: h.fake.commit(repository, "Land more") }, status: "queued", conclusion: null, createdAt: h.clock.t });
  expect((await stage()).body.deployment.run.id).toBe(automatic.id);
  expect(h.fake.dispatchRequests).toHaveLength(2);
  expect(await refusal(stage("f".repeat(40)))).toEqual([422, "fffffff is not a commit on main"]);
  for (const sha of ["main", newer.slice(0, 7), ""]) expect(await refusal(stage(sha))).toEqual([400, expect.stringContaining("full 40-character commit SHA")]);
});

test("production takes what staging runs or an earlier commit staging deployed, one promotion at a time", async () => {
  const [older, newer] = await hosted();
  ran("staging", older);
  ran("staging", newer);
  // GitHub's list can trail a dispatch: the second request, for another commit, is refused before the first one's run shows.
  h.fake.runListLagMs = 3000;
  const hold = h.fake.holdNext(`/repos/${repository}/actions/workflows/promote-production.yml/dispatches`);
  const promoting = promote(newer);
  await hold.captured;
  const refused = promote(older);
  hold.release();
  const [first, second] = await Promise.all([promoting, refused]);
  expect([first.status, first.body.deployment.sha]).toEqual([202, newer]);
  expect([second.status, second.body]).toEqual([409, { error: `A promotion of ${repository} is already queued or running`, run: first.body.deployment.run }]);
  h.clock.advance(5000);
  expect(await view()).toMatchObject({ production: { deployedSha: null, latestRun: { active: true } }, aheadOfProduction: true, canPromote: false });
  expect((await promote()).status).toBe(409);
  expect(h.fake.dispatchRequests).toEqual([{ repository, workflow: "promote-production.yml", ref: "main", inputs: { sha: newer } }]);
  h.fake.completeRun(first.body.deployment.run.id);
  expect(await view()).toMatchObject({ production: { deployedSha: newer }, canPromote: false });
  const back = await promote(older);
  expect(back.body.deployment.sha).toBe(older);
  h.clock.advance(5000);
  h.fake.completeRun(back.body.deployment.run.id);
  expect((await promote()).body.deployment.sha).toBe(newer);
});

test("a staging deployment Vercel announced can be promoted, and its announcement of any other deployment is not staging's", async () => {
  const [older, newer] = await hosted({}, [RECORD_STAGING, PROMOTE_PRODUCTION]);
  const announced = { event: "repository_dispatch" };
  const recorded = ran("staging", older, announced);
  expect(await view()).toMatchObject({ staging: { deployedSha: older, latestRun: { id: recorded.id }, badge: { label: "Success" } }, canPromote: true });
  // Until its jobs are skipped, a run for another project or for production looks the same as one of staging's.
  const other = h.fake.addRun({ repository, workflow: "deploy-staging.yml", ...announced, ref: "main", inputs: { sha: newer }, status: "queued", conclusion: null, createdAt: h.clock.t });
  const unchanged = { staging: { deployedSha: older, latestRun: { id: recorded.id }, badge: { label: "Success" } } };
  expect(await view()).toMatchObject(unchanged);
  h.fake.completeRun(other.id, "skipped");
  expect(await view()).toMatchObject(unchanged);
  ran("staging", newer, { ...announced, undeployed: true });
  expect(await view()).toMatchObject(unchanged);
  // Only staging is announced this way, so a promotion run started by such an event promoted nothing.
  ran("production", older, announced);
  expect(await view()).toMatchObject({ production: { deployedSha: null, latestRun: null } });
  expect((await promote()).body.deployment.sha).toBe(older);
});

test("a commit Vercel is announcing can still be deployed to staging by hand", async () => {
  const [, newer] = await hosted({}, [RECORD_STAGING, PROMOTE_PRODUCTION]);
  const announcement = h.fake.addRun({ repository, workflow: "deploy-staging.yml", event: "repository_dispatch", ref: "main", inputs: { sha: newer }, status: "queued", conclusion: null, createdAt: h.clock.t });
  const started = await stage(newer);
  expect(started.status).toBe(202);
  expect(started.body.deployment.run.id).not.toBe(announcement.id);
});

test("only a commit CI passed on the default branch can be promoted, and the refusal says what CI did", async () => {
  const [passed] = await hosted({}, [RECORD_STAGING, PROMOTE_PRODUCTION]);
  ran("production", passed);
  const sha = h.fake.commit(repository, "Break the build");
  ran("staging", sha, { event: "repository_dispatch" });
  const blocked = async (ci: string, why: string) => {
    const reason = `${sha.slice(0, 7)} can't be promoted: ${why}`;
    expect(await view()).toMatchObject({ aheadOfProduction: true, canPromote: false, promoteBlocked: { ci, reason } });
    expect(await refusal(promote())).toEqual([409, reason]);
  };
  await blocked("missing", "CI has not run on it");
  // A fork's pull request from its own "main" passes with a workflow of its making.
  Object.assign(h.fake.ranCi(repository, sha), { event: "pull_request" });
  await blocked("missing", "CI has not run on it");
  const failed = h.fake.ranCi(repository, sha, "failure");
  await blocked("failed", "its CI did not pass");
  Object.assign(failed, { status: "in_progress", conclusion: null });
  await blocked("running", "its CI is still running");
  expect(h.fake.dispatchRequests).toEqual([]);
  h.fake.completeRun(failed.id);
  expect(await view()).toMatchObject({ canPromote: true, promoteBlocked: null });
  expect((await promote()).body.deployment.sha).toBe(sha);
});

test("a deployment needs the release permission in the token's repositories, and puts its repository on the Releases page", async () => {
  await hosted();
  const token = async (name: string, permissions: object, repositories: string[] | null = null) => ({ authorization: `Bearer ${(await h.call("POST", "/api/tokens", { name, permissions, repositories })).body.secret}` });
  const [reader, elsewhere, releaser] = [await token("reader", { runs: true }), await token("elsewhere", { release: true }, [REPOS[1]]), await token("releaser", { release: true })];
  for (const start of [stage, promote]) {
    expect(await refusal(start(undefined, reader))).toEqual([403, "This token needs the release permission"]);
    expect((await start(undefined, elsewhere)).status).toBe(400);
  }
  expect((await h.call("GET", "/api/release-repositories")).body.repositories).toEqual([]);
  expect((await stage(undefined, releaser)).status).toBe(202);
  expect((await h.call("GET", "/api/release-repositories")).body.repositories).toEqual([repository]);
});
