import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Config = {
  /** Release version baked into the image; 0.0.0-dev outside a release build. */
  version: string;
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  operatorToken: string;
  cookieSecure: boolean;
  tickSeconds: number;
  dispatchTimeoutMs: number;
  fakeGitHub: boolean;
  github: {
    apiUrl: string;
    appId: string;
    privateKey: string;
    repositories: string[];
  };
};

export const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

type Env = Record<string, string | undefined>;

/** `NAME` or the contents of the file named by `NAME_FILE`. */
function secret(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim();
  return env[name]?.trim() || undefined;
}

function positive(env: Env, name: string, fallback: number, errors: string[]): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) errors.push(`${name} must be a positive number`);
  return n;
}

export class ConfigError extends Error {}

export function loadConfig(env: Env = process.env): Config {
  const errors: string[] = [];
  const fakeGitHub = env.FAKE_GITHUB === "1";
  const operatorToken = secret(env, "OPERATOR_TOKEN") ?? "";
  if (operatorToken.length < 16) errors.push("OPERATOR_TOKEN (or OPERATOR_TOKEN_FILE) must be at least 16 characters");

  const repositories = (env.GITHUB_REPOSITORIES ?? (fakeGitHub ? "example-org/api,example-org/web" : ""))
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (repositories.length === 0) errors.push("GITHUB_REPOSITORIES must list at least one owner/repo");
  for (const r of repositories) if (!REPOSITORY.test(r)) errors.push(`GITHUB_REPOSITORIES entry "${r}" is not owner/repo`);

  const appId = env.GITHUB_APP_ID?.trim() ?? "";
  const privateKey = secret(env, "GITHUB_APP_PRIVATE_KEY") ?? "";
  if (!fakeGitHub) {
    if (!/^\d+$/.test(appId)) errors.push("GITHUB_APP_ID must be the numeric GitHub App ID");
    if (!privateKey.includes("PRIVATE KEY")) errors.push("GITHUB_APP_PRIVATE_KEY (or GITHUB_APP_PRIVATE_KEY_FILE) must be a PEM private key");
  }

  const dataDir = env.DATA_DIR ?? "./data";
  const config: Config = {
    version: env.GITHUB_SCHEDULER_VERSION || "0.0.0-dev",
    host: env.HOST ?? "0.0.0.0",
    port: env.PORT === "0" ? 0 : positive(env, "PORT", 8080, errors),
    dataDir,
    dbPath: join(dataDir, "scheduler.sqlite"),
    operatorToken,
    cookieSecure: env.COOKIE_SECURE !== "false",
    tickSeconds: positive(env, "TICK_SECONDS", 15, errors),
    dispatchTimeoutMs: positive(env, "DISPATCH_TIMEOUT_SECONDS", 15, errors) * 1000,
    fakeGitHub,
    github: {
      apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, ""),
      appId,
      privateKey,
      repositories,
    },
  };
  if (errors.length) throw new ConfigError(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  return config;
}
