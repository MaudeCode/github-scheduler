import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSshKey, type TagSigner } from "./signing";

export type Config = {
  /** Release version baked into the image; 0.0.0-dev outside a release build. */
  version: string;
  host: string;
  port: number;
  dataDir: string;
  /** The SQLite database, used when `databaseUrl` is null. */
  dbPath: string;
  /** The Postgres database. Its password is in it, so it goes in no log or error. */
  databaseUrl: string | null;
  operatorToken: string;
  cookieSecure: boolean;
  tickSeconds: number;
  /** How long a copy told to stop goes on serving while `/readyz` says it is leaving, so a load balancer sends it nothing more. */
  stopDelayMs: number;
  /** How long a UI session lasts without a visit. Each visit starts the count again. */
  sessionMs: number;
  dispatchTimeoutMs: number;
  fakeGitHub: boolean;
  /** How long the fake GitHub takes to answer, so loading states show as they do against the real one. */
  fakeGitHubLatencyMs: number;
  /** Where failed, missed and unclear runs are reported; null when Cowtail is not set up. */
  cowtail: CowtailConfig | null;
  /** Pocket ID (or any OIDC provider) sign-in; null when OIDC_ISSUER_URL is unset. */
  oidc: OidcConfig | null;
  github: {
    apiUrl: string;
    appId: string;
    privateKey: string;
    /** Signs the release tags it cuts; null when TAG_SIGNING_KEY is unset. */
    tagSigner: TagSigner | null;
  };
};

export type OidcConfig = {
  issuer: URL;
  clientId: string;
  clientSecret: string;
  /** External base URL; the redirect URI is PUBLIC_URL + /auth/oidc/callback. */
  publicUrl: string;
  allowedGroups: string[];
};

export type CowtailConfig = {
  /** Cowtail's base URL, without a trailing slash. */
  url: string;
  /** The Pipeline source's token. */
  token: string;
  /** PUBLIC_URL, for links back to the schedule; null when unset. */
  publicUrl: string | null;
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** HTTPS, or plain HTTP to a loopback host (local runs and tests). */
export function isSecureOrLoopback(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

function parseUrl(value: string | undefined): URL | null {
  try {
    return value ? new URL(value) : null;
  } catch {
    return null;
  }
}

function loadOidc(env: Env, errors: string[]): OidcConfig | null {
  const names = ["OIDC_ISSUER_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "PUBLIC_URL", "OIDC_ALLOWED_GROUPS"];
  const clientSecret = secret(env, "OIDC_CLIENT_SECRET");
  const values: Record<string, string | undefined> = {
    OIDC_ISSUER_URL: env.OIDC_ISSUER_URL?.trim() || undefined,
    OIDC_CLIENT_ID: env.OIDC_CLIENT_ID?.trim() || undefined,
    OIDC_CLIENT_SECRET: clientSecret,
    PUBLIC_URL: env.PUBLIC_URL?.trim() || undefined,
    OIDC_ALLOWED_GROUPS: env.OIDC_ALLOWED_GROUPS?.trim() || undefined,
  };
  const oidcSet = names.filter((n) => n !== "PUBLIC_URL" && values[n] !== undefined);
  if (oidcSet.length === 0) return null;
  const missing = names.filter((n) => values[n] === undefined);
  if (missing.length) {
    errors.push(`OIDC sign-in is partially configured; also set ${missing.map((n) => (n === "OIDC_CLIENT_SECRET" ? "OIDC_CLIENT_SECRET (or OIDC_CLIENT_SECRET_FILE)" : n)).join(", ")}`);
    return null;
  }
  const issuer = parseUrl(values.OIDC_ISSUER_URL);
  if (!issuer || !isSecureOrLoopback(issuer)) errors.push("OIDC_ISSUER_URL must be an https URL");
  const publicUrl = parseUrl(values.PUBLIC_URL);
  if (!publicUrl || !isSecureOrLoopback(publicUrl)) errors.push("PUBLIC_URL must be an https URL");
  const allowedGroups = values.OIDC_ALLOWED_GROUPS!.split(",").map((g) => g.trim()).filter(Boolean);
  if (allowedGroups.length === 0) errors.push("OIDC_ALLOWED_GROUPS must list at least one group");
  if (!issuer || !publicUrl) return null;
  return {
    issuer,
    clientId: values.OIDC_CLIENT_ID!,
    clientSecret: clientSecret!,
    publicUrl: publicUrl.origin + publicUrl.pathname.replace(/\/$/, ""),
    allowedGroups,
  };
}

type Env = Record<string, string | undefined>;

/** DATABASE_URL, or null for SQLite. One that is set and empty is a mistake, not a choice of SQLite. */
export function loadDatabaseUrl(env: Env, errors: string[]): string | null {
  const url = secret(env, "DATABASE_URL");
  if (url === undefined) return null;
  if (!["postgres:", "postgresql:"].includes(parseUrl(url)?.protocol ?? "")) errors.push("DATABASE_URL (or DATABASE_URL_FILE) must be a postgres:// URL");
  return url;
}

/** Cowtail notifications: COWTAIL_URL and COWTAIL_TOKEN, both or neither. */
function loadCowtail(env: Env, errors: string[]): CowtailConfig | null {
  const raw = env.COWTAIL_URL?.trim() || undefined;
  const token = secret(env, "COWTAIL_TOKEN");
  if (!raw && !token) return null;
  if (!raw || !token) {
    errors.push(`Cowtail notifications are partially configured; also set ${raw ? "COWTAIL_TOKEN (or COWTAIL_TOKEN_FILE)" : "COWTAIL_URL"}`);
    return null;
  }
  const url = parseUrl(raw);
  if (!url || !isSecureOrLoopback(url)) {
    errors.push("COWTAIL_URL must be an https URL");
    return null;
  }
  const publicUrl = parseUrl(env.PUBLIC_URL?.trim());
  return {
    url: url.origin + url.pathname.replace(/\/$/, ""),
    token,
    publicUrl: publicUrl && isSecureOrLoopback(publicUrl) ? publicUrl.origin + publicUrl.pathname.replace(/\/$/, "") : null,
  };
}

/** `NAME` or the contents of the file named by `NAME_FILE`. */
function secret(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim();
  return env[name]?.trim() || undefined;
}

function positive(env: Env, name: string, fallback: number, errors: string[], orZero = false): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || (n === 0 && !orZero)) errors.push(`${name} must be a positive number${orZero ? " or 0" : ""}`);
  return n;
}

/** The key and identity release tags are signed with: all three settings, or none. */
function loadTagSigner(env: Env, errors: string[]): TagSigner | null {
  const key = secret(env, "TAG_SIGNING_KEY");
  const name = env.TAG_SIGNER_NAME?.trim();
  const email = env.TAG_SIGNER_EMAIL?.trim();
  if (!key && !name && !email) return null;
  if (!key || !name || !email) {
    errors.push("Tag signing is partially configured; set TAG_SIGNING_KEY (or TAG_SIGNING_KEY_FILE), TAG_SIGNER_NAME and TAG_SIGNER_EMAIL");
    return null;
  }
  // These go into the tag's "tagger" line as written.
  if (/[<>\n]/.test(name)) errors.push("TAG_SIGNER_NAME must not contain <, > or a line break");
  if (!/^[^<>\s@]+@[^<>\s@]+$/.test(email)) errors.push("TAG_SIGNER_EMAIL must be an email address");
  const parsed = parseSshKey(key);
  if (!parsed) errors.push("TAG_SIGNING_KEY (or TAG_SIGNING_KEY_FILE) must be an OpenSSH ed25519 private key without a passphrase");
  return parsed && { name, email, ...parsed };
}

export class ConfigError extends Error {}

export function loadConfig(env: Env = process.env): Config {
  const errors: string[] = [];
  const fakeGitHub = env.FAKE_GITHUB === "1";
  const operatorToken = secret(env, "OPERATOR_TOKEN") ?? "";
  if (operatorToken.length < 16) errors.push("OPERATOR_TOKEN (or OPERATOR_TOKEN_FILE) must be at least 16 characters");

  // Fail closed: silently ignoring an old allowlist would widen what an upgraded deployment can dispatch to.
  if (env.GITHUB_REPOSITORIES !== undefined) {
    errors.push(
      "GITHUB_REPOSITORIES is no longer supported. Schedulable repositories are the ones the GitHub App is installed on; restrict them in the App's installation settings and remove this variable",
    );
  }

  const appId = env.GITHUB_APP_ID?.trim() ?? "";
  const privateKey = secret(env, "GITHUB_APP_PRIVATE_KEY") ?? "";
  if (!fakeGitHub) {
    if (!/^\d+$/.test(appId)) errors.push("GITHUB_APP_ID must be the numeric GitHub App ID");
    if (!privateKey.includes("PRIVATE KEY")) errors.push("GITHUB_APP_PRIVATE_KEY (or GITHUB_APP_PRIVATE_KEY_FILE) must be a PEM private key");
  }

  const dataDir = env.DATA_DIR ?? "./data";
  const databaseUrl = loadDatabaseUrl(env, errors);
  const config: Config = {
    version: env.PIPELINE_VERSION || "0.0.0-dev",
    host: env.HOST ?? "0.0.0.0",
    port: env.PORT === "0" ? 0 : positive(env, "PORT", 8080, errors),
    dataDir,
    dbPath: join(dataDir, "scheduler.sqlite"),
    databaseUrl,
    operatorToken,
    cookieSecure: env.COOKIE_SECURE !== "false",
    tickSeconds: positive(env, "TICK_SECONDS", 15, errors),
    // On SQLite there is no other copy to send anyone to.
    stopDelayMs: positive(env, "STOP_DELAY_SECONDS", databaseUrl === null ? 0 : 5, errors, true) * 1000,
    sessionMs: positive(env, "SESSION_DAYS", 30, errors) * 24 * 60 * 60_000,
    dispatchTimeoutMs: positive(env, "DISPATCH_TIMEOUT_SECONDS", 15, errors) * 1000,
    fakeGitHub,
    fakeGitHubLatencyMs: Math.max(Number(env.FAKE_GITHUB_LATENCY_MS) || 0, 0),
    cowtail: loadCowtail(env, errors),
    oidc: loadOidc(env, errors),
    github: {
      apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, ""),
      appId,
      privateKey,
      tagSigner: loadTagSigner(env, errors),
    },
  };
  if (errors.length) throw new ConfigError(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  return config;
}
