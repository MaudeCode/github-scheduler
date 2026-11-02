import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { Logger } from "./log";
import type { AttemptOutcome, DispatchRequest } from "./store";

export const API_VERSION = "2026-03-10";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_RETRY_MS = 60_000;

export type WorkflowRun = {
  id: number;
  url: string;
  htmlUrl: string;
  status: string;
  conclusion: string | null;
  createdAt: number;
  headBranch: string | null;
};

/** A definite failure of a read call (no side effects at GitHub). */
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

export type GitHubOptions = {
  apiUrl: string;
  appId: string;
  privateKey: string;
  repositories: string[];
  timeoutMs: number;
  now: () => number;
  log: Logger;
};

type Token = { value: string; expiresAt: number };

function base64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

function encodePath(...parts: string[]): string {
  return parts.map(encodeURIComponent).join("/");
}

/**
 * GitHub App client. Installation tokens are minted per repository, limited to that
 * repository and `actions: write`, cached until shortly before expiry, and never leave
 * this module except in the Authorization header.
 */
export class GitHubClient {
  private key: KeyObject;
  private allowed: Map<string, string>;
  private tokens = new Map<string, Token>();
  private installations = new Map<string, number>();
  /** While GitHub reports a rate limit, calls are refused locally until this instant. */
  private blockedUntil = 0;

  constructor(private opts: GitHubOptions) {
    this.key = createPrivateKey(opts.privateKey);
    this.allowed = new Map(opts.repositories.map((r) => [r.toLowerCase(), r]));
  }

  isAllowed(repository: string): boolean {
    return this.allowed.has(repository.toLowerCase());
  }

  private appJwt(): string {
    const now = Math.floor(this.opts.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.opts.appId }));
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), this.key).toString("base64url");
    const jwt = `${header}.${payload}.${signature}`;
    this.opts.log.addSecret(jwt);
    return jwt;
  }

  private async request(method: string, path: string, auth: string, body?: unknown): Promise<Response> {
    return fetch(`${this.opts.apiUrl}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${auth}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "github-scheduler",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs),
      redirect: "manual",
    });
  }

  /** Rate-limit instant for a response, or null when it is not a rate limit. Also blocks further calls. */
  private rateLimit(res: Response, message: string): number | null {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const retryAfter = res.headers.get("retry-after");
    const limited =
      res.status === 429 || (res.status === 403 && (remaining === "0" || retryAfter !== null || /rate limit/i.test(message)));
    if (!limited) return null;
    const reset = res.headers.get("x-ratelimit-reset");
    const now = this.opts.now();
    const retryAt = retryAfter
      ? now + Number(retryAfter) * 1000
      : reset && remaining === "0"
        ? Number(reset) * 1000
        : now + DEFAULT_RETRY_MS;
    this.blockedUntil = Math.max(this.blockedUntil, retryAt);
    return retryAt;
  }

  private async fail(res: Response, what: string): Promise<GitHubError> {
    const message = await errorMessage(res);
    const retryAt = this.rateLimit(res, message);
    return new GitHubError(`${what}: HTTP ${res.status} ${message}`.trim(), res.status, retryAt ?? undefined);
  }

  private checkBlocked(): void {
    if (this.opts.now() < this.blockedUntil) {
      throw new GitHubError(
        `GitHub rate limit in effect until ${new Date(this.blockedUntil).toISOString()}`,
        null,
        this.blockedUntil,
      );
    }
  }

  private async installationToken(repository: string): Promise<string> {
    const cached = this.tokens.get(repository);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.opts.now()) return cached.value;
    const [owner, repo] = repository.split("/") as [string, string];
    let installation = this.installations.get(repository);
    if (installation === undefined) {
      const res = await this.request("GET", `/repos/${encodePath(owner, repo)}/installation`, this.appJwt());
      if (!res.ok) throw await this.fail(res, "Installation lookup failed");
      installation = ((await res.json()) as { id: number }).id;
      this.installations.set(repository, installation);
    }
    const res = await this.request("POST", `/app/installations/${installation}/access_tokens`, this.appJwt(), {
      repositories: [repo],
      permissions: { actions: "write" },
    });
    if (!res.ok) {
      if (res.status === 404) this.installations.delete(repository); // App reinstalled: look the installation up again.
      throw await this.fail(res, "Installation token request failed");
    }
    const body = (await res.json()) as { token: string; expires_at: string };
    this.opts.log.addSecret(body.token);
    this.tokens.set(repository, { value: body.token, expiresAt: Date.parse(body.expires_at) });
    return body.token;
  }

  private canonical(repository: string): string {
    const r = this.allowed.get(repository.toLowerCase());
    if (!r) throw new GitHubError(`Repository ${repository} is not in GITHUB_REPOSITORIES`, null);
    return r;
  }

  /**
   * Send one workflow_dispatch. Never retries: the caller persists the outcome.
   * Anything after the request may have reached GitHub without a definite answer is `unknown`.
   */
  async dispatch(req: DispatchRequest): Promise<AttemptOutcome> {
    const repository = this.allowed.get(req.repository.toLowerCase());
    if (!repository) return { state: "rejected", error: `Repository ${req.repository} is not in GITHUB_REPOSITORIES` };
    let token: string;
    try {
      this.checkBlocked();
      token = await this.installationToken(repository);
    } catch (err) {
      // Nothing was sent to the dispatch endpoint.
      if (err instanceof GitHubError && err.retryAt !== undefined) {
        return { state: "rate_limited", httpStatus: err.status, error: err.message, retryAt: err.retryAt };
      }
      return {
        state: "not_sent",
        httpStatus: err instanceof GitHubError ? err.status : null,
        error: `Dispatch not sent: ${err instanceof Error ? err.message : String(err)}`,
        retryAt: this.opts.now() + DEFAULT_RETRY_MS,
      };
    }

    const [owner, repo] = repository.split("/") as [string, string];
    let res: Response;
    try {
      res = await this.request("POST", `/repos/${encodePath(owner, repo, "actions", "workflows", req.workflow)}/dispatches`, token, {
        ref: req.ref,
        inputs: req.inputs,
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : `failed: ${(err as Error).message}`;
      return { state: "unknown", error: `Dispatch request ${reason}; GitHub may have created a run` };
    }

    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { workflow_run_id?: number; run_url?: string; html_url?: string };
      return {
        state: "accepted",
        httpStatus: res.status,
        runId: typeof body.workflow_run_id === "number" ? body.workflow_run_id : null,
        runUrl: body.run_url ?? null,
        htmlUrl: body.html_url ?? null,
      };
    }
    const message = await errorMessage(res);
    const retryAt = this.rateLimit(res, message);
    if (retryAt !== null) {
      return { state: "rate_limited", httpStatus: res.status, error: `Rate limited by GitHub: ${message}`, retryAt };
    }
    if (res.status === 401) {
      // Rejected before processing: drop the cached token and try again with a fresh one.
      this.tokens.delete(repository);
      return { state: "not_sent", httpStatus: 401, error: `GitHub rejected the token: ${message}`, retryAt: this.opts.now() + DEFAULT_RETRY_MS };
    }
    if (res.status >= 400 && res.status < 500) {
      return { state: "rejected", httpStatus: res.status, error: message };
    }
    return { state: "unknown", httpStatus: res.status, error: `GitHub returned HTTP ${res.status}; it may have created a run` };
  }

  private async get<T>(repository: string, path: string, what: string): Promise<T> {
    const canonical = this.canonical(repository);
    this.checkBlocked();
    const token = await this.installationToken(canonical);
    const [owner, repo] = canonical.split("/") as [string, string];
    const res = await this.request("GET", `/repos/${encodePath(owner, repo)}${path}`, token);
    if (res.status === 401) this.tokens.delete(canonical); // Revoked: mint a fresh token on the next call.
    if (!res.ok) throw await this.fail(res, what);
    return (await res.json()) as T;
  }

  /** workflow_dispatch runs of `workflow` created at or after `since`. */
  async listDispatchRuns(repository: string, workflow: string, since: number): Promise<WorkflowRun[]> {
    const query = new URLSearchParams({
      event: "workflow_dispatch",
      created: `>=${new Date(since).toISOString()}`,
      per_page: "100",
    });
    const body = await this.get<{ workflow_runs: RawRun[] }>(
      repository,
      `/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`,
      "Listing workflow runs failed",
    );
    return body.workflow_runs.map(toRun);
  }

  async getRun(repository: string, runId: number): Promise<WorkflowRun> {
    return toRun(await this.get<RawRun>(repository, `/actions/runs/${runId}`, "Reading workflow run failed"));
  }
}

type RawRun = {
  id: number;
  url: string;
  html_url: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  head_branch: string | null;
};

function toRun(r: RawRun): WorkflowRun {
  return {
    id: r.id,
    url: r.url,
    htmlUrl: r.html_url,
    status: r.status,
    conclusion: r.conclusion,
    createdAt: Date.parse(r.created_at),
    headBranch: r.head_branch,
  };
}

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { message?: string };
    if (body.message) return body.message;
  } catch {}
  return text.slice(0, 300) || res.statusText;
}
