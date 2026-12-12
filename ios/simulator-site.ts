// Serve Scheduler and the test Pocket ID provider on loopback for the native sign-in test.
import { FakeOidc } from "../test/fake-oidc";
import { harness } from "../test/harness";

const idp = await FakeOidc.start();
idp.autoApproveAs = { sub: "simulator", name: "Duo operator", groups: ["operators"] };
let unavailable = Bun.argv.includes("--test");
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT ?? 0), fetch(req) {
  if (unavailable && new URL(req.url).pathname === "/") {
    unavailable = false;
    return new Response("Unavailable", { status: 503 });
  }
  // The first schedules document embeds its rows. Simulate a missed change on the next read, without a push.
  if (Bun.argv.includes("--test") && req.method === "GET" && new URL(req.url).pathname === "/api/schedules") {
    const store = site.app.store;
    const row = store.listSchedules().find(s => s.name === "Site link check");
    if (row) store.updateSchedule(row.id, { ...row, name: "Updated link check" }, row.cursorAt, row.nextRunAt, Date.now());
  }
  return site.app.fetch(req);
} });
const origin = `http://localhost:${server.port}`;
const site = harness({ demo: true, realTime: true, env: {
  OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret,
  PUBLIC_URL: origin, OIDC_ALLOWED_GROUPS: "operators",
} });
site.fake.latencyMs = 250;
console.log(origin);
function close() { server.stop(true); site.cleanup(); idp.stop(); }
process.on("SIGINT", () => { close(); process.exit(); });
if (Bun.argv.includes("--test")) {
  const device = process.env.SCHEDULER_TEST_DEVICE;
  if (!device) throw new Error("Set SCHEDULER_TEST_DEVICE to a fresh Duo simulator ID");
  try {
    const result = Bun.spawn(["xcodebuild", "-quiet", "test", "-project", "ios/Scheduler.xcodeproj", "-scheme", "Scheduler",
      "-destination", `id=${device}`, "-parallel-testing-enabled", "NO", "CODE_SIGNING_ALLOWED=NO",
      `SCHEDULER_HOST=localhost:${server.port}`], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await result.exited;
  } finally { close(); }
}
