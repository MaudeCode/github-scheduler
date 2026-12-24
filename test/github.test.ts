import { afterEach, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../src/config";
import { MINUTE, REPOS, deliver, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const dispatchTokens = () => h.fake.tokenRequests.filter((t) => t.permissions?.actions === "write");
const listingTokens = () => h.fake.tokenRequests.filter((t) => t.permissions.metadata === "read");

test("installation tokens are scoped to one repository with actions:write and refreshed before expiry", async () => {
  h = await harness();
  const s = await h.createSchedule();
  const trigger = () => h.call("POST", `/api/schedules/${s.id}/trigger`);

  await trigger();
  h.clock.advance(30 * MINUTE);
  await trigger();
  expect(dispatchTokens()).toEqual([{ installation: 1000, repositories: ["api"], permissions: { actions: "write" } }]);
  expect(listingTokens()).toEqual([{ installation: 1000, permissions: { metadata: "read" } }]);

  h.clock.advance(26 * MINUTE); // inside the 5-minute refresh margin of the 60-minute token
  await trigger();
  expect(dispatchTokens()).toHaveLength(2);
  expect(h.fake.dispatchRequests).toHaveLength(3);
});

test("a revoked installation token is replaced and the dispatch retried", async () => {
  h = await harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  h.fake.revokeTokens({ actions: "write" });
  h.clock.advance(MINUTE);
  const second = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(second.body.occurrence.latestAttempt.dispatch).toMatchObject({ state: "not_sent", httpStatus: 401 });
  h.clock.advance(MINUTE);
  await h.tick();
  const [o] = await h.history(s.id);
  expect(o.attempts.map((a: any) => a.dispatch.state)).toEqual(["not_sent", "accepted"]);
  expect(dispatchTokens()).toHaveLength(2);
});

test("schedulable repositories are the App's installations, across owners and pages", async () => {
  h = await harness({ repositories: [...REPOS, "other-org/tools"] });
  h.fake.pageSize = 1;
  const meta = (await h.call("GET", "/api/meta")).body;
  expect(meta.repositories).toEqual(["example-org/api", "example-org/web", "other-org/tools"]);
  expect(meta.repositoriesError).toBeUndefined();
  expect(new Set(listingTokens().map((t) => t.installation))).toEqual(new Set([1000, 1001]));

  const notInstalled = await h.call("POST", "/api/schedules", { name: "X", repository: "example-org/cli", workflow: "a.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" });
  expect(notInstalled.status).toBe(400);
  expect(Object.keys(notInstalled.body.fields)).toEqual(["repository"]);

  // Installing the App on a repository makes it schedulable at once, without a restart.
  h.fake.install("example-org/cli");
  expect((await h.createSchedule({ repository: "EXAMPLE-ORG/CLI" })).repository).toBe("example-org/cli");
});

test("a suspended installation is skipped without hiding healthy installations", async () => {
  h = await harness({ repositories: [...REPOS, "other-org/tools"] });
  h.fake.suspend("other-org");
  const meta = (await h.call("GET", "/api/meta")).body;
  expect(meta).toMatchObject({ repositories: REPOS });
  expect(meta.repositoriesError).toBeUndefined();
  const s = await h.createSchedule({ repository: REPOS[0] });
  expect((await h.call("POST", `/api/schedules/${s.id}/trigger`)).body.occurrence.latestAttempt.dispatch.state).toBe("accepted");
});

test.each([true, false])("an uninstalled repository's dispatch is rejected and not retried, once Pipeline knows (told by a delivery: %p)", async (told) => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s = await h.createSchedule({ repository: REPOS[1], cron: "*/10 * * * *" });
  // The first look for missed deliveries has the list of installed repositories read again; Pipeline knows the one from before.
  await h.tick();
  await h.app.drain();
  await h.call("GET", "/api/meta");
  h.fake.uninstall(REPOS[1]);
  if (told) await deliver(h, secret, "installation_repositories", { action: "removed" });
  h.clock.advance(10 * MINUTE + 5000);
  await h.tick();
  h.clock.advance(2 * MINUTE);
  await h.tick();
  const [o] = await h.history(s.id);
  // Without a delivery, GitHub's refusal of a token for it is what tells.
  expect(o.attempts.map((a: any) => a.dispatch)).toEqual([
    ...(told ? [] : [expect.objectContaining({ state: "not_sent", httpStatus: 422 })]),
    expect.objectContaining({ state: "rejected", error: `GitHub App is not installed on ${REPOS[1]}` }),
  ]);
  expect(dispatchTokens()).toHaveLength(told ? 0 : 1);
  expect(h.fake.dispatchRequests).toHaveLength(0);
});

test("an unreachable GitHub keeps the last repository list, and with none, refuses new schedules", async () => {
  h = await harness();
  await h.createSchedule();
  h.fake.stop();
  h.clock.advance(61 * MINUTE); // past the cache lifetime: the refresh fails
  expect((await h.call("GET", "/api/meta")).body.repositories).toEqual(REPOS);
  expect((await h.call("POST", "/api/schedules", { name: "B", repository: REPOS[1], workflow: "b.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" })).status).toBe(201);

  await h.restart(); // a fresh process has never listed repositories
  const meta = (await h.call("GET", "/api/meta")).body;
  expect(meta).toMatchObject({ repositories: [], repositoriesError: "Could not load repositories from GitHub" });
  const res = await h.call("POST", "/api/schedules", { name: "C", repository: REPOS[0], workflow: "c.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" });
  expect(res).toMatchObject({ status: 503, body: { error: "Could not load repositories from GitHub" } });
});

test("a leftover GITHUB_REPOSITORIES setting stops startup instead of silently widening access", () => {
  expect(() => loadConfig({ OPERATOR_TOKEN: "op-token-0123456789abcdef", FAKE_GITHUB: "1", GITHUB_REPOSITORIES: "example-org/api" })).toThrow(ConfigError);
  expect(() => loadConfig({ OPERATOR_TOKEN: "op-token-0123456789abcdef", FAKE_GITHUB: "1", GITHUB_REPOSITORIES: "example-org/api" })).toThrow(
    /GITHUB_REPOSITORIES is no longer supported/,
  );
});

test("a rate limit hit while refreshing the repository list holds back dispatches", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  h.clock.advance(MINUTE);
  await deliver(h, secret, "installation_repositories", { action: "added" }); // ends the cached list; the dispatch token is still valid
  h.fake.faults.repositories.push({ kind: "status", status: 429, headers: { "retry-after": "120" }, body: { message: "API rate limit exceeded" } });
  const res = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(res.body.occurrence.latestAttempt.dispatch.state).toBe("rate_limited");
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("a rate limit holds after a restart, for its own installation alone", async () => {
  const other = "other-org/tools";
  h = await harness({ repositories: [REPOS[0], other] });
  const s = await h.createSchedule();
  h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "120" }, body: { message: "API rate limit exceeded" } });
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  await h.restart(); // which knows of no repository yet, and can't ask about this installation's
  const status = async (repository: string) => (await h.call("GET", `/api/refs?repository=${repository}`)).status;
  expect([await status(REPOS[0]), await status(other)]).toEqual([503, 200]);
  h.clock.advance(1_000); // two at one instant are one
  const { latestAttempt } = (await h.call("POST", `/api/schedules/${s.id}/trigger`)).body.occurrence;
  expect(latestAttempt.dispatch.state).toBe("rate_limited"); // not "rejected", as for a repository the App is not on
  h.clock.advance(2 * MINUTE);
  expect(await status(REPOS[0])).toBe(200);
});

test("an unreadable Retry-After waits the default minute, and the rate-limit block still holds", async () => {
  h = await harness();
  const list = () => h.call("GET", `/api/workflows?repository=${REPOS[0]}`);
  expect((await list()).status).toBe(200);
  h.clock.advance(61 * MINUTE); // past every cache and token
  h.fake.faults.token.push({ kind: "status", status: 429, headers: { "retry-after": "soon" }, body: { message: "API rate limit exceeded" } });
  expect((await list()).status).not.toBe(200);
  const asked = h.fake.requests.length;
  expect((await list()).status).not.toBe(200);
  expect(h.fake.requests).toHaveLength(asked); // refused here, without asking GitHub again
  h.clock.advance(MINUTE);
  expect((await list()).status).toBe(200);
});
