import { createApp } from "./app";
import { ConfigError, loadConfig } from "./config";
import { DEMO_RELEASE_REPOSITORIES, FakeGitHub } from "./fake-github";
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

const app = createApp({ config, log });
// A new demo database opens with something on the Releases page.
if (fake && !app.store.listReleaseRepositories().length) for (const r of DEMO_RELEASE_REPOSITORIES) app.store.addReleaseRepository(r, Date.now());
const server = Bun.serve({ hostname: config.host, port: config.port, fetch: app.fetch, maxRequestBodySize: 1 << 20 });
log.info("Listening", { version: config.version, url: `http://${config.host}:${server.port}`, database: config.dbPath });

void app.tick();
const timer = setInterval(() => void app.tick(), config.tickSeconds * 1000);

async function shutdown(signal: string) {
  log.info("Shutting down", { signal });
  clearInterval(timer);
  app.endStreams();
  await server.stop();
  app.close();
  fake?.stop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
