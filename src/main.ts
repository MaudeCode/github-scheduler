import { createApp, type App } from "./app";
import { ConfigError, loadConfig } from "./config";
import { DatabaseUnavailable } from "./database";
import { seedDemo } from "./demo";
import { FakeGitHub } from "./fake-github";
import { Logger } from "./log";

const log = new Logger();
let config;
try {
  config = loadConfig();
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}

let fake: FakeGitHub | undefined;
if (config.fakeGitHub) {
  fake = FakeGitHub.demo();
  fake.latencyMs = config.fakeGitHubLatencyMs;
  config.github = { ...config.github, apiUrl: fake.url, appId: fake.appId, privateKey: fake.privateKeyPem };
  log.warn("FAKE_GITHUB=1: dispatching to an in-process fake GitHub API", { apiUrl: fake.url });
}

let app: App;
try {
  app = await createApp({ config, log });
} catch (err) {
  if (!config.databaseUrl) throw err;
  // Never the URL, which holds the password.
  const { message } = err as Error;
  console.error(log.redact(`Could not open the Postgres database that DATABASE_URL names: ${err instanceof DatabaseUnavailable ? err.reason : message}`));
  process.exit(1);
}
if (fake) await seedDemo(app, fake, Date.now());
// Bun drops a connection that hears nothing for 10 seconds, which is sooner than a database that went away is given up
// on, or than a release start that waits its turn and then asks GitHub is answered.
const server = Bun.serve({ hostname: config.host, port: config.port, fetch: app.fetch, maxRequestBodySize: 1 << 20, idleTimeout: 120 });
log.info("Listening", { version: config.version, url: `http://${config.host}:${server.port}`, database: config.databaseUrl ? "Postgres" : config.dbPath });

void app.tick();
const timer = setInterval(() => void app.tick(), config.tickSeconds * 1000);

let stopping = false;
const hurry = Promise.withResolvers<void>();

/** Serve on until a load balancer has seen that this copy is leaving, then stop. Ctrl-C, or a second signal, does not wait. */
async function shutdown(signal: "SIGTERM" | "SIGINT") {
  if (stopping || signal === "SIGINT") hurry.resolve();
  if (stopping) return;
  stopping = true;
  log.info("Shutting down", { signal });
  app.leave();
  await Promise.race([hurry.promise, Bun.sleep(config!.stopDelayMs)]);
  clearInterval(timer);
  app.endStreams(true);
  await server.stop();
  await app.drain();
  await app.close();
  fake?.stop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
