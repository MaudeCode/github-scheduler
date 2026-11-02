import { afterEach, expect, test } from "bun:test";
import { MINUTE, REPOS, harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

test("installation tokens are scoped to one repository with actions:write and refreshed before expiry", async () => {
  h = harness();
  const s = await h.createSchedule();
  const trigger = () => h.call("POST", `/api/schedules/${s.id}/trigger`);

  await trigger();
  h.clock.advance(30 * MINUTE);
  await trigger();
  expect(h.fake.tokenRequests).toEqual([{ installation: 1000, repositories: ["api"], permissions: { actions: "write" } }]);

  h.clock.advance(26 * MINUTE); // inside the 5-minute refresh margin of the 60-minute token
  await trigger();
  expect(h.fake.tokenRequests).toHaveLength(2);
  expect(h.fake.dispatchRequests).toHaveLength(3);
});

test("a revoked installation token is replaced and the dispatch retried", async () => {
  h = harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  h.fake.revokeTokens();
  h.clock.advance(MINUTE);
  const second = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(second.body.occurrence.latestAttempt.dispatch).toMatchObject({ state: "not_sent", httpStatus: 401 });
  h.clock.advance(MINUTE);
  await h.tick();
  const [o] = await h.history(s.id);
  expect(o.attempts.map((a: any) => a.dispatch.state)).toEqual(["not_sent", "accepted"]);
  expect(h.fake.tokenRequests).toHaveLength(2);
});

test("a revoked token on a status read is replaced on the next check", async () => {
  h = harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  h.fake.revokeTokens();
  h.clock.advance(MINUTE + 1000);
  await h.tick();
  h.fake.completeRun(h.fake.runs[0]!.id);
  h.clock.advance(MINUTE + 1000);
  await h.tick();
  const [o] = await h.history(s.id);
  expect(o.latestAttempt.workflow).toMatchObject({ status: "completed", conclusion: "success" });
});

test("a repository removed from configuration is refused without contacting GitHub", async () => {
  h = harness();
  const s = await h.createSchedule({ repository: REPOS[1] });
  h.app.close();
  h.restart({ GITHUB_REPOSITORIES: REPOS[0] });
  const res = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(res.body.occurrence.latestAttempt.dispatch).toMatchObject({ state: "rejected", error: `Repository ${REPOS[1]} is not in GITHUB_REPOSITORIES` });
  expect(h.fake.tokenRequests).toHaveLength(0);
});
