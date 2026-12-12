// Serve Scheduler and the test Pocket ID provider on loopback for the native sign-in test.
import { FakeOidc } from "../test/fake-oidc";
import { harness } from "../test/harness";

const idp = await FakeOidc.start();
idp.autoApproveAs = { sub: "simulator", name: "Duo operator", groups: ["operators"] };
const testing = Bun.argv.includes("--test");
let unavailable = false;
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT ?? 0), fetch(req) {
  const path = new URL(req.url).pathname;
  if (testing && req.method === "POST" && path.startsWith("/fixture/")) {
    // Each XCTest starts with its own schedules and sign-in session, regardless of execution order.
    if (path === "/fixture/retry" || path === "/fixture/background") {
      site.cleanup();
      site = makeSite();
      unavailable = path === "/fixture/retry";
    } else {
      // Change the stored row without publishing an event. Only a fresh read can see the new name.
      const change = path === "/fixture/pull" ? ["Site link check", "Updated link check"]
        : path === "/fixture/resume" ? ["API nightly", "Resumed nightly"] : null;
      const store = site.app.store;
      const row = change && store.listSchedules().find(s => s.name === change[0]);
      if (!change || !row) return new Response("Missing fixture", { status: 404 });
      store.updateSchedule(row.id, { ...row, name: change[1]! }, row.cursorAt, row.nextRunAt, Date.now());
    }
    return new Response(null, { status: 204 });
  }
  if (unavailable && path === "/") {
    unavailable = false;
    return new Response("Unavailable", { status: 503 });
  }
  return site.app.fetch(req);
} });
const origin = `http://localhost:${server.port}`;
function makeSite() {
  const world = harness({ demo: true, realTime: true, env: {
    OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret,
    PUBLIC_URL: origin, OIDC_ALLOWED_GROUPS: "operators",
  } });
  world.fake.latencyMs = 250;
  return world;
}
let site = makeSite();
console.log(origin);
function close() { server.stop(true); site.cleanup(); idp.stop(); }
process.on("SIGINT", () => { close(); process.exit(); });
if (testing) {
  const device = process.env.SCHEDULER_TEST_DEVICE;
  if (!device) throw new Error("Set SCHEDULER_TEST_DEVICE to a fresh Duo simulator ID");
  try {
    const result = Bun.spawn(["xcodebuild", "-quiet", "test", "-project", "ios/Scheduler.xcodeproj", "-scheme", "Scheduler",
      "-destination", `id=${device}`, "-parallel-testing-enabled", "NO", "CODE_SIGNING_ALLOWED=NO",
      `SCHEDULER_HOST=localhost:${server.port}`], {
      env: { ...process.env, TEST_RUNNER_SCHEDULER_FIXTURE: origin },
      stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await result.exited;
  } finally { close(); }
}
