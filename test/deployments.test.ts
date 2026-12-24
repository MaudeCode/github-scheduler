import { afterEach, expect, test } from "bun:test";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, type FakeWorkflow } from "../src/fake-github";
import { MINUTE, OPERATOR_TOKEN, REPOS, deliver, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const repository = REPOS[0];
const view = async (progress = "") => (await h.call("GET", `/api/releases?repository=${repository}${progress && `&progress=${progress}`}`)).body.deployment;
const stage = (sha?: string, headers?: Record<string, string>) => h.call("POST", "/api/releases/staging", { repository, sha }, headers);
const promote = (sha?: string, headers?: Record<string, string>) => h.call("POST", "/api/releases/promote", { repository, sha }, headers);
const refusal = async (response: ReturnType<typeof stage>) => {
  const { status, body } = await response;
  return [status, body.fields?.sha ?? body.error];
};

/** A repository with both workflows and two commits; returns them, oldest first. */
function hosted(options: Parameters<typeof harness>[0] = {}, workflows: FakeWorkflow[] = [DEPLOY_STAGING, PROMOTE_PRODUCTION]) {
  h = harness(options);
  h.fake.setWorkflows(repository, workflows);
  return [h.fake.commit(repository, "Add a feature"), h.fake.commit(repository, "Fix a bug")] as const;
}

/** A finished run of a deployment workflow. Staging's start by themselves when CI passes. */
function ran(environment: "staging" | "production", sha: string, options: { conclusion?: string; undeployed?: boolean; ref?: string; event?: string } = {}) {
  h.clock.advance(5 * MINUTE);
  const staging = environment === "staging";
  return h.fake.addRun({ repository, workflow: staging ? "deploy-staging.yml" : "promote-production.yml", event: staging ? "workflow_run" : "workflow_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion: "success", createdAt: h.clock.t, ...options });
}

test("a repository has a deployment only with a workflow named for it that takes a sha", async () => {
  hosted({}, []);
  expect(await view()).toBeNull();
  const untaking = (w: FakeWorkflow) => ({ ...w, content: `name: ${w.name}\non: workflow_dispatch\n` });
  h.fake.setWorkflows(repository, [untaking(DEPLOY_STAGING), untaking(PROMOTE_PRODUCTION)]);
  h.clock.advance(61_000); // past the cached listing
  expect(await view()).toBeNull();
  h.fake.setWorkflows(repository, [DEPLOY_STAGING, untaking(PROMOTE_PRODUCTION)]);
  h.clock.advance(61_000);
  const none = { deployedSha: null, latestRun: null, badge: { label: "No deployment yet", tone: "neutral" } };
  expect(await view()).toEqual({ staging: { workflow: "deploy-staging.yml", ...none }, production: { workflow: null, ...none }, aheadOfProduction: false, canPromote: false });
  expect(await refusal(promote())).toEqual([422, expect.stringContaining("has no Promote Production workflow")]);
});

test("a run deploys a commit only when its title names it in full, and nothing else", async () => {
  const [, sha] = hosted();
  // The fake titles a run `Deploy Staging <its sha input>`, as the workflow's run-name does.
  for (const named of [sha.slice(0, 7), sha.toUpperCase(), `${sha} again`, "main"]) ran("staging", named);
  expect((await view()).staging).toMatchObject({ deployedSha: null, latestRun: null });
  const run = ran("staging", sha);
  expect((await view()).staging).toMatchObject({ deployedSha: sha, latestRun: { id: run.id, title: `Deploy Staging ${sha}` } });
});

test("each environment shows the commit its last successful run deployed, and whether staging is ahead", async () => {
  const [older, newer] = hosted();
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
  const [older, newer] = hosted();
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
  const [older, newer] = hosted();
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
  const [older, newer] = hosted();
  ran("staging", older);
  ran("staging", newer);
  // GitHub's list can trail a dispatch: the second request, for another commit, is refused before the first one's run shows.
  h.fake.runListLagMs = 3000;
  const [first, second] = await Promise.all([promote(), promote(older)]);
  expect([first.status, first.body.deployment.sha]).toEqual([202, newer]);
  expect([second.status, second.body]).toEqual([409, { error: `A promotion of ${repository} is already queued or running`, run: first.body.deployment.run }]);
  h.clock.advance(5000);
  expect(await view()).toMatchObject({ production: { deployedSha: null, latestRun: { active: true } }, aheadOfProduction: true, canPromote: false });
  expect((await promote()).status).toBe(409);
  expect(h.fake.dispatchRequests).toEqual([{ repository, workflow: "promote-production.yml", ref: "main", inputs: { sha: newer } }]);
  h.fake.completeRun(first.body.deployment.run.id);
  expect(await view()).toMatchObject({ production: { deployedSha: newer }, canPromote: false });
  expect((await promote(older)).body.deployment.sha).toBe(older);
});

test("a deployment needs the release permission in the token's repositories, and puts its repository on the Releases page", async () => {
  hosted();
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

test("a delivery about a followed deployment asks for the deployment runs alone, until it finishes", async () => {
  hosted();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const { id } = (await stage()).body.deployment.run;
  const cold = await view();
  const stream = await h.app.fetch(new Request("http://scheduler.test/api/events?scoped=1", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  const reader = stream.body!.getReader();
  try {
    await reader.read();
    const progress = async (status: string) => {
      await deliver(h, secret, "workflow_run", { repository: { full_name: repository }, workflow_run: { id, status, event: "workflow_dispatch" } });
      const frame = new TextDecoder().decode((await reader.read()).value);
      return JSON.parse(frame.split("data: ")[1]!).changes.find((c: { resource: string }) => c.resource === "runs").progress;
    };
    expect(await progress("in_progress")).toBe("deployment");
    const before = h.fake.requests.length;
    expect(await view("deployment")).toEqual(cold);
    // Beside the run itself, which a delivery about a followed deployment has read to see how it went.
    const asked = h.fake.requests.slice(before).filter((r) => !r.endsWith(`/actions/runs/${id}`));
    expect(asked.sort()).toEqual(["deploy-staging.yml", "promote-production.yml"].map((w) => `GET /repos/${repository}/actions/workflows/${w}/runs`));
    h.fake.completeRun(id);
    expect(await progress("completed")).toBeUndefined();
  } finally {
    await reader.cancel();
  }
});
