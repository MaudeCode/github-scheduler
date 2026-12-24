import { AsyncLocalStorage } from "node:async_hooks";
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { Logger } from "./log";
import { signedTag, type TagSigner } from "./signing";
import type { AttemptOutcome, DispatchRequest, UsageRow } from "./store";

export const API_VERSION = "2026-03-10";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_RETRY_MS = 60_000;
const HOUR_MS = 60 * 60_000;
/** How long the list of installed repositories is reused. GitHub reports each change to it, which ends that early. */
const INSTALLED_TTL_MS = HOUR_MS;
/** Leave headroom below GitHub's shared secondary limit when a page fans out across installations. */
const MAX_CONCURRENT_REQUESTS = 8;
/** How long a repository's workflow and ref lists are reused before GitHub is asked again. */
const LISTING_TTL_MS = 60_000;
/** The file of the workflow that makes a shipped TestFlight build public, by the contract in MaudeCode/.github. */
const PUBLIC_WORKFLOW = "testflight-public.yml";
/** The files of the workflows that deploy a commit to staging and promote it to production, by the same contract. */
export const STAGING_WORKFLOW = "deploy-staging.yml";
export const PROMOTE_WORKFLOW = "promote-production.yml";
/** The file of the workflow a commit must have passed before it is promoted, by the same contract. */
export const CI_WORKFLOW = "ci.yml";
/** Branch and tag lists stop after this many pages of 100. */
const REF_PAGE_LIMIT = 10;
/** A tag may be of another tag. Anyone who can push tags decides how deep that goes, and each level is a request. */
const TAG_DEPTH_LIMIT = 5;
/** The answers kept to revalidate: at most this many, of this many bytes together, and none larger than the last. */
const KEPT_ANSWERS = 512;
const KEPT_BYTES = 32 * 1024 * 1024;
const KEPT_ANSWER_BYTES = 256 * 1024;

type Permissions = Record<string, "read" | "write">;
const DISPATCH: Permissions = { actions: "write" };
const ACTIONS_READ: Permissions = { actions: "read" };
const METADATA: Permissions = { metadata: "read" };
/** Reads workflow files, branches and tags. Optional: without it those lists fall back. */
const CONTENTS: Permissions = { contents: "read" };
/** Creates release tags. Only cutting a release asks for it. */
const CONTENTS_WRITE: Permissions = { contents: "write" };

/** A repository the App is installed on, as GitHub spells it, and its installation. */
type Installed = { id: number; fullName: string; installation: number };
/** Those repositories by lower-case full name. `unlisted` is the rate limit that kept an installation's from being listed, so only those known before are here. */
type InstalledList = { repositories: Map<string, Installed>; loadedAt: number; unlisted?: GitHubError };

/** Stands for an installation where requests are made as the App itself, which GitHub limits apart. */
const APP = 0;

/** One of the App's webhook deliveries, as GitHub's list of them has it. */
export type ListedDelivery = {
  /** Tells it from every other. Its GUID alone does not: a redelivery has the same one. */
  key: string;
  event: string;
  repositoryId: number | null;
  /** Whether it was answered with a 2xx. */
  received: boolean;
};

export type Workflow = { id: number; name: string; file: string; dispatchable: boolean | null };
export type WorkflowList = { workflows: Workflow[]; filtered: boolean };
export type RefList = { defaultBranch: string; branches: string[]; tags: string[]; available: boolean; truncated: boolean };

export type WorkflowRun = {
  id: number;
  /** The workflow's name, and the run's own title (a commit message, or the run-name). */
  name: string | null;
  title: string | null;
  event: string;
  url: string;
  htmlUrl: string;
  status: string;
  conclusion: string | null;
  createdAt: number;
  updatedAt: number;
  headBranch: string | null;
  headSha: string;
  attempt: number;
};

export type WorkflowStep = { number: number; name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null };
export type WorkflowJob = { id: number; name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null; htmlUrl: string | null; steps: WorkflowStep[] };
/** What a tag's ref points at: a commit, or an annotated tag object. */
export type TagRef = { sha: string; type: string };
export type ReleaseState = {
  defaultBranch: string;
  /** The repository's page on GitHub, the base of its tag and compare links. */
  htmlUrl: string;
  head: { sha: string; message: string; committedAt: string | null; url: string | null };
  /** Every tag name starting with "v". */
  tags: string[];
  /** What each of them points at. */
  refs: Map<string, TagRef>;
  /** The release workflow's file when the repository releases by dispatch (tag last), or null when it releases by tag. */
  workflow: string | null;
  /** The TestFlight Public workflow's file when the repository has one that takes `tag` by dispatch, else null. */
  publicWorkflow: string | null;
  /** The staging deployment and production promotion workflows' files, each when it takes `sha` by dispatch, else null. */
  stagingWorkflow: string | null;
  promoteWorkflow: string | null;
  rebuild: boolean;
};
/**
 * What a workflow file declares: a workflow_dispatch trigger, one taking `tag` (`takesTag`, as TestFlight Public does)
 * or `sha` (`takesSha`, as the deployments do) or both (a tag-last release), and its name.
 */
type WorkflowFile = { dispatch: boolean; takesTag: boolean; takesSha: boolean; release: boolean; rebuild: boolean; name: string | null };
/** `message` is the first line; `body` is all of it. */
export type UnreleasedCommit = { sha: string; message: string; body: string; author: string | null; committedAt: string | null; url: string | null };
export type RunFilter = { workflow?: string; branch?: string; event?: string; /** Only runs on this commit. */ sha?: string; /** Only runs created at or after this instant. */ since?: number; limit: number };
/** The most of a job log that is returned: its end, where a failure is. */
export const LOG_LIMIT_BYTES = 512 * 1024;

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
  /** Signs release tags; null leaves them unsigned. */
  tagSigner: TagSigner | null;
  /** Hears of each write to a repository once GitHub answered it or failed to: a tag, a dispatch. */
  onWrite(repository: string): Promise<void>;
  /** Hears that GitHub refuses an installation's requests, or with 0 those of the App itself, until `endsAt`. */
  onLimit(installation: number, endsAt: number): Promise<void>;
  timeoutMs: number;
  now: () => number;
  log: Logger;
};

/** What a request to GitHub was made for: an open page, an API or MCP caller, a webhook delivery, the scheduler loop, or an automatic patch check. */
export type Cause = "page" | "api" | "webhook" | "scheduler" | "patch";
/** How GitHub answered one. `unchanged` is a 304, which costs no rate limit; `failed` is any other refusal or error, or no answer. */
export type Answer = "ok" | "unchanged" | "limited" | "failed";

/** `scope` is what it may read: its installation, permissions and repositories, which outlive each token. */
type Token = { value: string; expiresAt: number; installation: number; scope: string };
/** What GitHub answered a read, with the ETag that asks whether it still holds. Kept only when it has one. */
type KeptAnswer = { etag: string | null; bytes: number; body: unknown; next: string | null };

function base64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

function encodePath(...parts: string[]): string {
  return parts.map(encodeURIComponent).join("/");
}

/** `rel="next"` from a GitHub Link header, accepted only on the API's own origin. */
function nextPage(link: string | null, apiUrl: string): string | null {
  const next = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  if (!next) return null;
  return new URL(next).origin === new URL(apiUrl).origin ? next : null;
}

/**
 * GitHub App client. The repositories it can reach are the ones the App is installed on,
 * listed from GitHub. Dispatch tokens are minted per repository, limited to that repository
 * and `actions: write`, cached until shortly before expiry, and never leave this module
 * except in the Authorization header.
 */
export class GitHubClient {
  private key: KeyObject;
  private tokens = new Map<string, Token>();
  private tokenRequests = new Map<string, Promise<Token>>();
  private activeRequests = 0;
  private requestWaiters: Array<() => void> = [];
  private dispatchWaiters: Array<() => void> = [];
  private dispatchContext = new AsyncLocalStorage<boolean>();
  private cause = new AsyncLocalStorage<Cause>();
  /** Requests made and not yet saved, by hour, cause and answer. */
  private usage = new Map<string, UsageRow>();
  /** What each installation's newest answer said is left of its rate limit, and when (epoch ms) that starts over. */
  readonly remaining = new Map<number, { remaining: number; resetAt: number }>();
  private priorityStreak = 0;
  private installed?: InstalledList;
  private loading?: Promise<InstalledList>;
  /** Workflow and ref lists per repository, shared by concurrent callers. Failed loads are dropped. */
  private listings = new Map<string, { value: Promise<unknown>; loadedAt: number }>();
  /** While GitHub reports a rate limit for an installation, its calls are refused locally until this instant. */
  private blockedUntil = new Map<number, number>();

  constructor(private opts: GitHubOptions) {
    this.key = createPrivateKey(opts.privateKey);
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

  /** Count every request `work` starts, and those it leads to, as made for `cause`. A shared read stays with who started it. */
  countAs<T>(cause: Cause, work: () => T): T {
    return this.cause.run(cause, work);
  }

  private countOne(answer: Answer): void {
    const now = this.opts.now();
    // What nobody asked for is the scheduler loop's own work.
    this.count({ hour: now - (now % HOUR_MS), cause: this.cause.getStore() ?? "scheduler", answer, n: 1 });
  }

  /** Add to the requests not yet saved: one just made, or those `takeUsage` gave to someone who could not save them. */
  count(...rows: UsageRow[]): void {
    for (const { n, ...of } of rows) {
      const key = `${of.hour} ${of.cause} ${of.answer}`;
      const row = this.usage.get(key);
      if (row) row.n += n;
      else this.usage.set(key, { ...of, n });
    }
  }

  /** The requests not yet saved, for whoever saves them. Those made from now on are counted anew. */
  takeUsage(): UsageRow[] {
    const rows = [...this.usage.values()];
    this.usage.clear();
    return rows;
  }

  /** `path` is relative to the API URL, or an absolute pagination URL on the same origin. */
  private async request(method: string, path: string, auth: string | Token, body?: unknown, etag?: string): Promise<Response> {
    const limitedAs = typeof auth === "string" ? APP : auth.installation;
    this.checkBlocked(limitedAs);
    if (this.activeRequests < MAX_CONCURRENT_REQUESTS) this.activeRequests++;
    else {
      const queue = this.dispatchContext.getStore() ? this.dispatchWaiters : this.requestWaiters;
      await new Promise<void>((resume) => queue.push(resume));
    }
    let answer: Answer | undefined;
    try {
      // A request ahead of this one can have hit the limit while this one was queued.
      this.checkBlocked(limitedAs);
      answer = "failed"; // until GitHub says otherwise
      const url = path.startsWith("http") ? path : `${this.opts.apiUrl}${path}`;
      const res = await fetch(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          ...(etag && { "If-None-Match": etag }),
          Authorization: `Bearer ${typeof auth === "string" ? auth : auth.value}`,
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": "pipeline",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
        redirect: "manual",
      });
      if (res.status < 400) answer = res.status === 304 ? "unchanged" : "ok";
      const installation = [...this.tokens.values()].find((token) => token === auth)?.installation;
      const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? NaN);
      // Through a Date, so a reset that is no time at all is dropped here, not met by whoever formats it.
      const resetAt = new Date(Number(res.headers.get("x-ratelimit-reset") ?? NaN) * 1000).getTime();
      if (installation !== undefined && Number.isFinite(remaining) && Number.isFinite(resetAt)) this.remaining.set(installation, { remaining, resetAt });
      if (res.status === 403 || res.status === 429) {
        const message = await errorMessage(res.clone());
        const retryAt = this.rateLimit(res, message);
        if (retryAt !== null) {
          answer = "limited";
          this.block(limitedAs, retryAt);
          await this.opts.onLimit(limitedAs, retryAt);
          this.opts.log.warn("GitHub rate limit received", {
            method, path: new URL(url).pathname, status: res.status,
            requestId: res.headers.get("x-github-request-id"), remaining: res.headers.get("x-ratelimit-remaining"),
            retryAt: new Date(retryAt).toISOString(), activeRequests: this.activeRequests, queuedRequests: this.requestWaiters.length + this.dispatchWaiters.length,
          });
          throw new GitHubError(`Rate limited by GitHub: ${message}`, res.status, retryAt);
        }
      }
      if (res.status === 401) {
        // Reinstalls and revocations can invalidate every scope together. A late 401 from an
        // already discarded token must not evict its replacement or another installation's tokens.
        for (const [key, token] of this.tokens) if (token.installation === installation) this.tokens.delete(key);
      }
      return res;
    } finally {
      if (answer) this.countOne(answer);
      if (method === "POST" && path.startsWith("/repos/")) {
        const repository = path.split("/").slice(2, 4).map(decodeURIComponent).join("/");
        this.invalidateReads(repository);
        // Reading again what a dispatch changed does not have the dispatch's priority.
        await this.dispatchContext.run(false, () => this.opts.onWrite(repository));
      }
      // Give a waiting read a turn after three priority handoffs, even under sustained dispatch load.
      const priority = this.dispatchWaiters.length > 0 && (!this.requestWaiters.length || this.priorityStreak < 3);
      this.priorityStreak = priority && this.requestWaiters.length ? this.priorityStreak + 1 : 0;
      const next = (priority ? this.dispatchWaiters : this.requestWaiters).shift();
      if (next) next();
      else this.activeRequests--;
    }
  }

  /** Refuse an installation's requests until `endsAt`, as another copy may have learned it must. The latest such time stands. */
  block(installation: number, endsAt: number): void {
    this.blockedUntil.set(installation, Math.max(this.blockedUntil.get(installation) ?? 0, endsAt));
  }

  /** Rate-limit instant for a response, or null when it is not a rate limit. */
  private rateLimit(res: Response, message: string): number | null {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const retryAfter = res.headers.get("retry-after");
    const limited = res.status === 429 || remaining === "0" || retryAfter !== null || /rate limit/i.test(message);
    if (!limited) return null;
    const reset = res.headers.get("x-ratelimit-reset");
    const now = this.opts.now();
    // Retry-After may also be a date, and a header can be malformed: an unreadable one falls back to the default wait.
    const stated = retryAfter ? now + Number(retryAfter) * 1000 : reset && remaining === "0" ? Number(reset) * 1000 : NaN;
    return Number.isFinite(new Date(stated).getTime()) ? Math.ceil(stated) : now + DEFAULT_RETRY_MS;
  }

  private async fail(res: Response, what: string): Promise<GitHubError> {
    const message = await errorMessage(res);
    return new GitHubError(`${what}: HTTP ${res.status} ${message}`.trim(), res.status);
  }

  private isBlocked = (installation: number) => this.opts.now() < (this.blockedUntil.get(installation) ?? 0);

  /** Whether a rate limit has requests about this repository, or without one any at all, refused here for now. */
  limited(repository?: string): boolean {
    if (repository === undefined) return [...this.blockedUntil.keys()].some(this.isBlocked);
    const installation = this.installed?.repositories.get(repository.toLowerCase())?.installation;
    return this.isBlocked(APP) || (installation !== undefined && this.isBlocked(installation));
  }

  private checkBlocked(installation: number): void {
    if (!this.isBlocked(installation)) return;
    const endsAt = this.blockedUntil.get(installation)!;
    throw new GitHubError(`GitHub rate limit in effect until ${new Date(endsAt).toISOString()}`, null, endsAt);
  }

  private async accessToken(installation: number, body: unknown): Promise<{ token: string; expires_at: string }> {
    // The App asks for it, but it would only serve requests that are refused.
    this.checkBlocked(installation);
    const res = await this.request("POST", `/app/installations/${installation}/access_tokens`, this.appJwt(), body);
    if (!res.ok) {
      const error = await this.fail(res, "Installation token request failed");
      // A missing installation means the App was reinstalled or removed, and a missing repository that it left the
      // installation. A 422 about permissions names no repository.
      if (res.status === 404 || (res.status === 422 && /repository/i.test(error.message))) this.invalidateInstalled();
      throw error;
    }
    const token = (await res.json()) as { token: string; expires_at: string };
    this.opts.log.addSecret(token.token);
    return token;
  }

  /** Share both a valid token and its in-flight refresh with callers of the same scope. */
  private async installationToken(installation: number, permissions: Permissions, repository?: string): Promise<Token> {
    const scope = { permissions, ...(repository === undefined ? {} : { repositories: [repository] }) };
    const key = `${installation} ${JSON.stringify(scope)}`;
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.opts.now()) return cached;
    const pending = this.tokenRequests.get(key);
    if (pending) return pending;
    const request = this.accessToken(installation, scope).then(({ token, expires_at }) => {
      const minted = { value: token, expiresAt: Date.parse(expires_at), installation, scope: key };
      this.tokens.set(key, minted);
      return minted;
    }).finally(() => this.tokenRequests.delete(key));
    this.tokenRequests.set(key, request);
    return request;
  }

  /** Actions reads share an installation token. Writes and Contents reads retain their repository scope. */
  private repositoryToken(target: Installed, permissions = ACTIONS_READ): Promise<Token> {
    const repository = permissions === ACTIONS_READ ? undefined : target.fullName.split("/")[1]!;
    return this.installationToken(target.installation, permissions, repository);
  }

  /** Only parsed JSON is shared. Each reader walks its own pagination links. */
  private pendingReads = new Map<string, Promise<{ body: unknown; next: string | null }>>();

  /** The newest answer to each repository read, least recently used first. Never one by itself: GitHub is asked whether it holds. */
  private kept = new Map<string, KeptAnswer>();
  private keptBytes = 0;

  /** Put `answer` in place of what is kept for `key`, dropping the least recently used past the limits. */
  // ponytail: counts the JSON as received; parsed, it takes a few times that in memory.
  private keep(key: string, answer: KeptAnswer): void {
    const drop = (old: string) => {
      this.keptBytes -= this.kept.get(old)?.bytes ?? 0;
      this.kept.delete(old);
    };
    drop(key);
    if (!answer.etag || answer.bytes > KEPT_ANSWER_BYTES) return;
    this.kept.set(key, answer);
    this.keptBytes += answer.bytes;
    while (this.kept.size > KEPT_ANSWERS || this.keptBytes > KEPT_BYTES) drop(this.kept.keys().next().value!);
  }

  /** Detach the reads in flight about a repository, or all of them, whose answers can predate a change, so the next caller asks GitHub again. */
  invalidateReads(repository?: string): void {
    const prefix = repository === undefined ? "" : repository.toLowerCase() + "\n";
    for (const key of this.pendingReads.keys()) if (key.startsWith(prefix)) this.pendingReads.delete(key);
  }

  private async received(res: Response, what: string): Promise<KeptAnswer> {
    if (!res.ok) throw await this.fail(res, what);
    const bytes = await res.bytes();
    return { etag: res.headers.get("etag"), bytes: bytes.byteLength, body: JSON.parse(new TextDecoder().decode(bytes)), next: nextPage(res.headers.get("link"), this.opts.apiUrl) };
  }

  /** One page of JSON. A repository read is shared while in flight, and revalidated when its last answer is kept. */
  private readPage(path: string, auth: string | Token, what: string): Promise<{ body: unknown; next: string | null }> {
    const url = path.startsWith("http") ? path : this.opts.apiUrl + path;
    const repository = new URL(url).pathname.match(/\/repos\/([^/]+\/[^/]+)/)?.[1];
    const key = repository && typeof auth !== "string" ? `${repository.toLowerCase()}\n${url}\n${auth.scope}` : null;
    const load = async () => {
      const kept = key === null ? undefined : this.kept.get(key);
      const res = await this.request("GET", path, auth, undefined, kept?.etag ?? undefined);
      const answer = kept && res.status === 304 ? kept : await this.received(res, what);
      // A detached read can hold an older answer than the one kept since.
      if (key !== null && this.pendingReads.get(key) === value) this.keep(key, answer);
      return answer;
    };
    if (key === null) return load();
    const pending = this.pendingReads.get(key);
    if (pending) return pending;
    const value = load().finally(() => {
      if (this.pendingReads.get(key) === value) this.pendingReads.delete(key);
    });
    this.pendingReads.set(key, value);
    return value;
  }

  /** Follows Link pagination, stopping after `maxPages` or a page with an item that is the `last` wanted; `truncated` reports a stop with pages left. */
  private async paginate<T>(path: string, auth: string | Token, pick: (body: unknown) => T[], what: string, maxPages = Infinity, last: (item: T) => boolean = () => false) {
    const items: T[] = [];
    let url: string | null = path;
    for (let pages = 0; url && pages < maxPages; pages++) {
      const page = await this.readPage(url, auth, what);
      const picked = pick(page.body);
      items.push(...picked);
      url = page.next;
      if (picked.some(last)) break;
    }
    return { items, truncated: url !== null };
  }

  /** The webhook events the App is subscribed to, and the page of its settings on GitHub where they are chosen. */
  async appEvents(): Promise<{ events: string[]; settingsUrl: string }> {
    const { body } = await this.readPage("/app", this.appJwt(), "Reading the GitHub App failed");
    const app = body as { slug: string; html_url: string; events: string[]; owner: { login: string; type: string } };
    const owner = app.owner.type === "Organization" ? `/organizations/${encodeURIComponent(app.owner.login)}` : "";
    return { events: app.events, settingsUrl: new URL(`${owner}/settings/apps/${encodeURIComponent(app.slug)}/permissions`, app.html_url).href };
  }

  /**
   * The App's webhook deliveries since the one whose key is `seen`, newest first, and the key of the newest there is.
   * `reached` says how far back that goes: to `seen`, to the end of what GitHub keeps, or only to the limit of `maxPages`.
   */
  // ponytail: GitHub can list a delivery that timed out below newer ones already seen, which this then never finds. Look a little past `seen` if that turns up.
  async deliveriesSince(seen: string | null, maxPages: number): Promise<{ deliveries: ListedDelivery[]; newest: string | null; reached: "seen" | "end" | "limit" }> {
    type Raw = { guid: string; delivered_at: string; status_code: number; event: string; repository_id: number | null };
    const pick = (body: unknown) => (body as Raw[]).map((d) => ({ key: `${d.delivered_at} ${d.guid}`, event: d.event, repositoryId: d.repository_id, received: d.status_code >= 200 && d.status_code < 300 }));
    const { items, truncated } = await this.paginate("/app/hook/deliveries?per_page=100", this.appJwt(), pick, "Listing webhook deliveries failed", maxPages, (d) => d.key === seen);
    const at = items.findIndex((d) => d.key === seen);
    return { deliveries: at < 0 ? items : items.slice(0, at), newest: items[0]?.key ?? null, reached: at >= 0 ? "seen" : truncated ? "limit" : "end" };
  }

  /** Every repository of every installation. */
  private async loadInstalled(): Promise<InstalledList> {
    const repositories = new Map<string, Installed>();
    let unlisted: GitHubError | undefined;
    const what = "Listing installed repositories failed";
    const { items: installations } = await this.paginate("/app/installations?per_page=100", this.appJwt(), (b) => b as { id: number; suspended_at?: string | null }[], what);
    // A suspended installation refuses tokens; its repositories are not schedulable until it is unsuspended.
    for (const { id } of installations.filter((i) => !i.suspended_at)) {
      try {
        // Listing needs only metadata: this token cannot touch Actions.
        const token = await this.installationToken(id, METADATA);
        const { items: repos } = await this.paginate("/installation/repositories?per_page=100", token, (b) => (b as { repositories: { id: number; full_name: string }[] }).repositories, what);
        for (const r of repos) repositories.set(r.full_name.toLowerCase(), { id: r.id, fullName: r.full_name, installation: id });
      } catch (err) {
        // One installation's rate limit does not keep the others from being listed.
        if (!(err instanceof GitHubError) || err.retryAt === undefined) throw err;
        this.opts.log.warn(`${what}; using what was last known of one`, { installation: id, error: err });
        unlisted = err;
        for (const [name, r] of this.installed?.repositories ?? []) if (r.installation === id) repositories.set(name, r);
      }
    }
    const now = this.opts.now();
    // A list that lacks some is read again once the limit is over.
    return { repositories, loadedAt: unlisted ? Math.min(now, unlisted.retryAt! - INSTALLED_TTL_MS) : now, unlisted };
  }

  /** The list of installed repositories changed: the next caller reads it again, and a read in flight, which can predate that, is not kept. */
  invalidateInstalled(): void {
    if (this.installed) this.installed.loadedAt = -Infinity;
    this.loading = undefined;
  }

  /** Read the list, shared by callers at the same moment, and keep it unless it was invalidated meanwhile. */
  private refreshInstalled(): Promise<InstalledList> {
    if (this.loading) return this.loading;
    const loading = this.loadInstalled()
      .then((list) => {
        if (this.loading === loading) this.installed = list;
        return list;
      })
      .finally(() => {
        if (this.loading === loading) this.loading = undefined;
      });
    return (this.loading = loading);
  }

  /**
   * Installed repositories, cached for an hour or until GitHub reports a change. A failed refresh keeps the last good
   * list; with no list ever loaded, the error propagates.
   */
  private async installedList(refresh = false): Promise<InstalledList> {
    if (this.installed && !refresh && this.opts.now() - this.installed.loadedAt < INSTALLED_TTL_MS) return this.installed;
    try {
      return await this.refreshInstalled();
    } catch (err) {
      if (!this.installed) throw err;
      this.opts.log.warn("Refreshing installed repositories failed; using the last list", { error: err });
      return this.installed;
    }
  }

  /** The installed repository by name (case-insensitive), refreshing once on a miss. Null when not installed, and the rate limit when that is why it can't be told. */
  private async resolve(repository: string): Promise<Installed | null> {
    for (const refresh of [false, true]) {
      const { repositories, unlisted } = await this.installedList(refresh);
      const found = repositories.get(repository.toLowerCase());
      if (found) return found;
      if (unlisted && this.opts.now() < unlisted.retryAt!) throw unlisted;
    }
    return null;
  }

  /** Repositories the App is installed on, as GitHub spells them. */
  async installedRepositories(): Promise<string[]> {
    const { repositories, unlisted } = await this.installedList();
    if (unlisted && !repositories.size) throw unlisted;
    return [...repositories.values()].map((r) => r.fullName).sort((a, b) => a.localeCompare(b));
  }

  /** The installed repository GitHub knows by this ID, or null. */
  async repositoryById(id: number): Promise<string | null> {
    return [...(await this.installedList()).repositories.values()].find((r) => r.id === id)?.fullName ?? null;
  }

  /** GitHub's spelling of an installed repository, or null when the App is not installed on it. */
  async canonicalRepository(repository: string): Promise<string | null> {
    return (await this.resolve(repository))?.fullName ?? null;
  }

  /**
   * Send one workflow_dispatch. Never retries: the caller persists the outcome.
   * Anything after the request may have reached GitHub without a definite answer is `unknown`.
   */
  dispatch(req: DispatchRequest): Promise<AttemptOutcome> {
    // Discovery and credential requests on the dispatch path need the same priority as the final POST.
    return this.dispatchContext.run(true, () => this.sendDispatch(req));
  }

  private async sendDispatch(req: DispatchRequest): Promise<AttemptOutcome> {
    let token: Token;
    let path: string;
    try {
      const target = await this.resolve(req.repository);
      if (!target) return { state: "rejected", error: `GitHub App is not installed on ${req.repository}` };
      path = `${repoPath(target)}/actions/workflows/${encodeURIComponent(req.workflow)}/dispatches`;
      token = await this.repositoryToken(target, DISPATCH);
      // A refresh above may have hit a rate limit while falling back to the cached list.
      this.checkBlocked(target.installation);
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

    let res: Response;
    try {
      res = await this.request("POST", path, token, {
        ref: req.ref,
        inputs: req.inputs,
      });
    } catch (err) {
      if (err instanceof GitHubError && err.retryAt !== undefined) {
        return { state: "rate_limited", httpStatus: err.status, error: err.message, retryAt: err.retryAt };
      }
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
    if (res.status === 401) {
      // Rejected before processing; request() dropped the cached token, so the retry mints a fresh one.
      return { state: "not_sent", httpStatus: 401, error: `GitHub rejected the token: ${message}`, retryAt: this.opts.now() + DEFAULT_RETRY_MS };
    }
    if (res.status >= 400 && res.status < 500) {
      return { state: "rejected", httpStatus: res.status, error: message };
    }
    return { state: "unknown", httpStatus: res.status, error: `GitHub returned HTTP ${res.status}; it may have created a run` };
  }

  private async installedOrThrow(repository: string): Promise<Installed> {
    const target = await this.resolve(repository);
    if (!target) throw new GitHubError(`GitHub App is not installed on ${repository}`, null);
    return target;
  }

  private async get<T>(repository: string | Installed, path: string, what: string, permissions = ACTIONS_READ): Promise<T> {
    const target = typeof repository === "string" ? await this.installedOrThrow(repository) : repository;
    const token = await this.repositoryToken(target, permissions);
    return (await this.readPage(`${repoPath(target)}${path}`, token, what)).body as T;
  }

  /**
   * Runs a read that needs Contents: read. Null when the installation was not granted it:
   * GitHub refuses the token (422) or the read (403 that is not a rate limit).
   */
  private async withContents<T>(read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof GitHubError && err.retryAt === undefined && (err.status === 422 || err.status === 403)) return null;
      throw err;
    }
  }

  // The listing lifetime avoids a network trip. On expiry the pages revalidate through readPage.
  private listing<T>(kind: string, repository: string, load: () => Promise<T>, ttl = LISTING_TTL_MS, loadedAt = this.opts.now()): Promise<T> {
    const key = `${kind}:${repository.toLowerCase()}`;
    const hit = this.listings.get(key);
    if (hit && this.opts.now() - hit.loadedAt < ttl) return hit.value as Promise<T>;
    const value = load();
    this.listings.set(key, { value, loadedAt });
    value.catch(() => this.listings.get(key)?.value === value && this.listings.delete(key));
    return value;
  }

  /** A result derived from a cached directory must expire with that directory. */
  private workflowListing<T>(kind: string, repository: string, load: () => Promise<T>): Promise<T> {
    const directory = this.listings.get(`workflow-directory:${repository.toLowerCase()}`);
    const now = this.opts.now();
    const since = directory && now - directory.loadedAt < LISTING_TTL_MS ? directory.loadedAt : now;
    return this.listing(kind, repository, load, LISTING_TTL_MS, since);
  }

  /** Active workflows; with Contents: read, only those with a workflow_dispatch trigger. */
  listWorkflows(repository: string): Promise<WorkflowList> {
    return this.workflowListing("workflows", repository, () => this.loadWorkflows(repository));
  }

  private async loadWorkflows(repository: string): Promise<WorkflowList> {
    const target = await this.installedOrThrow(repository);
    const token = await this.repositoryToken(target);
    const { items } = await this.paginate(
      `${repoPath(target)}/actions/workflows?per_page=100`,
      token,
      (b) => (b as { workflows: { id: number; name: string; path: string; state: string }[] }).workflows,
      "Listing workflows failed",
    );
    const active = items.filter((w) => w.state === "active");
    const verdicts = await this.withContents(() => this.dispatchableFiles(target, active.map((w) => w.path)));
    const workflows = active.map((w) => ({
      id: w.id,
      name: w.name,
      file: w.path.split("/").pop()!,
      dispatchable: verdicts ? (verdicts.get(w.path) ?? false) : null,
    }));
    return verdicts ? { workflows: workflows.filter((w) => w.dispatchable), filtered: true } : { workflows, filtered: false };
  }

  /** Dispatchability of the given workflow paths. A path missing from .github/workflows (a dynamic workflow) is not dispatchable. */
  private async dispatchableFiles(target: Installed, paths: string[]): Promise<Map<string, boolean>> {
    const wanted = (await this.workflowDirectory(target)).filter((f) => paths.includes(f.path));
    return new Map(await Promise.all(wanted.map(async (f) => [f.path, (await this.workflowFile(target, f.sha)).dispatch] as const)));
  }

  /** The files in .github/workflows on the default branch; none without the directory. Needs Contents: read. */
  private workflowDirectory(target: Installed): Promise<{ path: string; sha: string }[]> {
    return this.listing("workflow-directory", target.fullName, async () => {
      try {
        const files = await this.get<{ path: string; sha: string; type: string }[]>(target, "/contents/.github/workflows", "Listing workflow files failed", CONTENTS);
        return files.filter((f) => f.type === "file");
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return [];
        throw err;
      }
    });
  }

  private workflowFile(target: Installed, sha: string): Promise<WorkflowFile> {
    // Blob contents are immutable. Share pending reads too, dropping failures like any other listing.
    return this.listing("workflow-blob", sha, async () => {
      const blob = await this.get<{ content: string }>(target, `/git/blobs/${sha}`, "Reading workflow file failed", CONTENTS);
      return readWorkflow(Buffer.from(blob.content, "base64").toString("utf8"));
    }, Infinity);
  }

  /**
   * The workflow a repository releases through by dispatch (tag last): release.yml, or when there is none, a workflow
   * named Release, if it takes `tag` and `sha` by workflow_dispatch. Null when the repository releases by tag.
   */
  private releaseWorkflow(target: Installed): Promise<{ file: string; rebuild: boolean } | null> {
    return this.workflowListing("release-workflow", target.fullName, async () => {
      const files = await this.workflowDirectory(target);
      // One file is read: release.yml, or the workflow GitHub itself lists as active under the name Release. The
      // directory can hold anything a collaborator pushed, so it is never read through to find one.
      const named = () => this.listWorkflows(target.fullName).then((list) => list.workflows.find((w) => w.name === "Release")?.file);
      const file = files.some((f) => f.path === ".github/workflows/release.yml") ? "release.yml" : await named();
      const candidate = file && files.find((f) => f.path === `.github/workflows/${file}`);
      if (!candidate || !file) return null;
      const definition = await this.workflowFile(target, candidate.sha);
      return definition.release ? { file, rebuild: definition.rebuild } : null;
    });
  }

  /**
   * A workflow the contract (RELEASES.md in MaudeCode/.github) names by its file, `name`, if it takes `input` by
   * workflow_dispatch. Only that file is read. Null without one.
   */
  private contractWorkflow(target: Installed, name: string, input: "takesTag" | "takesSha"): Promise<string | null> {
    return this.workflowListing(name, target.fullName, async () => {
      const file = (await this.workflowDirectory(target)).find((f) => f.path === `.github/workflows/${name}`);
      return file && (await this.workflowFile(target, file.sha))[input] ? name : null;
    });
  }

  /** The default branch first, then the other branches, then tags. Without Contents: read, only the default branch. */
  listRefs(repository: string): Promise<RefList> {
    return this.listing("refs", repository, () => this.loadRefs(repository));
  }

  private async loadRefs(repository: string): Promise<RefList> {
    const target = await this.installedOrThrow(repository);
    const { default_branch: defaultBranch } = await this.get<{ default_branch: string }>(target, "", "Reading repository failed");
    const names = (b: unknown) => (b as { name: string }[]).map((r) => r.name);
    const listed = await this.withContents(async () => {
      const token = await this.repositoryToken(target, CONTENTS);
      const list = (kind: string) => this.paginate(`${repoPath(target)}/${kind}?per_page=100`, token, names, `Listing ${kind} failed`, REF_PAGE_LIMIT);
      return Promise.all([list("branches"), list("tags")]);
    });
    if (!listed) return { defaultBranch, branches: [defaultBranch], tags: [], available: false, truncated: false };
    const [branches, tags] = listed;
    return {
      defaultBranch,
      branches: [defaultBranch, ...branches.items.filter((b) => b !== defaultBranch)],
      tags: tags.items,
      available: true,
      truncated: branches.truncated || tags.truncated,
    };
  }

  /** workflow_dispatch runs of `workflow` created at or after `since`. */
  listDispatchRuns(repository: string, workflow: string, since: number): Promise<WorkflowRun[]> {
    return this.listRuns(repository, { workflow, event: "workflow_dispatch", since, limit: 100 });
  }

  async getRun(repository: string, runId: number): Promise<WorkflowRun> {
    return toRun(await this.get<RawRun>(repository, `/actions/runs/${runId}`, "Reading workflow run failed"));
  }

  /** The default branch's head and the repository's v* tags, read fresh. Needs Contents: read. */
  async releaseState(repository: string): Promise<ReleaseState> {
    const target = await this.installedOrThrow(repository);
    const repo = await this.get<{ default_branch: string; html_url: string }>(target, "", "Reading repository failed");
    // Resolve the shared permission before starting any reads so a refusal cannot strand the commit request.
    const token = await this.repositoryToken(target, CONTENTS);
    const [commit, refs, workflow, publicWorkflow, stagingWorkflow, promoteWorkflow] = await Promise.all([
      this.get<{ sha: string; html_url?: string; commit: { message: string; committer?: { date?: string } } }>(target, `/commits/${encodeURIComponent(repo.default_branch)}`, "Reading the default branch failed", CONTENTS),
      this.paginate(`${repoPath(target)}/git/matching-refs/tags/v?per_page=100`, token, (b) => b as { ref: string; object: TagRef }[], "Listing tags failed"),
      this.releaseWorkflow(target),
      this.contractWorkflow(target, PUBLIC_WORKFLOW, "takesTag"),
      this.contractWorkflow(target, STAGING_WORKFLOW, "takesSha"),
      this.contractWorkflow(target, PROMOTE_WORKFLOW, "takesSha"),
    ]);
    const tags = new Map(refs.items.map((r) => [r.ref.replace(/^refs\/tags\//, ""), r.object]));
    return {
      defaultBranch: repo.default_branch,
      htmlUrl: repo.html_url,
      head: { sha: commit.sha, message: commit.commit.message.split("\n")[0]!, committedAt: commit.commit.committer?.date ?? null, url: commit.html_url ?? null },
      tags: [...tags.keys()],
      refs: tags,
      workflow: workflow?.file ?? null,
      rebuild: workflow?.rebuild ?? false,
      publicWorkflow,
      stagingWorkflow,
      promoteWorkflow,
    };
  }

  /** How many commits `head` is ahead of `base`, and those commits, newest first. */
  async unreleased(repository: string, base: string, head: string): Promise<{ count: number; commits: UnreleasedCommit[] }> {
    const path = `/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
    type Raw = { sha: string; html_url?: string; commit: { message: string; author?: { name?: string; date?: string } } };
    const body = await this.get<{ ahead_by: number; commits?: Raw[] }>(repository, path, "Comparing commits failed", CONTENTS);
    // ponytail: GitHub lists a comparison oldest first, 250 a page; past that the newest are on a later page and only the count is exact.
    const commits = (body.ahead_by <= 250 ? (body.commits ?? []) : []).toReversed();
    return {
      count: body.ahead_by,
      commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message.split("\n")[0]!, body: c.commit.message, author: c.commit.author?.name ?? null, committedAt: c.commit.author?.date ?? null, url: c.html_url ?? null })),
    };
  }

  /** Whether commit `sha` is `head` or an ancestor of it. */
  async isAncestor(repository: string, sha: string, head: string): Promise<boolean> {
    if (sha === head) return true;
    try {
      return (await this.get<{ behind_by: number }>(repository, `/compare/${sha}...${head}?per_page=1`, "Comparing commits failed", CONTENTS)).behind_by === 0;
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return false;
      throw err;
    }
  }

  /** What a tag's ref points at. Null when there is no such tag. */
  private async tagRef(repository: string, tag: string): Promise<TagRef | null> {
    try {
      return (await this.get<{ object: TagRef }>(repository, `/git/ref/tags/${encodeURIComponent(tag)}`, "Reading tag failed", CONTENTS)).object;
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }

  /** The commit `ref` leads to, through annotated tag objects, and the date of the first of those that has one. */
  private async peel(repository: string, ref: TagRef): Promise<{ commit: string; date?: string }> {
    let date: string | undefined;
    let name: string | undefined;
    for (let depth = 0; ref.type === "tag"; depth++) {
      if (depth === TAG_DEPTH_LIMIT) throw new GitHubError(`Tag ${name} is nested more than ${TAG_DEPTH_LIMIT} deep`, null);
      const tag = await this.get<{ tag: string; object: TagRef; tagger?: { date?: string } }>(repository, `/git/tags/${ref.sha}`, "Reading tag failed", CONTENTS);
      name ??= tag.tag;
      date ??= tag.tagger?.date;
      ref = tag.object;
    }
    return { commit: ref.sha, date };
  }

  /** The commit a tag points at, through an annotated tag object; null when there is no such tag. */
  async taggedCommit(repository: string, tag: string): Promise<string | null> {
    const ref = await this.tagRef(repository, tag);
    return ref && (await this.peel(repository, ref)).commit;
  }

  /**
   * The commit a tag is of, and when the tag was made, in epoch ms: an annotated tag's own date, else its commit's.
   * A lightweight tag on an older commit reads as older than it is, which only brings an automatic patch forward.
   */
  async tagged(repository: string, ref: TagRef): Promise<{ commit: string; at: number | null }> {
    const { commit, date } = await this.peel(repository, ref);
    const at = date ?? (await this.get<{ commit: { committer?: { date?: string } } }>(repository, `/commits/${commit}`, "Reading the tagged commit failed", CONTENTS)).commit.committer?.date;
    return { commit, at: at ? Date.parse(at) : null };
  }

  /**
   * Create annotated tag `tag` at `sha`: the tag object, then its ref, which is what starts a tag-triggered workflow.
   * "exists" when the ref is already there. Any other refusal throws with GitHub's message.
   */
  async createTag(repository: string, tag: string, sha: string, message: string): Promise<"created" | "exists"> {
    const target = await this.installedOrThrow(repository);
    const token = await this.repositoryToken(target, CONTENTS_WRITE);
    const signer = this.opts.tagSigner;
    const content = signer ? signedTag(signer, tag, sha, message, this.opts.now()) : { message };
    const object = await this.request("POST", `${repoPath(target)}/git/tags`, token, { tag, object: sha, type: "commit", ...content });
    if (!object.ok) throw await this.fail(object, "Creating the tag failed");
    const ref = await this.request("POST", `${repoPath(target)}/git/refs`, token, { ref: `refs/tags/${tag}`, sha: ((await object.json()) as { sha: string }).sha });
    if (ref.ok) return "created";
    const error = await this.fail(ref, "Creating the tag failed");
    if (ref.status === 422 && /already exists/i.test(error.message)) return "exists";
    throw error;
  }

  /** Recent runs of every workflow, or of one, newest first. Always read fresh: a run's state is what's being followed. */
  async listRuns(repository: string, { workflow, branch, event, sha, since, limit }: RunFilter): Promise<WorkflowRun[]> {
    const query = new URLSearchParams({ per_page: String(limit) });
    if (since !== undefined) query.set("created", `>=${new Date(since).toISOString()}`);
    if (branch) query.set("branch", branch);
    if (event) query.set("event", event);
    if (sha) query.set("head_sha", sha);
    const path = workflow ? `/actions/workflows/${encodeURIComponent(workflow)}/runs` : "/actions/runs";
    const body = await this.get<{ workflow_runs: RawRun[] }>(repository, `${path}?${query}`, "Listing workflow runs failed");
    return body.workflow_runs.map(toRun);
  }

  /** The jobs of a run's latest attempt, with their steps. */
  async listJobs(repository: string, runId: number): Promise<WorkflowJob[]> {
    const target = await this.installedOrThrow(repository);
    const { items } = await this.paginate(
      `${repoPath(target)}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
      await this.repositoryToken(target),
      (b) => (b as { jobs: RawJob[] }).jobs,
      "Listing jobs failed",
    );
    return items.map(toJob);
  }

  async getJob(repository: string, jobId: number): Promise<WorkflowJob> {
    return toJob(await this.get<RawJob>(repository, `/actions/jobs/${jobId}`, "Reading job failed"));
  }

  /**
   * A job's log, at most its last LOG_LIMIT_BYTES. GitHub answers with a redirect to short-lived storage,
   * which is fetched without the installation token. The download streams through a tail buffer, so memory
   * stays near LOG_LIMIT_BYTES however long the log is.
   */
  async jobLog(repository: string, jobId: number): Promise<{ text: string; truncated: boolean }> {
    const target = await this.installedOrThrow(repository);
    const res = await this.request("GET", `${repoPath(target)}/actions/jobs/${jobId}/logs`, await this.repositoryToken(target));
    const location = res.headers.get("location");
    if (res.status !== 302 || !location) throw await this.fail(res, "Reading job log failed");
    const log = await fetch(location, { signal: AbortSignal.timeout(this.opts.timeoutMs) });
    if (!log.ok) throw new GitHubError(`Downloading job log failed: HTTP ${log.status}`, log.status);
    const chunks: Uint8Array[] = [];
    let kept = 0;
    let total = 0;
    for await (const chunk of log.body ?? []) {
      chunks.push(chunk);
      kept += chunk.length;
      total += chunk.length;
      // Drop whole chunks from the front while the rest still holds the limit.
      while (kept - chunks[0]!.length >= LOG_LIMIT_BYTES) kept -= chunks.shift()!.length;
    }
    const tail = Buffer.concat(chunks);
    const truncated = total > LOG_LIMIT_BYTES;
    return { text: new TextDecoder().decode(truncated ? tail.subarray(tail.length - LOG_LIMIT_BYTES) : tail), truncated };
  }

}

function repoPath(target: Installed): string {
  return `/repos/${encodePath(...(target.fullName.split("/") as [string, string]))}`;
}

/**
 * What a workflow file declares. `on:` may name workflow_dispatch as a string, in a list or as a key; only the key
 * form has inputs. An unparseable file declares nothing.
 */
function readWorkflow(yaml: string): WorkflowFile {
  let doc: { name?: unknown; on?: unknown } | null;
  try {
    doc = Bun.YAML.parse(yaml) as typeof doc;
  } catch {
    return { dispatch: false, takesTag: false, takesSha: false, release: false, rebuild: false, name: null };
  }
  const on = doc?.on;
  const trigger = typeof on === "object" && on !== null && !Array.isArray(on) ? (on as Record<string, unknown>).workflow_dispatch : undefined;
  const inputs = (trigger as { inputs?: unknown } | null | undefined)?.inputs;
  const takes = (input: string) => typeof inputs === "object" && inputs !== null && input in inputs;
  const [takesTag, takesSha] = [takes("tag"), takes("sha")];
  return {
    dispatch: typeof on === "string" ? on === "workflow_dispatch" : Array.isArray(on) ? on.includes("workflow_dispatch") : typeof on === "object" && on !== null && "workflow_dispatch" in on,
    takesTag,
    takesSha,
    rebuild: takesTag && (inputs as { rebuild?: { type?: string } }).rebuild?.type === "boolean",
    release: takesTag && takesSha,
    name: typeof doc?.name === "string" ? doc.name : null,
  };
}

type RawRun = {
  id: number;
  name?: string | null;
  display_title?: string | null;
  event?: string;
  url: string;
  html_url: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at?: string;
  head_branch: string | null;
  head_sha?: string;
  run_attempt?: number;
};

function toRun(r: RawRun): WorkflowRun {
  return {
    id: r.id,
    name: r.name ?? null,
    title: r.display_title ?? null,
    event: r.event ?? "",
    url: r.url,
    htmlUrl: r.html_url,
    status: r.status,
    conclusion: r.conclusion,
    createdAt: Date.parse(r.created_at),
    updatedAt: Date.parse(r.updated_at ?? r.created_at),
    headBranch: r.head_branch,
    headSha: r.head_sha ?? "",
    attempt: r.run_attempt ?? 1,
  };
}

type RawStep = { number: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null };
type RawJob = { id: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null; html_url?: string | null; steps?: RawStep[] };

function toJob(j: RawJob): WorkflowJob {
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    startedAt: j.started_at ?? null,
    completedAt: j.completed_at ?? null,
    htmlUrl: j.html_url ?? null,
    steps: (j.steps ?? []).map((s) => ({ number: s.number, name: s.name, status: s.status, conclusion: s.conclusion, startedAt: s.started_at ?? null, completedAt: s.completed_at ?? null })),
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
