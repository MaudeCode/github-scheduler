import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { Auth, ProviderUnavailable, SESSION_COOKIE, mintTokenSecret, type Identity, type Principal } from "./auth";
import type { Config } from "./config";
import { DatabaseUnavailable, postgres, sqlite } from "./database";
import { CI_WORKFLOW, GitHubClient, GitHubError, LOG_LIMIT_BYTES, PROMOTE_WORKFLOW, STAGING_WORKFLOW, type ReleaseState, type TagRef, type WorkflowRun } from "./github";
import { Logger } from "./log";
import { createMcp } from "./mcp";
import { CALLBACK_PATH, Oidc } from "./oidc";
import { DEPLOY_JOBS, OUTCOMES, announced, deployedRunSha, environmentView, jobView, occurrenceViews, promotionRunTag, promotionView, rebuildRunTag, releaseAttempt, releaseRunTag, runView, scheduleView, scheduleViews, tokenView, webhookEventsView, webhookView, webhookWorks, type Environment, type Outcome } from "./projection";
import { TIME_ZONES, occurrences, parseCron, runsCloserThan } from "./cron";
import { CowtailNotifier } from "./notify";
import { CATCH_UP_MS, Scheduler } from "./scheduler";
import { IDLE_ANSWER_MS, SAVED_KINDS, Store, WEBHOOK_ANSWER_MS, type CatchUp, type Change, type FixedKind, type Permissions, type ReleaseRun, type SavedKind, type ScheduleFields, type ScheduleRow, type TokenRow, type WebhookRow } from "./store";
import { compareVersions, latestRelease, nextReleases, parseVersion, suggestRelease, validateDeployment, validatePatchAfterDays, validatePromotion, validateRelease, validateSchedule, validateTiming, validateToken, workflowReference, type DeploymentFields, type ReleaseFields, type Validation } from "./validation";
import { madeStale, type Delivery, type SavedRelease } from "./webhook";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
/**
 * Everything in `public/` a browser may fetch, found once at startup, so a new script or image needs no entry here.
 * Page templates (.html) are not in it: they are rendered by `page`, never served as files.
 */
const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const STATIC = new Map<string, string>(
  (readdirSync(PUBLIC_DIR, { recursive: true }) as string[]).flatMap((file) => {
    const type = TYPES[extname(file)];
    return type ? [[`/${file.replaceAll("\\", "/")}`, type] as [string, string]] : [];
  }),
);
/** Scripts and styles are linked under this prefix plus the version, so a release's files can be cached for good. */
const VERSIONED = /^\/v\/([^/]+)(\/.+)$/;
const TITLE = "Pipeline";
const BRAND_ICON = '<img class="brand-icon" src="/icon-192.png" width="24" height="24" alt="" />';
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** A template in `public/`, read once: the files of a running build do not change. */
const templates = new Map<string, Promise<string>>();
function template(file: string): Promise<string> {
  if (!templates.has(file)) templates.set(file, Bun.file(join(PUBLIC_DIR, file)).text());
  return templates.get(file)!;
}

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** A release build's version, which links to its release notes; a dev build has none. */
const RELEASE = /^\d+\.\d+\.\d+$/;

function signedInDocument(returnTo: string): string {
  const href = escapeHtml(returnTo);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>${TITLE}</title></head><body><a href="${href}">Continue</a></body></html>`;
}
/** Where the GitHub App sends its webhook deliveries. */
export const WEBHOOK_PATH = "/webhooks/github";
/** Run and job deliveries are a few kilobytes; GitHub's own cap is 25 MB. */
const WEBHOOK_LIMIT_BYTES = 1024 * 1024;
/** How often GitHub's list of deliveries is looked through for those that failed. */
const DELIVERIES_EVERY_MS = 15 * 60_000;
/** How long GitHub keeps a delivery in that list, and how many pages of 100 are read to get back to the last one seen. */
const DELIVERIES_KEPT_MS = 3 * 24 * 60 * 60_000;
const DELIVERY_PAGES = 10;
/** Comment lines on the event stream, so neither Bun's idle timeout nor a proxy closes a quiet stream. */
const HEARTBEAT_MS = 5_000;
const HISTORY_LIMIT = 100;
/** How far back a history filtered by outcome looks. */
const HISTORY_SCAN = 500;
const RUNS_LIMIT = 30;
/** Across every repository: how many runs are listed. */
const ALL_RUNS_LIMIT = 50;
/** Saved answers are read again once deliveries about their repository pause for this long, or this long after the first at most. */
const SETTLE_MS = 1_000;
const SETTLE_LIMIT_MS = 5_000;
/** After a start, how long GitHub's lists may take to show its run. Until then an answer without it is not taken for idle. */
const START_SHOWS_MS = 2 * 60_000;
/** Job logs downloading at once. Each holds up to LOG_LIMIT_BYTES, so this bounds their memory. */
const LOG_DOWNLOADS = 4;
const encoder = new TextEncoder();
const OIDC_SIGN_IN = `<a class="button primary" data-native-handoff="1" href="/auth/oidc/login">Sign in with Pocket ID</a><p class="divider">or</p>`;
/** Who is signed in, for the sidebar: a name, a line under it, and a picture when the provider gave one. */
function sessionView(identity: Identity) {
  return identity.method === "oidc"
    ? { method: "oidc", label: `Signed in as ${identity.name}`, name: identity.name, detail: identity.email ?? "Single sign-on", picture: identity.picture ?? null }
    : { method: "token", label: "Signed in with the operator token", name: "Operator", detail: "Token sign-in", picture: null };
}

/** The first letters of up to two words of a name, for someone with no picture. */
const initials = (name: string) => (name.match(/\p{L}+/gu) ?? []).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

export type AppOptions = { config: Config; now?: () => number; log?: Logger; /** How Cowtail is reached; tests record requests here. */ fetch?: typeof fetch };
export type App = Awaited<ReturnType<typeof createApp>>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? status));
  }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers });
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long the counts of requests to GitHub are kept, in hours. */
const USAGE_HOURS = 30 * 24;
/** How long a copy that says nothing is taken to be alive. Longer when that is less than three of its ticks. */
const COPY_LIFE_MS = 45_000;
/** How often a repository with an automatic patch release is checked, and so how soon a failed one is tried again. */
const PATCH_CHECK_MS = DAY;
/** How many unreleased commits a release view lists; its count and its suggested version cover them all. */
const UNRELEASED_SHOWN = 20;
/** How many of an environment's newest successful runs are asked whether they deployed. One is, unless they skipped for want of credentials. */
// ponytail: a commit deployed before that many skipped runs shows as not deployed; deploying it again shows it.
const DEPLOYED_LOOKBACK = 10;
/** Names in the change log that Pipeline itself wrote to a repository, for the other copies. */
const WRITTEN = "written";
const SCHEDULER: Principal = { kind: "operator", via: "scheduler" };
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** A schedule's fields, for comparing with a validated body. */
const fieldsOf = ({ name, repository, workflow, ref, inputs, cron, timezone }: ScheduleRow): ScheduleFields => ({ name, repository, workflow, ref, inputs, cron, timezone });

/** The request's JSON object; anything else that parses (a list, a number) reads as an empty one. */
async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text) return {};
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, { error: "Request body is not valid JSON" });
  }
}

function id(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, { error: "Not found" });
  return n;
}

/** The only API routes an API token can reach; `authorize` then decides what it may do there. */
export const TOKEN_ROUTES = new Set([
  "GET meta",
  "GET cron-preview",
  "GET workflows",
  "GET refs",
  "GET events",
  "GET schedules",
  "POST schedules",
  "GET schedules/:id",
  "PUT schedules/:id",
  "DELETE schedules/:id",
  "POST schedules/:id/pause",
  "POST schedules/:id/resume",
  "POST schedules/:id/trigger",
  "GET occurrences",
  "POST attempts/:id/reconcile",
  "POST attempts/:id/resolve",
  "GET runs",
  "GET runs/:id",
  "GET jobs/:id/log",
  "GET releases",
  "POST releases",
  "POST releases/public",
  "POST releases/rebuild",
  "POST releases/staging",
  "POST releases/promote",
  "GET release-repositories",
  "POST release-repositories",
]);

type Action = keyof Permissions;

/** Routes for the operator alone say so themselves; `TOKEN_ROUTES` leaving them out is the second lock, not the only one. */
/** Who acted, for the log. */
const who = (principal: Principal) => (principal.kind === "token" ? `token ${principal.token.name}` : principal.via === "scheduler" ? "automatic patch" : "operator");

function operatorOnly(principal: Principal): void {
  if (principal.kind !== "operator") throw new HttpError(403, { error: "API tokens cannot use this route" });
}

/** The `limit` query parameter, or another number, between 1 and `max`. */
const limitParam = (url: URL, fallback: number, max: number, name = "limit") => Math.min(Math.max(Number(url.searchParams.get(name)) || fallback, 1), max);

const inRepositories = (token: TokenRow, repository: string) => token.repositories === null || token.repositories.some((r) => r.toLowerCase() === repository.toLowerCase());
const covers = (scope: Permissions[Action], token: TokenRow, schedule: ScheduleRow) => scope === true || scope === "all" || (scope === "own" && schedule.createdByTokenId === token.id);
const canRead = (token: TokenRow, schedule: ScheduleRow) => inRepositories(token, schedule.repository) && covers(token.permissions.read, token, schedule);

/**
 * The one authorization check. The operator may do anything. An API token needs one of the actions'
 * permissions; on a schedule it can't read, it gets the 404 a missing one would, so existence doesn't leak.
 */
function authorize(principal: Principal, actions: Action | Action[], schedule?: ScheduleRow, missing = "Schedule not found"): void {
  if (principal.kind === "operator") return;
  const { token } = principal;
  const wanted = [actions].flat();
  const scopes = wanted.map((a) => token.permissions[a]);
  const denied = new HttpError(403, { error: `This token needs the ${wanted.join(" or ")} permission` });
  if (scopes.every((s) => s === "none" || s === false)) throw denied;
  if (!schedule) return;
  if (!canRead(token, schedule)) throw new HttpError(404, { error: missing });
  if (!scopes.some((s) => covers(s, token, schedule))) throw denied;
}

export async function createApp({ config, now = Date.now, log = new Logger(undefined, now), fetch: cowtailFetch }: AppOptions) {
  log.addSecret(config.operatorToken);
  log.addSecret(config.github.privateKey);
  if (config.databaseUrl) {
    log.addSecret(config.databaseUrl);
    log.info("DATABASE_URL is set, so Postgres is used and any SQLite database in DATA_DIR is not");
  }
  const store = await Store.open(config.databaseUrl ? postgres(config.databaseUrl) : sqlite(config.dbPath));
  const source = JSON.stringify([config.github.apiUrl, config.github.appId, config.fakeGitHub]);
  if (config.cowtail) {
    log.addSecret(config.cowtail.token);
    store.onOutcome = new CowtailNotifier(config.cowtail, log, cowtailFetch).notify;
  }
  const webhookSecret = (await store.getWebhook())?.secret;
  if (webhookSecret) log.addSecret(webhookSecret);
  /** When each repository was last written to through Pipeline: a tag or a dispatch. */
  const writtenAt = new Map<string, number>();
  const github = new GitHubClient({
    ...config.github, timeoutMs: config.dispatchTimeoutMs, now, log,
    async onWrite(repository) {
      writtenAt.set(repository.toLowerCase(), now());
      // What GitHub did stands whether or not this can be noted, and its answer must reach whoever asked for it.
      try {
        await store.record([{ resource: WRITTEN, repository, by: store.copy }]);
        await markEverything(repository);
      } catch (err) {
        log.error("Marking saved answers failed", { error: err, repository });
      }
    },
    async onLimit(installation, endsAt) {
      try {
        await store.limit(installation, endsAt);
      } catch (err) {
        log.error("Saving a GitHub rate limit failed", { error: err, installation });
      }
    },
  });
  const heedLimits = async () => (await store.limits(now())).forEach((l) => github.block(l.installation, l.endsAt));
  await heedLimits();
  const scheduler = new Scheduler(store, github, now, log);
  const oidc = config.oidc && new Oidc(config.oidc, config.cookieSecure, now, log, store);
  const auth = new Auth(config.operatorToken, config.cookieSecure, now, store, config.sessionMs, oidc ? (...args) => oidc.recheck(...args) : undefined);
  if (config.oidc) log.addSecret(config.oidc.clientSecret);
  // Everything comes from this server, except profile pictures, which the identity provider serves.
  const CONTENT_SECURITY_POLICY = `default-src 'self'; img-src 'self'${oidc ? ` ${oidc.origin}` : ""}; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`;
  const REPOSITORIES_UNAVAILABLE = "Could not load repositories from GitHub";

  /** GitHub's spelling of an installed repository, or null. 503 when the installed list can't be loaded. */
  async function installedRepository(name: string): Promise<string | null> {
    try {
      return await github.canonicalRepository(name);
    } catch (err) {
      log.warn(REPOSITORIES_UNAVAILABLE, { error: err });
      throw new HttpError(503, { error: REPOSITORIES_UNAVAILABLE });
    }
  }

  /** The same, as this caller sees it: to a token, a repository outside its list is not installed. */
  async function reachableRepository(principal: Principal, name: string): Promise<string | null> {
    const repository = await installedRepository(name);
    return repository && principal.kind === "token" && !inRepositories(principal.token, repository) ? null : repository;
  }

  /** The repository a request body names, as GitHub spells it; null when this caller can't reach it. */
  async function bodyRepository(principal: Principal, body: unknown): Promise<string | null> {
    const name = (body as { repository?: unknown } | null)?.repository;
    return typeof name === "string" && name.trim() ? reachableRepository(principal, name.trim()) : null;
  }

  /**
   * The repository a GitHub-backed route is about: the `repository` query parameter as GitHub spells it. The
   * permission is checked first, so a token without it gets 403 whether or not the repository exists; one it
   * can't reach is 404.
   */
  async function repositoryFor(principal: Principal, actions: Action | Action[], url: URL): Promise<string> {
    authorize(principal, actions);
    const repository = url.searchParams.get("repository")?.trim() ?? "";
    const installed = repository ? await reachableRepository(principal, repository) : null;
    if (!installed) throw new HttpError(404, { error: `GitHub App is not installed on ${repository || "that repository"}` });
    return installed;
  }

  /** A GitHub read for a route: a failure is a 502 naming why, except GitHub's 404 when the route names what is `missing`. */
  async function fromGitHub<T>(what: string, read: () => Promise<T>, missing?: string): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof DatabaseUnavailable) throw err;
      if (missing && err instanceof GitHubError && err.status === 404) throw new HttpError(404, { error: missing });
      log.warn(`Loading ${what} failed`, { error: err });
      const refused = err instanceof GitHubError && err.retryAt === undefined && [401, 403, 404].includes(err.status ?? 0);
      throw new HttpError(502, { error: `Could not load ${what} from GitHub: ${(err as Error).message}`, ...(refused && { retryable: false }) });
    }
  }

  /** How long a start stands for a run GitHub has not listed yet. */
  const RELEASE_START_MS = 30_000;
  /** How long a start waits for the one before it in its repository, and how often it looks whether that is done. */
  const TURN_WAIT_MS = 30_000;
  const TURN_LOOK_MS = 100;

  /** An answer about a repository as it is saved. */
  type Answer = { checkedAt: string };
  type RunsAnswer = Answer & { repository: string; runs: ReturnType<typeof runView>[] };
  /** Reads of GitHub under way for each kind of answer and repository, which callers at the same moment share. */
  const reads = new Map<string, Promise<Answer>>();
  /** Reads that started before a change they may not show. */
  const overtaken = new WeakSet<Promise<Answer>>();
  const readKey = (kind: SavedKind, repository: string) => `${kind} ${repository.toLowerCase()}`;

  /** From here on, whoever wants an answer of this kind about the repository, or without them any answer, has GitHub asked anew. */
  function detach(kind?: SavedKind, repository?: string): void {
    for (const [key, read] of reads) {
      if (kind && repository && key !== readKey(kind, repository)) continue;
      overtaken.add(read);
      reads.delete(key);
    }
  }

  /** What is saved while it is current. Deliveries that are working say when it no longer is, so it then stands for longer. */
  const currentAnswer = async (kind: SavedKind, repository: string) => await store.currentAnswer(source, kind, repository, now(), (await webhooksWork()) ? WEBHOOK_ANSWER_MS : IDLE_ANSWER_MS) as Answer | null;

  /**
   * An answer about a repository. The saved one stands while it is current: read after the last change Pipeline heard
   * of, and young enough. Otherwise, or when asked for a `fresh` one, GitHub is read and what it says is saved.
   */
  async function answerAbout(kind: SavedKind, repository: string, fresh = false): Promise<Answer> {
    const key = readKey(kind, repository);
    if (!fresh) {
      // One that ends while the saved answer is asked for can be too late for that and gone from `reads`.
      const before = reads.get(key);
      const saved = await currentAnswer(kind, repository);
      if (saved) return saved;
      const reading = reads.get(key) ?? before;
      if (reading && !overtaken.has(reading)) return reading;
    }
    // The read is known from here on, so a change that comes even before it has its time overtakes it.
    const readAndSave = async (): Promise<Answer> => {
      const checkedAt = new Date(await store.readStart(kind, repository, now())).toISOString();
      const { active, settling, ...answer } = kind === "runs" ? await readRuns(repository, checkedAt) : await readRelease(repository, checkedAt);
      // Another copy's news of a change overtakes this read too, and may not have been heard yet.
      if (!store.alone) await publish();
      const started = now() - (writtenAt.get(repository.toLowerCase()) ?? -Infinity) < START_SHOWS_MS;
      await store.remember(source, kind, repository, answer, { active: active || started, outdated: settling || overtaken.has(read) });
      return answer;
    };
    const read = readAndSave();
    reads.set(key, read);
    const done = () => void (reads.get(key) === read && reads.delete(key));
    read.then(done, done);
    return read;
  }

  /** The answer a route gives about the repository its query names, to a caller with the permission for it. */
  async function answerFor(principal: Principal, kind: SavedKind, action: Action, url: URL): Promise<Answer> {
    authorize(principal, action);
    const fresh = asksFresh(url);
    const name = url.searchParams.get("repository")?.trim() ?? "";
    // A current answer was read a moment ago, so the App is installed there, and GitHub need not be asked that either.
    const saved = !fresh && (principal.kind === "operator" || inRepositories(principal.token, name)) ? await currentAnswer(kind, name) : null;
    return saved ?? answerAbout(kind, await repositoryFor(principal, action, url), fresh);
  }
  const asksFresh = (url: URL) => url.searchParams.get("fresh") === "1";

  async function readRuns(repository: string, checkedAt: string) {
    const runs = (await fromGitHub("workflow runs", () => github.listRuns(repository, { limit: RUNS_LIMIT }))).map((r) => runView(r, repository));
    return { repository, checkedAt, runs, active: runs.some((r) => r.active), settling: false };
  }

  /** The newest of several repositories' runs. The list is as old as the oldest of them. */
  function mergeRuns(lists: RunsAnswer[], limit = ALL_RUNS_LIMIT, unavailable: string[] = []) {
    const runs = lists.flatMap((l) => l.runs).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.id - a.id);
    const checkedAt = lists.map((l) => l.checkedAt).sort()[0] ?? new Date(now()).toISOString();
    return { repository: null, checkedAt, runs: runs.slice(0, limit), unavailable };
  }

  /** The newest runs across every repository this caller can reach. A repository GitHub would not answer for is named, not fatal. */
  async function allRuns(principal: Principal, limit: number, fresh: boolean) {
    let repositories: string[];
    try {
      repositories = await github.installedRepositories();
    } catch (err) {
      log.warn(REPOSITORIES_UNAVAILABLE, { error: err });
      throw new HttpError(503, { error: REPOSITORIES_UNAVAILABLE });
    }
    if (principal.kind === "token") repositories = repositories.filter((r) => inRepositories(principal.token, r));
    const lists = await Promise.all(repositories.map((r) => answerAbout("runs", r, fresh).catch((err) => {
      if (err instanceof DatabaseUnavailable) throw err;
      return null;
    })));
    const unavailable = repositories.filter((_, i) => lists[i] === null);
    if (repositories.length && unavailable.length === repositories.length) throw new HttpError(502, { error: "Could not load workflow runs from GitHub" });
    if (principal.kind === "operator" && !unavailable.length) await store.rememberAllRuns(source, repositories);
    return mergeRuns(lists.filter((l) => l !== null) as RunsAnswer[], limit, unavailable);
  }

  /** The run list the Runs page opens on, from what is saved: null when nothing is. */
  async function knownRuns(repository: string) {
    const lists = (await store.savedRuns(source, repository)) as RunsAnswer[];
    return !lists.length ? null : repository ? lists[0] : mergeRuns(lists);
  }

  /**
   * When a release was made: its tag's date, or when the scheduler cut it as an automatic patch if that is later. A
   * tag without a date of its own is dated by its commit, and a patch of an unchanged head would read as old as ever.
   */
  async function madeAt(repository: string, tag: string, tagged: number | null): Promise<number | null> {
    const cut = await store.patchCut(repository);
    const cutAt = cut?.tag === tag ? cut.at : null;
    return tagged === null ? cutAt : Math.max(tagged, cutAt ?? 0);
  }

  /**
   * An answer that cannot change once given, known by the SHAs or run attempt it is about: the saved one, or what
   * `read` gets from GitHub. That is saved unless `final` says it can still change.
   */
  async function fixed<T>(kind: FixedKind, repository: string, key: string, read: () => Promise<T>, final = () => true): Promise<T> {
    const saved = await store.fixedAnswer(source, kind, repository, key);
    if (saved !== undefined) return saved as T;
    const answer = await read();
    if (final()) await store.keepFixed(source, kind, repository, key, answer);
    return answer;
  }

  /** The commit a release is of and when it was tagged. Known by what the tag points at, because a tag can be moved. */
  const taggedAs = (repository: string, ref: TagRef) => fixed("tag", repository, ref.sha, () => fromGitHub("the release's date", () => github.tagged(repository, ref)));

  /** A dispatch repository's release runs, newest first. Each names its version in its title. */
  // A release is a dispatch of its workflow. Asking for those alone, a full page of them, keeps a release that is
  // still running in view when the workflow also runs for pushes or pull requests.
  const releaseRuns = (repository: string, workflow: string) => fromGitHub("the release's runs", () => github.listRuns(repository, { workflow, event: "workflow_dispatch", limit: 100 }));

  /**
   * An environment's runs on the default branch, newest first, started by CI's success or by dispatch, and staging's
   * also by Vercel announcing a deployment (`repository_dispatch`). GitHub runs that event from the default branch's own
   * workflow file, and sending it needs write access. No other event counts: a fork's pull request from its own "main"
   * also runs on "main", with a workflow file and title of its making.
   */
  // ponytail: the newest 100, so promoting a commit that staging deployed before those means deploying it there again.
  const deploymentRuns = async (repository: string, workflow: string, branch: string, environment: Environment) => (await fromGitHub("the deployment runs", () => github.listRuns(repository, { workflow, branch, limit: 100 }))).filter((r) => r.event === "workflow_run" || r.event === "workflow_dispatch" || (environment === "staging" && announced(r)));

  /** A run counts only when its deploying job succeeded: one without credentials skips that job and still ends "success". */
  async function didDeploy(repository: string, run: WorkflowRun, environment: Environment): Promise<boolean> {
    if (run.conclusion !== "success") return false;
    let finished = false;
    return fixed("deployment", repository, `${run.id}.${run.attempt}`, async () => {
      const jobs = await fromGitHub("the deployment's jobs", () => github.listJobs(repository, run.id));
      // GitHub's job list can trail the run, and a re-run's jobs take the place of these.
      finished = jobs.length > 0 && jobs.every((j) => j.status === "completed");
      return jobs.some((j) => j.name === DEPLOY_JOBS[environment] && j.conclusion === "success");
    }, () => finished);
  }

  /** The commit an environment runs: that of the successful run that finished last, which a re-run of an older one can be. */
  async function deployedCommit(repository: string, runs: WorkflowRun[], environment: Environment): Promise<string | null> {
    const succeeded = runs.filter((r) => r.conclusion === "success" && deployedRunSha(r, environment)).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const run of succeeded.slice(0, DEPLOYED_LOOKBACK)) if (await didDeploy(repository, run, environment)) return deployedRunSha(run, environment);
    return null;
  }

  /**
   * An environment's newest run that was a deployment, or is going to be one. A run skipped as a whole, as staging's is
   * for a commit whose CI failed, never was. Vercel announces every deployment of every project of the repository, and
   * only a finished run whose job was not skipped tells that it was about staging.
   */
  async function latestDeployment(repository: string, runs: WorkflowRun[], environment: Environment) {
    for (const run of runs) {
      const sha = deployedRunSha(run, environment);
      if (!sha || run.conclusion === "skipped" || (announced(run) && run.status !== "completed")) continue;
      const deployed = await didDeploy(repository, run, environment);
      if (announced(run) && run.conclusion === "success" && !deployed) continue;
      return { run, sha, deployed };
    }
    return null;
  }

  /** Why CI keeps a commit from production: it needs a successful run on the default branch, as the promotion workflow checks too. Null when it has one. */
  async function ciBlock(repository: string, sha: string, branch: string) {
    // A pull request from a fork's own "main" runs on "main" as well.
    const runs = (await fromGitHub("the commit's CI", () => github.listRuns(repository, { workflow: CI_WORKFLOW, branch, sha, limit: 100 }).catch((err) => {
      if (err instanceof GitHubError && err.status === 404) return []; // no such workflow
      throw err;
    }))).filter((r) => r.event !== "pull_request");
    if (runs.some((r) => r.conclusion === "success")) return null;
    const [ci, why] = runs.some((r) => r.status !== "completed") ? (["running", "its CI is still running"] as const) : runs.length ? (["failed", "its CI did not pass"] as const) : (["missing", "CI has not run on it"] as const);
    return { ci, reason: `${sha.slice(0, 7)} can't be promoted: ${why}` };
  }

  /** What runs where, for a repository with a staging or promotion workflow. */
  async function deploymentView(repository: string, state: Pick<ReleaseState, "stagingWorkflow" | "promoteWorkflow" | "defaultBranch">, runs: Record<Environment, WorkflowRun[]>) {
    const side = async (environment: Environment, workflow: string | null) => {
      const [sha, latest] = await Promise.all([deployedCommit(repository, runs[environment], environment), latestDeployment(repository, runs[environment], environment)]);
      return environmentView(workflow, sha, latest, repository);
    };
    const [staging, production] = await Promise.all([side("staging", state.stagingWorkflow), side("production", state.promoteWorkflow)]);
    const aheadOfProduction = staging.deployedSha !== null && staging.deployedSha !== production.deployedSha;
    const promoting = runs.production.some((r) => r.status !== "completed" && deployedRunSha(r, "production"));
    const promotable = state.promoteWorkflow !== null && aheadOfProduction && !promoting;
    const promoteBlocked = promotable ? await ciBlock(repository, staging.deployedSha!, state.defaultBranch) : null;
    return { staging, production, aheadOfProduction, canPromote: promotable && !promoteBlocked, promoteBlocked };
  }

  async function compareRelease(repository: string, state: Omit<ReleaseState, "tags">, latest: string | null, base: string | null) {
    const head = state.head.sha;
    // Asked for by both SHAs, as it is saved: the tag's name could have moved since it was read.
    const unreleased = base ? await fixed("comparison", repository, `${base}...${head}`, () => fromGitHub("unreleased commits", () => github.unreleased(repository, base, head))) : null;
    return {
      unreleased: unreleased && unreleased.count,
      commits: (unreleased?.commits ?? []).slice(0, UNRELEASED_SHOWN).map(({ body: _, ...c }) => c),
      compareUrl: latest && `${state.htmlUrl}/compare/${encodeURIComponent(latest)}...${state.head.sha}`,
      next: nextReleases(latest),
      // Which of them the commits since the latest release call for, by their Conventional Commits types.
      suggested: suggestRelease(latest, (unreleased?.commits ?? []).map((c) => c.body), unreleased?.count),
    };
  }

  /** A repository's release view, all of it read from GitHub. */
  async function readRelease(repository: string, checkedAt: string) {
    const { tags, ...state } = await fromGitHub("the repository's releases", () => github.releaseState(repository));
    const latest = latestRelease(tags);
    const stable = state.rebuild ? latestRelease(tags, true) : null;
    const tagged = latest ? taggedAs(repository, state.refs.get(latest)!) : null;
    const [comparison, runs, released, promotions, staging, production] = await Promise.all([
      Promise.resolve(tagged).then((t) => compareRelease(repository, state, latest, t && t.commit)),
      state.workflow
        ? releaseRuns(repository, state.workflow)
        : latest ? fromGitHub("the release's runs", () => github.listRuns(repository, { branch: latest, event: "push", limit: 10 })) : [],
      Promise.resolve(tagged).then((t) => t && madeAt(repository, latest!, t.at)),
      state.publicWorkflow ? releaseRuns(repository, state.publicWorkflow) : [],
      state.stagingWorkflow ? deploymentRuns(repository, state.stagingWorkflow, state.defaultBranch, "staging") : [],
      state.promoteWorkflow ? deploymentRuns(repository, state.promoteWorkflow, state.defaultBranch, "production") : [],
    ]);
    const attempt = state.workflow ? releaseAttempt(runs, latest, repository, now()) : null;
    const builds = stable ? runs.filter((r) => rebuildRunTag(r) === stable) : null;
    const processed = builds?.find((r) => r.conclusion === "success");
    // Public review belongs to a specific build. An older promotion cannot cover a replacement.
    const currentPromotions = processed ? promotions.filter((r) => promotionRunTag(r) !== stable || r.id > processed.id) : promotions;
    const publicTag = processed ? stable : latest;
    const view = {
      rebuild: builds && {
        tag: stable,
        publicTag,
        available: (stable !== latest || Boolean(comparison.unreleased)) && processed?.headSha !== state.head.sha &&
          !runs.some((r) => r.status !== "completed") && !promotions.some((r) => r.status !== "completed"),
        run: builds[0] ? runView(builds[0], repository) : null,
      },
      repository,
      checkedAt,
      mode: state.workflow ? ("dispatch" as const) : ("tag" as const),
      workflow: state.workflow,
      attempt,
      htmlUrl: state.htmlUrl,
      defaultBranch: state.defaultBranch,
      head: state.head,
      latest: latest && { tag: latest, url: `${state.htmlUrl}/releases/tag/${encodeURIComponent(latest)}`, releasedAt: released === null ? null : new Date(released).toISOString() },
      ...comparison,
      runs: (state.workflow ? runs.filter((r) => latest !== null && (releaseRunTag(r) === latest || rebuildRunTag(r) === latest)) : runs).map((r) => runView(r, repository)),
      // Making the shipped version's TestFlight build public, when the repository has the workflow for it: the newest
      // run for the version the page shows.
      public: state.publicWorkflow && {
        workflow: state.publicWorkflow,
        runs: [publicTag && promotionView(currentPromotions, publicTag, repository)].filter((p) => p !== null),
      },
      // What staging and production run, when the repository has a workflow for either.
      deployment: state.stagingWorkflow || state.promoteWorkflow ? await deploymentView(repository, state, { staging, production }) : null,
    };
    const active = [...runs, ...promotions, ...staging, ...production].some((r) => r.status !== "completed") || view.deployment?.promoteBlocked?.ci === "running";
    // A successful tag-last run can precede its tag in GitHub's list, and no delivery says when the tag appears.
    return { ...view, active, settling: attempt?.run.conclusion === "success" };
  }

  /**
   * A release view as it is given out. The operator's automatic patch release is Pipeline's own setting, so it is
   * added here and never out of date: the days allowed without a release, and when the next is due. A repository with
   * no release yet has nothing to patch, so none is due.
   */
  async function withPatch(view: unknown) {
    const { repository, latest } = view as { repository: string; latest: { releasedAt: string | null } | null };
    const days = await store.patchAfterDays(repository);
    const released = latest?.releasedAt ?? null;
    return { ...(view as object), patch: days && { afterDays: days, dueAt: released === null ? null : new Date(Date.parse(released) + days * DAY).toISOString() } };
  }

  /**
   * A release or deployment was just started: its repository belongs on the Releases page whoever started it, so what
   * an agent releases is what the page shows. The write to GitHub already had its saved answers read again.
   */
  async function afterRelease(repository: string): Promise<void> {
    await store.addReleaseRepository(repository, now());
  }

  /**
   * Release a commit of the default branch: its head, or for a tag-last repository any commit since the last release.
   * Safe to retry: a tag already at that commit is the same release. Versions only go up. A repository releasing by tag gets the tag, which starts
   * its tag-triggered workflow; one releasing by dispatch gets its release workflow started, which tags last.
   */
  async function cutRelease(principal: Principal, { repository, tag, sha }: ReleaseFields, rebuild = false): Promise<Response> {
    github.invalidateReads(repository);
    const [existing, state] = await Promise.all([
      fromGitHub("the tag", () => github.taggedCommit(repository, tag)),
      fromGitHub("the repository's releases", () => github.releaseState(repository)),
    ]);
    const release = { repository, tag, sha, tagUrl: `${state.htmlUrl}/releases/tag/${encodeURIComponent(tag)}` };
    if (rebuild) {
      if (!state.workflow || !state.rebuild) throw new HttpError(422, { error: "The release workflow does not support TestFlight rebuilds" });
      if (!existing || tag !== latestRelease(state.tags, true)) throw new HttpError(422, { error: "Choose the latest stable release" });
      if (sha !== state.head.sha || sha === existing) throw new HttpError(409, { error: "Refresh and select a newer default branch head" });
      return dispatchRelease(principal, release, state.workflow, state.defaultBranch, true);
    }
    const alreadyAt = (commit: string) => new HttpError(409, { error: `${tag} already exists at ${commit.slice(0, 7)}`, fields: { tag: `${tag} already exists` } });
    if (existing !== null) {
      if (existing === sha) return json({ release });
      throw alreadyAt(existing);
    }
    // A tag-last repository releases any commit of its default branch, which its release workflow checks. A tag is
    // created here, at the head that was shown.
    if (!state.workflow && state.head.sha !== sha) {
      throw new HttpError(409, { error: `${state.defaultBranch} has moved to ${state.head.sha.slice(0, 7)}. Review it and cut the release again.`, head: state.head });
    }
    const latest = latestRelease(state.tags);
    if (latest && compareVersions(parseVersion(tag)!, parseVersion(latest)!) <= 0) {
      return json({ error: "Invalid release", fields: { tag: `Choose a version after ${latest}` } }, 400);
    }
    if (state.workflow) return dispatchRelease(principal, release, state.workflow, state.defaultBranch);
    let outcome: "created" | "exists";
    try {
      outcome = await github.createTag(repository, tag, sha, `${repository.split("/")[1]} ${tag.slice(1)}`);
    } catch (err) {
      const refused = err instanceof GitHubError && err.status !== null && err.status >= 400 && err.status < 500 && err.retryAt === undefined;
      log.warn("Creating a release tag failed", { repository, tag, error: err });
      if (refused) throw new HttpError(409, { error: `GitHub refused ${tag}: ${err.message}` });
      throw new HttpError(502, { error: `Could not create ${tag}: ${(err as Error).message}. Retrying is safe.` });
    }
    if (outcome === "exists") {
      // Created by a concurrent request or an earlier try whose answer was lost.
      const commit = await fromGitHub("the tag", () => github.taggedCommit(repository, tag));
      if (commit !== sha) throw alreadyAt(commit ?? "an unknown commit");
      return json({ release });
    }
    await afterRelease(repository);
    log.info("Release tag created", { repository, tag, sha, by: who(principal) });
    return json({ release }, 201);
  }

  /**
   * Cut the next patch of each repository whose automatic patch release is due: its latest release is older than the
   * operator's days. The default branch's head is released even with nothing new, so a build that expires (a TestFlight
   * build lasts 90 days) is replaced in time. A repository with no release yet is left for its first to be cut by hand.
   */
  async function patchStale(): Promise<void> {
    for (;;) {
      const next = (await store.leads()) && (await store.claimPatchCheck(now() - PATCH_CHECK_MS, now()));
      if (!next) return;
      const { repository, days } = next;
      try {
        const state = await github.releaseState(repository);
        const latest = latestRelease(state.tags);
        if (!latest) continue;
        const made = await madeAt(repository, latest, (await taggedAs(repository, state.refs.get(latest)!)).at);
        if (made !== null && now() - made < days * DAY) continue;
        // ponytail: a tag-last release of another version still running is not waited for; its tag makes this patch's preflight refuse it, and the next check cuts after it.
        const tag = nextReleases(latest).patch;
        // Lost meanwhile, it is left for the next day's check, as after a stop.
        if (!(await store.leads())) return;
        const cut = await cutRelease(SCHEDULER, { repository, tag, sha: state.head.sha });
        if (!cut.ok) throw new HttpError(cut.status, (await cut.json()) as Record<string, unknown>);
        // Counts only once that tag is the latest release, so a patch that fails is tried again.
        await store.recordPatchCut(repository, tag, now());
      } catch (err) {
        log.warn("Automatic patch release failed", { repository, error: err instanceof HttpError ? err.body.error : err });
      }
    }
  }

  /**
   * Start a dispatch repository's release workflow with the version and commit; the workflow creates the tag when it
   * succeeds. While that version's run is queued or running, cutting it again returns that run and starts nothing.
   */
  async function dispatchRelease(principal: Principal, release: ReleaseFields & { tagUrl: string }, workflow: string, branch: string, rebuild = false): Promise<Response> {
    const { repository, tag, sha } = release;
    const started = await dispatchOnce({
      repository,
      workflow,
      branch,
      tag,
      inputs: rebuild ? { tag, sha, rebuild: "true" } : { tag, sha },
      sha,
      runTag: rebuild ? rebuildRunTag : releaseRunTag,
      // A run still going, or one that succeeded and whose tag is about to show. Only a failure is retried.
      standing: (runs) => runs.find((r) => r.status !== "completed") ?? runs.find((r) => r.conclusion === "success" && (!rebuild || r.headSha === sha)),
      what: "a release workflow",
      again: "Cutting it again",
    });
    // The same release only when it is of the same commit: a version under way from another commit is not this
    // request's, and answering as if it were would report a commit no workflow was given.
    if (started.from !== sha) throw new HttpError(409, { error: `${tag} is already being released from ${started.from.slice(0, 7)}`, fields: { tag: `${tag} is already being released` } });
    if (!started.created) return json({ release: { ...release, run: started.run } });
    await afterRelease(repository);
    log.info("Release workflow started", { repository, tag, sha, workflow, by: who(principal) });
    return json({ release: { ...release, run: started.run } }, 202);
  }

  /**
   * Make a shipped version's TestFlight build public: start the repository's TestFlight Public workflow with its tag.
   * While a run for that tag is queued or running, it is returned and nothing starts; after one finished, it starts again.
   */
  async function makePublic(principal: Principal, { repository, tag }: { repository: string; tag: string }): Promise<Response> {
    if (!(await store.listReleaseRepositories()).some((r) => r.toLowerCase() === repository.toLowerCase())) throw new HttpError(404, { error: `${repository} is not on the Releases page` });
    github.invalidateReads(repository);
    const state = await fromGitHub("the repository's releases", () => github.releaseState(repository));
    const workflow = state.publicWorkflow;
    if (!workflow) throw new HttpError(422, { error: `${repository} has no TestFlight Public workflow (.github/workflows/testflight-public.yml taking a tag)` });
    const unreleased = `${tag} is not a released version of ${repository}`;
    if (!parseVersion(tag) || !state.tags.includes(tag)) throw new HttpError(422, { error: unreleased, fields: { tag: unreleased } });
    const started = await dispatchOnce({
      repository,
      workflow,
      branch: state.defaultBranch,
      tag,
      inputs: { tag },
      sha: state.head.sha,
      runTag: promotionRunTag,
      standing: (runs) => runs.find((r) => r.status !== "completed"),
      what: "the TestFlight Public workflow",
      again: "Making it public again",
    });
    const promotion = { repository, tag, run: started.run };
    if (!started.created) return json({ promotion });
    log.info("TestFlight Public workflow started", { repository, tag, workflow, by: who(principal) });
    return json({ promotion }, 202);
  }

  /**
   * Deploy a commit of the default branch: to staging, its head unless another is named, or from staging to production,
   * what staging runs unless another commit staging deployed is named. Asking again for a commit on its way to staging
   * returns that run. Production takes one promotion at a time, whatever its commit, so asking during one is refused.
   */
  async function deploy(principal: Principal, environment: Environment, { repository, sha: asked }: DeploymentFields): Promise<Response> {
    github.invalidateReads(repository);
    const state = await fromGitHub("the repository's workflows", () => github.releaseState(repository));
    const workflow = environment === "staging" ? state.stagingWorkflow : state.promoteWorkflow;
    const name = DEPLOY_JOBS[environment];
    if (!workflow) throw new HttpError(422, { error: `${repository} has no ${name} workflow (.github/workflows/${environment === "staging" ? STAGING_WORKFLOW : PROMOTE_WORKFLOW} taking a sha)` });
    const staged = environment === "production" && state.stagingWorkflow ? await deploymentRuns(repository, state.stagingWorkflow, state.defaultBranch, "staging") : [];
    const sha = asked ?? (environment === "staging" ? state.head.sha : await deployedCommit(repository, staged, "staging"));
    if (!sha) throw new HttpError(409, { error: `Staging has not deployed any commit of ${repository}` });
    const short = sha.slice(0, 7);
    if (!(await fromGitHub("the commit", () => github.isAncestor(repository, sha, state.head.sha)))) {
      const error = `${short} is not a commit on ${state.defaultBranch}`;
      throw new HttpError(422, { error, fields: { sha: error } });
    }
    if (environment === "production") {
      const onStaging = await Promise.all(staged.filter((r) => deployedRunSha(r, "staging") === sha).map((r) => didDeploy(repository, r, "staging")));
      if (!onStaging.includes(true)) throw new HttpError(409, { error: `Staging has not deployed ${short}. Deploy it there first.` });
      const blocked = await ciBlock(repository, sha, state.defaultBranch);
      if (blocked) throw new HttpError(409, { error: blocked.reason });
    }
    const started = await dispatchOnce({
      repository,
      workflow,
      branch: state.defaultBranch,
      // Any promotion stands in the way of another, so they all go by one name.
      tag: environment === "staging" ? sha : environment,
      label: short,
      inputs: { sha },
      sha,
      // An announced run only records what Vercel deployed, or skips, so it never stands in for a start.
      list: async () => (await deploymentRuns(repository, workflow, state.defaultBranch, environment)).filter((r) => !announced(r)),
      runTag: (r) => (environment === "staging" ? deployedRunSha(r, environment) : deployedRunSha(r, environment) && environment),
      standing: (runs) => runs.find((r) => r.status !== "completed"),
      what: `the ${name} workflow`,
      again: "Asking again",
      onStart: (run, before) => store.followDeployment({ repository, workflow, title: `${name} ${sha}`, runId: run?.id ?? null, afterRun: Math.max(0, ...before.map((r) => r.id)) }, now()),
    });
    if (!started.created && environment === "production") throw new HttpError(409, { error: `A promotion of ${repository} is already queued or running`, run: started.run });
    const deployment = { repository, environment, sha, run: started.run };
    if (!started.created) return json({ deployment });
    await afterRelease(repository);
    log.info(`${name} workflow started`, { repository, sha, workflow, by: who(principal) });
    return json({ deployment }, 202);
  }

  /**
   * Dispatch `workflow` for `tag` unless a run for it stands: returns that run and the commit it is for, or the run just
   * started. Starts take turns per repository, and a start moments ago stands until GitHub lists its run, so a version
   * is never started twice by requests that each looked before the other dispatched. Both are kept in the database, so
   * that holds whichever copies of Pipeline the requests reach, and after a restart.
   */
  async function dispatchOnce(o: {
    repository: string;
    workflow: string;
    branch: string;
    /** What a run is for and asked about by: a version, or a deployment's commit. */
    tag: string;
    /** How messages name it; `tag` when left out. */
    label?: string;
    inputs: Record<string, string>;
    /** The commit this start is for. */
    sha: string;
    /** The workflow's runs, newest first; its dispatches when left out. */
    list?: () => Promise<WorkflowRun[]>;
    /** The version a run of the workflow is for, from its title. */
    runTag: (r: WorkflowRun) => string | null;
    /** Of the tag's runs, newest first, the one that makes starting again unneeded. */
    standing: (runs: WorkflowRun[]) => WorkflowRun | undefined;
    /** For messages: what is being started, and what asking again is. */
    what: string;
    again: string;
    /** Hears a start GitHub accepted or may have: its run when GitHub named one, and the tag's runs listed before it. */
    onStart?: (run: ReleaseRun | null, before: WorkflowRun[]) => Promise<void>;
  }): Promise<{ run: ReleaseRun | null; from: string; created: boolean }> {
    const { repository, workflow, tag, label = tag } = o;
    const id = randomUUID();
    const lost = () => new HttpError(503, { error: `Another start in ${repository} is still under way. Retrying is safe.` });
    // One start at a time per repository: a dispatch has no uniqueness of its own, so two requests that both
    // looked before either dispatched would each start a run.
    for (const giveUpAt = now() + TURN_WAIT_MS; !(await store.takeTurn(id, repository, now())); await Bun.sleep(TURN_LOOK_MS)) {
      if (now() >= giveUpAt) throw lost();
    }
    try {
      return await start();
    } finally {
      await store.endTurn(id, now()).catch((err) => log.error("Ending a start's turn failed, and is tried again", { repository, tag, error: err }));
    }

    async function start() {
      github.invalidateReads(repository);
      const runs = (await (o.list?.() ?? releaseRuns(repository, workflow))).filter((r) => o.runTag(r) === tag);
      const standing = o.standing(runs);
      const fields = { workflow, tag: o.inputs.rebuild ? `rebuild ${tag}` : tag, sha: o.sha, known: runs.map((r) => r.id) };
      const starts = await store.startsOf(repository, fields.workflow, fields.tag);
      const started = starts[0];
      // A run is on the branch's head whatever commit it releases, so the commit is the one Pipeline started it for:
      // the run GitHub named, or, when the newest start's answer was lost, the one that was not listed before it. A run
      // Pipeline did not start is taken to be of its own commit.
      const mine = standing && starts.find((s) => (s.run ? s.run.id === standing.id : s === started && !s.known.includes(standing.id)));
      if (standing) return { run: { id: standing.id, htmlUrl: standing.htmlUrl }, from: mine ? mine.sha : standing.headSha, created: false };
      // GitHub's run list can trail a dispatch it accepted. Until a run it did not list before shows up, the start
      // made moments ago stands; once one has, and finished, asking again is a retry.
      if (started && now() - started.at < RELEASE_START_MS && runs.every((r) => started.known.includes(r.id))) return { run: started.run, from: started.sha, created: false };
      // Saved first, so whatever becomes of this copy, another knows that GitHub may have been asked.
      if (!(await store.saveStart(id, fields, now()))) throw lost();
      const outcome = await github.dispatch({ repository, workflow, ref: o.branch, inputs: o.inputs });
      const failed = `Starting ${o.what} failed`;
      if (outcome.state === "rejected") {
        await store.forgetStart(id);
        log.warn(failed, { repository, tag, error: outcome.error });
        throw new HttpError(409, { error: `GitHub refused ${label}: ${outcome.error}` });
      }
      if (outcome.state === "not_sent" || outcome.state === "rate_limited") {
        // Nothing reached GitHub, or it turned the request away for now: there is no start to remember, and the
        // next request dispatches.
        await store.forgetStart(id);
        log.warn(failed, { repository, tag, error: outcome.error });
        const retryAt = outcome.retryAt ? { retryAt: new Date(outcome.retryAt).toISOString() } : {};
        throw new HttpError(outcome.state === "rate_limited" ? 503 : 502, { error: `Could not start ${label}: ${outcome.error}. Retrying is safe.`, ...retryAt });
      }
      // The start stands for an unknown outcome too: a lost answer or a 5xx can follow a run GitHub did create, and a
      // second dispatch before that run is listed would start the version twice.
      const run: ReleaseRun | null = outcome.runId ? { id: outcome.runId, htmlUrl: outcome.htmlUrl ?? null } : null;
      if (run) await store.saveStartedRun(id, run);
      await o.onStart?.(run, runs);
      if (outcome.state === "unknown") {
        log.warn(`Starting ${o.what} may have failed`, { repository, tag, error: outcome.error });
        throw new HttpError(502, { error: `Could not confirm ${label} started: ${outcome.error}. ${o.again} is safe: a run GitHub did start is found, not started twice.` });
      }
      return { run, from: o.sha, created: true };
    }
  }

  /** Validate a schedule body against the repositories and shortest run interval this caller can use. */
  async function validateBody(req: Request, principal: Principal): Promise<Validation> {
    const body = await readJson(req);
    const repository = await bodyRepository(principal, body);
    const v = validateSchedule(body, () => repository);
    const interval = principal.kind === "token" ? principal.token.limits.minIntervalMinutes : undefined;
    if (v.ok && interval && runsCloserThan(parseCron(v.value.cron), v.value.timezone, now(), interval * MINUTE)) {
      return { ok: false, errors: { cron: `This token's schedules must run at least ${count(interval, "minute")} apart` } };
    }
    return v;
  }

  /** A token's create: its name finds a schedule from an earlier try, so a retry can't leave a duplicate. */
  function createForToken(token: TokenRow, fields: ScheduleFields): Promise<Response> {
    return store.locked(async () => {
      const existing = await store.tokenScheduleNamed(token.id, fields.name);
      if (existing) {
        if (Bun.deepEquals(fieldsOf(existing), fields)) return json({ schedule: await scheduleView(store, existing) });
        throw new HttpError(409, { error: `This token already has a different schedule named ${fields.name}`, scheduleId: existing.id });
      }
      const { maxSchedules } = token.limits;
      if (maxSchedules && (await store.countTokenSchedules(token.id)) >= maxSchedules) {
        throw new HttpError(409, { error: `This token may create at most ${count(maxSchedules, "schedule")}` });
      }
      return json({ schedule: await scheduleView(store, await scheduleOr404(await scheduler.create(fields, token.id))) }, 201);
    });
  }

  // ponytail: two concurrent writes of one new name can both pass this check; the unique index stops the second with a 500, never a duplicate.
  /** Validate a token body against the repositories the GitHub App is installed on. */
  async function validateTokenBody(req: Request, own?: TokenRow) {
    const body = await readJson(req);
    const requested = (body as { repositories?: unknown })?.repositories;
    const installed = new Map<string, string | null>();
    for (const r of Array.isArray(requested) ? requested : []) {
      if (typeof r === "string" && r.trim()) installed.set(r.trim(), await installedRepository(r.trim()));
    }
    const tokens = await store.listTokens();
    const taken = (name: string) => tokens.some((t) => t.name === name && t.id !== own?.id);
    return validateToken(body, taken, (r) => installed.get(r) ?? null, own?.limits);
  }
  let lastTickAt: number | null = null;
  /** Whether this copy was told to stop and is waiting for requests to go elsewhere. */
  let leaving = false;
  /** This version as it stands in the address of its files. */
  const ownVersion = encodeURIComponent(config.version);
  let logDownloads = 0;

  /** Whether the background work was this copy's when it last renewed. */
  let leading: boolean | undefined;

  /** Say that this copy is alive, and find whether the background work is its own. */
  async function renew(): Promise<boolean> {
    const { leads, abandoned } = await store.renew(Math.max(COPY_LIFE_MS, 3 * config.tickSeconds * 1000), now());
    if (abandoned) log.warn("Marked interrupted dispatch attempts unknown", { count: abandoned });
    if (leads !== leading) log.info(leads ? "This copy does the background work" : "Another copy does the background work", { copy: store.copy });
    return (leading = leads);
  }

  await renew();

  let dispatching: Promise<void> | undefined;
  let maintenance: Promise<void> | undefined;
  const ticks = new Set<Promise<void>>();

  function tick(): Promise<void> {
    const ticking = (async () => {
      // For what was not heard of, and first, so that a rate limit another copy met holds here too.
      await publish().catch((err) => log.error("Reading the change log failed", { error: err }));
      try {
        // A copy that can't renew does no background work, and still dispatches what is due.
        const leads = await renew().catch((err) => {
          log.error("Renewing this copy failed", { error: err });
          return false;
        });
        await Promise.all([pass(leads), leads && catchUp()]);
        if (leads) await rereadMarked();
        await saveUsage();
        await store.dropExpired(now());
      } catch (err) {
        // The database is away, and the next tick finds whether it is back.
        log.error("Tick failed", { error: err });
      }
    })();
    ticks.add(ticking);
    void ticking.then(() => ticks.delete(ticking));
    return ticking;
  }

  /** Save the requests to GitHub counted since the last save. Kept for the next one if the database refuses. */
  async function saveUsage(): Promise<void> {
    const rows = github.takeUsage();
    if (!rows.length) return;
    try {
      await store.addUsage(rows, now() - USAGE_HOURS * HOUR);
    } catch (err) {
      github.count(...rows);
      log.error("Saving GitHub usage failed", { error: err });
    }
  }

  /** One dispatch pass and one bounded maintenance pass may run side by side. Every copy dispatches; one does the maintenance. */
  async function pass(leads: boolean): Promise<void> {
    if (dispatching) return;
    try {
      dispatching = scheduler.dispatchDue();
      await dispatching;
      lastTickAt = now();
    } catch (err) {
      log.error("Scheduler tick failed", { error: err });
      return;
    } finally {
      dispatching = undefined;
      await publish();
    }
    if (maintenance || !leads) return;
    try {
      maintenance = scheduler.maintain().then(() => github.countAs("patch", patchStale));
      await maintenance;
    } catch (err) {
      log.error("Scheduler maintenance failed", { error: err });
    } finally {
      maintenance = undefined;
      await publish();
    }
  }

  /** Ends once the ticks under way have, and what deliveries made out of date is read again. */
  async function drain(): Promise<void> {
    await Promise.allSettled(ticks);
    for (const key of settling.keys()) settled(key);
    await checking;
    await saveUsage();
  }

  async function scheduleOr404(scheduleId: number) {
    const s = await store.getSchedule(scheduleId);
    if (!s) throw new HttpError(404, { error: "Schedule not found" });
    return s;
  }

  async function tokenOr404(tokenId: number) {
    const t = await store.getToken(tokenId);
    if (!t) throw new HttpError(404, { error: "Token not found" });
    return t;
  }

  /** The schedule this caller is about to act on, after its permission is known to allow the action at all. */
  async function scheduleFor(principal: Principal, action: Action, scheduleId: number) {
    authorize(principal, action);
    const s = await scheduleOr404(scheduleId);
    authorize(principal, action, s);
    return s;
  }

  /** The attempt this caller is about to act on, judged against its schedule and the repository it dispatched to. */
  async function attemptFor(principal: Principal, attemptId: number) {
    authorize(principal, "attempts");
    const missing = "Attempt not found";
    const attempt = await store.getAttempt(attemptId);
    if (!attempt) throw new HttpError(404, { error: missing });
    authorize(principal, "attempts", await scheduleOr404((await store.getOccurrence(attempt.occurrenceId))!.scheduleId), missing);
    if (principal.kind === "token" && !inRepositories(principal.token, attempt.request.repository)) throw new HttpError(404, { error: missing });
    return attempt;
  }

  const readableSchedules = async (principal: Principal) => {
    const all = await store.listSchedules();
    return principal.kind === "token" ? all.filter((s) => canRead(principal.token, s)) : all;
  };
  const schedulesView = async (rows?: ScheduleRow[]) => scheduleViews(store, rows ?? (await store.listSchedules()));
  /**
   * Dispatch history, newest first, of the given schedules (all of them when undefined), narrowed to a repository
   * and to how the dispatch turned out. An outcome is not a stored column, so that filter looks through the newest
   * `HISTORY_SCAN` dispatches.
   */
  async function historyView(scheduleIds?: number[], limit = HISTORY_LIMIT, filter: { repository?: string; outcome?: Outcome } = {}) {
    const { repository, outcome } = filter;
    if (repository) {
      const inRepository = (await store.listSchedules()).filter((s) => s.repository.toLowerCase() === repository.toLowerCase()).map((s) => s.id);
      scheduleIds = scheduleIds ? scheduleIds.filter((i) => inRepository.includes(i)) : inRepository;
    }
    const views = await occurrenceViews(store, await store.listOccurrences({ scheduleIds, limit: outcome ? HISTORY_SCAN : limit }));
    return outcome ? views.filter((o) => o.outcome === outcome).slice(0, limit) : views;
  }

  /** The filters a history request carries: `schedule` on the page, `scheduleId` in the API, and `repository` and `outcome` in both. */
  async function historyFilter(params: URLSearchParams, scheduleKey: "schedule" | "scheduleId") {
    const scheduleId = Number(params.get(scheduleKey));
    const outcome = params.get("outcome");
    return {
      scheduleId: Number.isSafeInteger(scheduleId) && scheduleId > 0 && (await store.getSchedule(scheduleId)) ? scheduleId : null,
      repository: params.get("repository")?.trim() || undefined,
      outcome: OUTCOMES.find((o) => o === outcome),
    };
  }

  async function releasesView() {
    const { repositories, known } = await store.releasePage(source);
    return { repositories, known: Object.fromEntries(await Promise.all(Object.entries(known).map(async ([r, view]) => [r, await withPatch(view)]))) };
  }

  /** The signed-in pages in navigation order. `data` is what the page shows, so its first paint needs no request. */
  const PAGES: Record<string, { name: string; label: string; icon: string; /** Listed under Settings, not in the sidebar. */ settings?: true; data(url: URL): Promise<object> }> = {
    "/": { name: "schedules", label: "Schedules", icon: "calendar-sync", data: async () => ({ schedules: await schedulesView() }) },
    "/history": {
      name: "history",
      label: "History",
      icon: "history",
      async data(url) {
        const { scheduleId, ...filter } = await historyFilter(url.searchParams, "schedule");
        return { schedules: await schedulesView(), occurrences: await historyView(scheduleId === null ? undefined : [scheduleId], HISTORY_LIMIT, filter) };
      },
    },
    "/runs": { name: "runs", label: "Runs", icon: "activity", data: async (url) => ({ known: await knownRuns(url.searchParams.get("repository")?.trim() ?? "") }) },
    "/releases": { name: "releases", label: "Releases", icon: "tag", data: () => releasesView() },
    "/tokens": { name: "tokens", label: "Tokens", icon: "key-round", settings: true, data: async () => ({ tokens: (await store.listTokens()).map(tokenView) }) },
    "/webhook": { name: "webhook", label: "Webhook", icon: "webhook", settings: true, data: async () => ({ webhook: await webhook(), path: WEBHOOK_PATH }) },
  };

  const SETTINGS_PAGES = () => Object.entries(PAGES).filter(([, p]) => p.settings);

  /** The settings pages as tabs, at the top of each of them. */
  const subnav = (current: string) =>
    `<nav class="subnav" aria-label="Settings">${SETTINGS_PAGES().map(([path, { label }]) => `<a href="${path}"${path === current ? ' aria-current="page"' : ""}>${label}</a>`).join("")}<span class="subnav-session">${VERSION}${SIGN_OUT}</span></nav>`;

  /** The running version, linked to its release notes once it is a release. */
  const VERSION = RELEASE.test(config.version) ? `<a href="https://github.com/MaudeCode/pipeline/releases/tag/v${config.version}">v${config.version}</a>` : `v${escapeHtml(config.version)}`;
  /** Signing out: in the sidebar, and where the navigation is a tab bar, at the end of the Settings tabs. */
  const SIGN_OUT = `<form method="post" action="/logout"><button type="submit" class="icon quiet" aria-label="Sign out" title="Sign out"><svg aria-hidden="true"><use href="#i-log-out"></use></svg></button></form>`;

  /** Folds the sidebar to a rail and back. `reveal.js` owns the state and names the button; both icons are here and the stylesheet shows the one that applies. */
  const SIDE_TOGGLE = `<button type="button" id="side-toggle" class="icon quiet" aria-label="Collapse sidebar" title="Collapse sidebar" aria-expanded="true"><svg class="when-full" aria-hidden="true"><use href="#i-panel-left-close"></use></svg><svg class="when-rail" aria-hidden="true"><use href="#i-panel-left-open"></use></svg></button>`;

  async function reviewBadge() {
    const reviewCount = await store.countAttemptsNeedingReview();
    return { reviewCount, reviewTitle: `${reviewCount} waiting for review` };
  }

  /** The sidebar of every signed-in page. */
  async function header(current: string, session: ReturnType<typeof sessionView>): Promise<string> {
    // A picture comes from the provider; without one, a person's initials, and for the operator token a figure.
    const avatar = session.picture
      ? `<img src="${escapeHtml(session.picture)}" alt="" data-initials="${escapeHtml(initials(session.name))}" />`
      : session.method === "oidc"
        ? escapeHtml(initials(session.name))
        : `<svg aria-hidden="true"><use href="#i-user"></use></svg>`;
    // What is waiting for a person is counted on the page that deals with it.
    const { reviewCount, reviewTitle } = await reviewBadge();
    // The settings pages are one entry, Settings, which opens the first of them and is current on each.
    const settings = SETTINGS_PAGES()[0]![0];
    const entries = Object.entries(PAGES).flatMap(([path, p]): [string, string, string, boolean][] =>
      !p.settings ? [[path, p.label, p.icon, path === current]] : path === settings ? [[path, "Settings", "settings", Boolean(PAGES[current]?.settings)]] : [],
    );
    const links = entries.map(
      // The name is on the link itself, so it survives the narrow widths where the stylesheet hides the label.
      ([path, label, icon, isCurrent]) => `<a href="${path}" aria-label="${label}" title="${label}"${isCurrent ? ' aria-current="page"' : ""}><svg aria-hidden="true"><use href="#i-${icon}"></use></svg><span>${label}</span>${path === "/history" && reviewCount ? `<b class="nav-count" title="${reviewTitle}">${reviewCount}</b>` : ""}</a>`,
    );
    return `<aside class="side"><a class="brand" href="/">${BRAND_ICON}<h1>${TITLE}</h1></a><nav aria-label="Pages">${links.join("")}</nav><div class="session" title="${escapeHtml(session.label)}"><span class="avatar">${avatar}</span><span class="who"><b>${escapeHtml(session.name)}</b><span>${escapeHtml(session.detail)}</span></span>${SIGN_OUT}<span id="version">${VERSION}</span>${SIDE_TOGGLE}</div></aside>`;
  }

  // Only an operator opting into scoped changes receives record identifiers. Other clients keep the numeric event.
  type Stream = { tokenId: number | null; /** `news` is false when nothing changed that a page shows. */ change(scoped: string, news: boolean): void; end(): void };
  const streams = new Set<Stream>();
  /** Whether the server is stopping, so a stream still being let in ends too. */
  let ended = false;
  /** The change log's entry open pages were last told up to. The log outlives this process, and so does what this says. */
  let published = await store.revision();
  const revision = () => `${store.database}:${published}`;
  /** The entry of this database's log a revision names, or null for another's. */
  const entryOf = (revision: string | null) => {
    const [database, entry] = revision?.split(":") ?? [];
    return database === store.database && Number.isSafeInteger(Number(entry)) ? Number(entry) : null;
  };

  /** Telling pages and letting one in take turns, so a page hears of each change once: in what it is let in with, or after. */
  let telling: Promise<unknown> = Promise.resolve();
  function inStep<T>(work: () => Promise<T>): Promise<T> {
    const turn = telling.then(work);
    telling = turn.catch(() => {});
    return turn;
  }

  /**
   * Act on what another copy logged for the others, as if it had happened here. What GitHub was asked about its
   * repository can be out of date, and so is the saved answer it names.
   */
  async function hear({ resource, repository, by }: Change): Promise<void> {
    if (!by || by === store.copy) return;
    if (resource === "limits") await heedLimits();
    if (resource === "installed") github.invalidateInstalled();
    if (!repository) return;
    github.invalidateReads(repository);
    if (resource === WRITTEN) writtenAt.set(repository.toLowerCase(), now());
    const kind = SAVED_KINDS.find((k) => k === resource);
    if (kind) detach(kind, repository);
  }

  /** The log no longer has all that happened, so anything may have. */
  async function missedAll(): Promise<void> {
    github.invalidateReads();
    github.invalidateInstalled();
    detach();
    await heedLimits();
    endTokenStreams();
  }

  /** What of the log pages are told. */
  const forPages = (changes: Change[] | null) => changes && changes.filter((c) => !c.by);

  /**
   * Hear what was logged since this was last done, by any copy, and tell open pages of it. `extra` goes in the log
   * first. With `upTo`, only if that entry has not been heard yet.
   */
  async function publish(extra: Change[] = [], upTo = Infinity): Promise<void> {
    await store.record(extra);
    await inStep(async () => {
      if (published >= upTo) return;
      const newest = await store.revision();
      if (newest === published) return;
      const logged = await store.changesBetween(published, newest);
      if (!logged) await missedAll();
      for (const change of logged ?? []) {
        await hear(change);
        if (change.resource === "tokens" && change.id !== undefined) endTokenStreams(change.id);
      }
      const changes = forPages(logged);
      const review = !changes || changes.some((c) => c.resource === "attempts" || c.resource === "schedules") ? await reviewBadge() : null;
      const webhooks = await webhooksWork();
      const previous = revision();
      published = newest;
      // Without `changes`, the log no longer had them all, and a page reads everything.
      const scoped = JSON.stringify({ previous, revision: revision(), ...(changes && { changes }), webhooks, ...review });
      for (const stream of streams) stream.change(scoped, !changes || changes.length > 0);
    });
  }

  /** The App was added to repositories or left some, so the run list across all of them covers others than it did. */
  async function installedChanged(): Promise<void> {
    github.invalidateInstalled();
    await publish([{ resource: "runs" }, { resource: "installed", by: store.copy }]);
  }

  /** A stream outlives the request that authorized it, so changing a token, or any, ends its streams; a client that reconnects is judged anew. */
  function endTokenStreams(tokenId?: number): void {
    for (const s of streams) if (s.tokenId !== null && (tokenId === undefined || s.tokenId === tokenId)) s.end();
  }

  async function events(req: Request, principal: Principal): Promise<Response> {
    const url = new URL(req.url);
    const scoped = principal.kind === "operator" && url.searchParams.get("scoped") === "1";
    // A browser that reconnects by itself sends the last `id` it got, with the address it first asked for.
    const since = entryOf(req.headers.get("last-event-id") ?? url.searchParams.get("since"));
    let stream: Stream;
    const body = await inStep(async () => {
      const changes = forPages(scoped && since !== null ? await store.changesBetween(since, published) : null);
      const sync = scoped && { revision: revision(), ...(changes && { changes }), webhooks: await webhooksWork(), ...(await reviewBadge()) };
      return new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (text: string) => {
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              stream.end();
            }
          };
          const event = (name: string, data: unknown) => `event: ${name}\n${scoped ? `id: ${revision()}\n` : ""}data: ${data}\n\n`;
          const heartbeat = setInterval(() => send(": ping\n\n"), HEARTBEAT_MS);
          stream = {
            tokenId: principal.kind === "token" ? principal.token.id : null,
            change: (data, news) => {
              if (scoped || news) send(event("change", scoped ? data : published));
            },
            end: () => {
              clearInterval(heartbeat);
              if (!streams.delete(stream)) return;
              try {
                controller.close();
              } catch {
                // Already closed by the client.
              }
            },
          };
          streams.add(stream);
          req.signal.addEventListener("abort", () => stream.end());
          send("retry: 3000\n\n" + (sync ? event("sync", JSON.stringify(sync)) : ""));
          if (ended || req.signal.aborted) stream.end();
        },
        cancel: () => stream.end(),
      });
    });
    // A token changed after it was judged and before its stream was there to end is judged again.
    if (principal.kind === "token") {
      try {
        const again = await auth.authenticate(req);
        if (!again) throw new HttpError(401, { error: "Authentication required" });
        authorize(again, "read");
      } catch (err) {
        stream!.end();
        throw err;
      }
    }
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
  }

  // Deliveries are hints. One worker acts on them: it checks linked runs, keeping at most one follow-up per run, and
  // then reads the saved answers again, one repository at a time. A burst of runs larger than the queue falls back to
  // the normal poll. Marks are stored, so a repository this process never gets to is found by a later tick. A copy that
  // does not do the background work leaves the marked answers to the one that does, and tells pages, which ask for them.
  const pendingRuns = new Map<number, string>();
  /** A repository whose saved answers are to be read again, and what pages are told of then: the changes, each once, and `seen` as in `Change`. */
  type Reread = { repository: string; changes: Map<string, Change>; seen?: string };
  /** `mark` is the newest change's own. */
  type Settling = Reread & { since: number; timer?: ReturnType<typeof setTimeout>; mark?: object };
  /** Repositories still being heard of, each until it goes quiet. */
  const settling = new Map<string, Settling>();
  /** Repositories whose turn it is. */
  const due = new Map<string, Reread>();
  /** Repositories whose last re-read failed, and when a tick may try again: at once after one failure, then each minute. */
  const failing = new Map<string, number>();
  let checking: Promise<void> | undefined;
  const work = () => void (checking ??= Promise.resolve().then(() => github.countAs("webhook", checkDeliveries)));

  async function queueRun(repository: string, runId: number): Promise<void> {
    if (pendingRuns.size >= 100 || pendingRuns.has(runId) || !((await store.openRun(repository, runId)) ?? (await store.openDeployment(repository, runId)))) return;
    pendingRuns.set(runId, repository);
    work();
  }

  /** Something changed in a repository. What is saved of it no longer stands, and is read again once it goes quiet. Give what it returns the revision pages were then told, for `seen`. */
  async function markChanged(repository: string, changes: Change[]): Promise<(seen: string) => void> {
    const kinds = SAVED_KINDS.filter((kind) => changes.some((c) => c.resource === kind));
    for (const kind of kinds) detach(kind, repository);
    await store.markSaved(source, kinds, repository, now());
    const key = repository.toLowerCase();
    const entry: Settling = settling.get(key) ?? { repository, changes: new Map(), since: performance.now() };
    settling.set(key, entry);
    for (const change of changes) entry.changes.set(JSON.stringify(change), change);
    entry.seen = undefined;
    const mark = (entry.mark = {});
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => settled(key), Math.max(0, Math.min(SETTLE_MS, entry.since + SETTLE_LIMIT_MS - performance.now())));
    // Another change that came before then is not in what this one's revision shows.
    return (seen) => void (entry.mark === mark && (entry.seen = seen));
  }

  /** Anything may have changed in a repository. */
  async function markEverything(repository: string): Promise<void> {
    await markChanged(repository, SAVED_KINDS.map((resource) => ({ resource, repository })));
  }

  /** A repository went quiet, or was heard of for long enough. */
  function settled(key: string): void {
    const { timer, repository, changes, seen } = settling.get(key)!;
    clearTimeout(timer);
    settling.delete(key);
    due.set(key, { repository, changes: new Map([...(due.get(key)?.changes ?? []), ...changes]), seen });
    work();
  }

  /** Queue what is still marked: by a process that stopped, or after a re-read that failed. */
  async function rereadMarked(): Promise<void> {
    for (const { repository } of await store.markedAnswers(source)) {
      const key = repository.toLowerCase();
      if (settling.has(key) || due.has(key) || now() < (failing.get(key) ?? 0) || github.limited(repository)) continue;
      due.set(key, { repository, changes: new Map() });
    }
    if (due.size) work();
  }

  async function checkDeliveries(): Promise<void> {
    try {
      while (pendingRuns.size || due.size) {
        await checkPendingRuns();
        const [key, next] = due.entries().next().value ?? [];
        if (!key || !next) continue;
        due.delete(key);
        await reread(key, next);
      }
    } catch (err) {
      log.error("Acting on deliveries failed", { error: err });
    } finally {
      pendingRuns.clear();
      due.clear();
      checking = undefined;
    }
  }

  async function checkPendingRuns(): Promise<void> {
    for (const [id, repository] of pendingRuns) {
      pendingRuns.delete(id);
      const attempt = await store.openRun(repository, id);
      const deployment = attempt ? null : await store.openDeployment(repository, id);
      if (!attempt && !deployment) continue;
      await (attempt ? scheduler.checkRun(attempt) : scheduler.checkDeployment(deployment!));
      await publish();
    }
  }

  /**
   * Read a repository's marked answers again, then tell open pages there is something new to read. Another caller may
   * have read some of them since; pages are told all the same. One that fails stays marked, for a later tick to read and tell of.
   */
  async function reread(key: string, { repository, changes, seen }: Reread): Promise<void> {
    const leads = await store.leads();
    if (leads && github.limited(repository)) return;
    // One the App has left can't be read, and its mark would have it tried for good.
    if (leads && (await github.canonicalRepository(repository).catch(() => repository)) === null) return store.unmark(repository);
    const marked = leads ? (await store.markedAnswers(source)).filter((m) => m.repository.toLowerCase() === key) : [];
    const results = await Promise.allSettled(marked.map((m) => answerAbout(m.kind, m.repository)));
    const failed = marked.filter((_, i) => results[i]!.status === "rejected").map((m): string => m.kind);
    if (failed.length) failing.set(key, failing.has(key) ? now() + MINUTE : now());
    else failing.delete(key);
    const told = [...changes.values()];
    // One marked by an earlier change, which could not be read then, is news too.
    for (const { kind } of marked) if (!told.some((c) => c.resource === kind)) told.push({ resource: kind, repository });
    const readable = told.filter((c) => !failed.includes(c.resource));
    if (readable.length) await publish(readable.map((c) => ({ ...c, ...(seen && { seen }) })));
  }

  const webhook = async () => webhookView(await store.getWebhook());
  /** Whether deliveries can be relied on to tell of every change, so GitHub need not be asked as often. */
  const webhooksWork = async () => webhookWorks(await store.getWebhook());

  /** The events the App sends, as GitHub says now. */
  async function readEvents() {
    const view = webhookEventsView(await github.appEvents());
    await store.recordEveryEvent(view.events.every((e) => e.late === null));
    return view;
  }

  let catching: Promise<void> | undefined;

  /**
   * GitHub sends a delivery once, so one that failed, as each does while Pipeline restarts, is found in GitHub's list
   * of them: when a copy takes on the background work, and then every `DELIVERIES_EVERY_MS` while the webhook is on.
   */
  async function catchUp(): Promise<void> {
    const hook = await store.getWebhook();
    const due = hook && (!hook.caughtUp || !hook.catchUp || Math.abs(now() - hook.catchUp.at) >= DELIVERIES_EVERY_MS);
    // What it finds can be about any repository, so it waits while any is limited.
    if (!due || catching || github.limited()) return;
    try {
      await (catching = github.countAs("webhook", () => findMissed(hook)));
    } catch (err) {
      log.error("Catching up on webhook deliveries failed", { error: err });
    } finally {
      catching = undefined;
      await publish();
    }
  }

  /**
   * Have what the deliveries failed since the last look were about read again. When they can't all be known, that is
   * every repository, once: a list that still can't be read a look later says nothing new.
   */
  async function findMissed({ secret, catchUp: last }: WebhookRow): Promise<void> {
    const found: CatchUp = { at: now(), copy: store.copy, error: null, failed: 0, everything: null, seen: last?.seen ?? null, reachedAt: last?.reachedAt ?? null };
    let missed: string[] | null = null;
    try {
      const { deliveries, newest, reached } = await github.deliveriesSince(found.seen, found.reachedAt === null ? 1 : DELIVERY_PAGES);
      await readEvents();
      const failed = deliveries.filter((d) => !d.received);
      // Read to its end, the list holds all there was since a look no older than what GitHub keeps.
      const gap = reached === "limit" || (reached === "end" && found.at - (found.reachedAt ?? 0) >= DELIVERIES_KEPT_MS);
      if (gap || failed.some((d) => madeStale(d.event, null, null, null).length)) await installedChanged();
      const about = await Promise.all([...new Set(failed.flatMap((d) => d.repositoryId ?? []))].map((id) => github.repositoryById(id)));
      const known = about.filter((r) => r !== null);
      found.failed = failed.length;
      found.everything = found.reachedAt === null ? "first" : gap ? "gap" : known.length < about.length ? "unknown" : null;
      if (!found.everything) missed = known;
      Object.assign(found, { seen: newest, reachedAt: found.at });
    } catch (err) {
      found.error = (err as Error).message;
      log.warn("Catching up on webhook deliveries failed", { error: err });
      if (last?.error) missed = [];
    }
    // Turned off or given a new secret meanwhile, it is a webhook this says nothing of. After a pause another copy may have looked.
    if ((await store.getWebhook())?.secret !== secret || !(await store.leads())) return;
    for (const repository of missed ?? (await store.knownRepositories(source))) await markEverything(repository);
    await store.recordCatchUp(secret, found);
    if (found.failed) log.info("Found failed webhook deliveries", { failed: found.failed, repositories: missed });
  }

  /**
   * A webhook delivery from the GitHub App. A signed one is recorded, and what it makes out of date is read again, so a
   * job starting or a run finishing is on open pages in moments and on the next page to open.
   */
  async function delivery(req: Request): Promise<Response> {
    const hook = await store.getWebhook();
    if (!hook) return json({ error: "The webhook is not set up" }, 404);
    if (Number(req.headers.get("content-length")) > WEBHOOK_LIMIT_BYTES) return json({ error: "Payload too large" }, 413);
    const body = await req.text();
    const expected = Buffer.from(`sha256=${createHmac("sha256", hook.secret).update(body).digest("hex")}`);
    const given = Buffer.from(req.headers.get("x-hub-signature-256") ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      log.warn("Webhook delivery rejected", { reason: "signature", delivery: req.headers.get("x-github-delivery") });
      return json({ error: "Invalid signature" }, 401);
    }
    let payload: Delivery;
    try {
      payload = JSON.parse(body);
    } catch {
      return json({ error: "Payload is not JSON; set the webhook's content type to application/json" }, 400);
    }
    const name = payload?.repository?.full_name;
    const repository = typeof name === "string" ? name : null;
    const event = req.headers.get("x-github-event") ?? "unknown";
    const changes = madeStale(event, repository, payload, repository ? ((await store.savedRelease(source, repository)) as SavedRelease | null) : null);
    let seen: ((revision: string) => void) | undefined;
    if (repository) {
      github.invalidateReads(repository);
      if (changes.length) seen = await markChanged(repository, changes);
      const run = changes.find((c) => c.id)?.id;
      if (run) await queueRun(repository, run);
    }
    // Logged after the marks, so a request that arrives at the revision this makes gets nothing from before them.
    await store.recordDelivery(event, repository, now());
    if (changes.some((c) => c.resource === "installed")) await installedChanged();
    await publish();
    seen?.(revision());
    return new Response(null, { status: 204 });
  }

  async function occurrenceResponse(occurrenceId: number, status = 200): Promise<Response> {
    const o = await store.getOccurrence(occurrenceId);
    if (!o) throw new HttpError(404, { error: "Occurrence not found" });
    return json({ occurrence: (await occurrenceViews(store, [o]))[0] }, status);
  }

  async function api(req: Request, path: string, url: URL, principal: Principal): Promise<Response> {
    const method = req.method;
    const parts = path.split("/").slice(2); // ["schedules", "1", "pause"]
    const [resource, rawId, action] = parts;

    // A second part is an ID, as in schedules/:id, or a word of the route itself, as in releases/public.
    const route = (id: boolean) => `${method} ${parts.map((p, i) => (id && i === 1 ? ":id" : p)).join("/")}`;
    if (principal.kind === "token" && !TOKEN_ROUTES.has(route(true)) && !TOKEN_ROUTES.has(route(false))) {
      throw new HttpError(403, { error: "API tokens cannot use this route" });
    }

    if (resource === "meta" && parts.length === 1 && method === "GET") {
      let repositories: string[] = [];
      let repositoriesError: string | undefined;
      try {
        repositories = await github.installedRepositories();
        if (principal.kind === "token") repositories = repositories.filter((r) => inRepositories(principal.token, r));
      } catch (err) {
        log.warn(REPOSITORIES_UNAVAILABLE, { error: err });
        repositoriesError = REPOSITORIES_UNAVAILABLE;
      }
      return json({
        repositories,
        repositoriesError,
        timeZones: TIME_ZONES,
        catchUpMinutes: CATCH_UP_MS / 60_000,
        session: principal.kind === "token" ? { method: "apiToken", label: `Token ${principal.token.name}` } : sessionView((await auth.identity(req)) ?? { method: "token" }),
        version: config.version,
      });
    }

    if (resource === "events" && parts.length === 1 && method === "GET") {
      authorize(principal, "read");
      return events(req, principal);
    }

    if (resource === "cron-preview" && parts.length === 1 && method === "GET") {
      const { parsed, timezone, errors } = validateTiming(url.searchParams.get("cron"), url.searchParams.get("timezone"));
      if (!parsed || Object.keys(errors).length) return json({ error: "Invalid schedule", fields: errors }, 400);
      const next: string[] = [];
      for (const t of occurrences(parsed, timezone, now(), Number.POSITIVE_INFINITY)) {
        next.push(new Date(t).toISOString());
        if (next.length === 3) break;
      }
      return json({ next });
    }

    if ((resource === "workflows" || resource === "refs") && parts.length === 1 && method === "GET") {
      const installed = await repositoryFor(principal, ["create", "edit"], url);
      if (resource === "refs") return json(await fromGitHub("branches and tags", () => github.listRefs(installed)));
      const { workflows, filtered } = await fromGitHub("workflows", () => github.listWorkflows(installed));
      return json({ workflows: workflows.map((w) => ({ ...w, value: workflowReference(w.file, w.id) })), filtered });
    }

    if (resource === "runs" && parts.length === 1 && method === "GET" && !url.searchParams.get("repository")?.trim()) {
      authorize(principal, "runs");
      return json(await allRuns(principal, limitParam(url, ALL_RUNS_LIMIT, 100), asksFresh(url)));
    }

    if (resource === "runs" && parts.length === 1 && method === "GET") {
      // Only the plain list is saved, since that is what the page opens on.
      if (!["workflow", "branch", "event", "limit"].some((k) => url.searchParams.has(k))) return json(await answerFor(principal, "runs", "runs", url));
      const repository = await repositoryFor(principal, "runs", url);
      const filter = Object.fromEntries(["workflow", "branch", "event"].map((k) => [k, url.searchParams.get(k)?.trim() || undefined]));
      const limit = limitParam(url, RUNS_LIMIT, 100);
      const checkedAt = new Date(now()).toISOString();
      const runs = await fromGitHub("workflow runs", () => github.listRuns(repository, { ...filter, limit }));
      return json({ repository, checkedAt, runs: runs.map((r) => runView(r, repository)) });
    }

    if (resource === "runs" && parts.length === 2 && method === "GET") {
      const repository = await repositoryFor(principal, "runs", url);
      const runId = id(rawId);
      const [run, jobs] = await fromGitHub("the run", () => Promise.all([github.getRun(repository, runId), github.listJobs(repository, runId)]), "Run not found");
      return json({ repository, run: runView(run, repository), jobs: jobs.map(jobView) });
    }

    if (resource === "jobs" && parts.length === 3 && action === "log" && method === "GET") {
      const repository = await repositoryFor(principal, "runs", url);
      const jobId = id(rawId);
      const job = await fromGitHub("the job", () => github.getJob(repository, jobId), "Job not found");
      // GitHub keeps a job's log only once it has finished.
      if (job.status !== "completed") throw new HttpError(409, { error: "The log is available once the job completes" });
      if (logDownloads >= LOG_DOWNLOADS) return json({ error: "Other logs are loading. Try again in a moment." }, 503, { "Retry-After": "5" });
      logDownloads++;
      let read;
      try {
        read = await fromGitHub("the job log", () => github.jobLog(repository, jobId), "Log not found");
      } finally {
        logDownloads--;
      }
      const { text, truncated } = read;
      const head = truncated ? `[The last ${LOG_LIMIT_BYTES / 1024} KB of the log]\n` : "";
      return new Response(head + text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }

    // The Releases page's list. It is not a limit: what a token may release is its permission and repositories. A token
    // with release sees and adds its own repositories; changing the days on the page and taking one off are the operator's.
    if (resource === "release-repositories" && parts.length === 1) {
      if (method === "GET" || method === "POST") authorize(principal, "release");
      else operatorOnly(principal);
      const listed = async () => (await store.listReleaseRepositories()).filter((r) => principal.kind === "operator" || inRepositories(principal.token, r));
      if (method === "GET") return json({ repositories: await listed() });
      if (method === "POST") {
        const body = await readJson(req);
        const installed = await bodyRepository(principal, body);
        // Left out, the automatic patch release stays as it is.
        const days = body && typeof body === "object" && "patchAfterDays" in body ? validatePatchAfterDays(body) : null;
        const fields = { ...(!installed && { repository: "Choose a repository the GitHub App is installed on" }), ...(days && !days.ok && days.errors) };
        if (!installed || (days && !days.ok)) return json({ error: installed ? "Invalid automatic patch release" : "Invalid repository", fields }, 400);
        await store.addReleaseRepository(installed, now());
        if (days) {
          await store.setPatchAfterDays(installed, days.value.patchAfterDays);
          log.info("Automatic patch release set", { repository: installed, days: days.value.patchAfterDays, by: who(principal) });
        }
        return json({ repositories: await listed() }, 201);
      }
      const repository = url.searchParams.get("repository")?.trim() ?? "";
      if (method === "PUT") {
        const v = validatePatchAfterDays(await readJson(req));
        if (!v.ok) return json({ error: "Invalid automatic patch release", fields: v.errors }, 400);
        if (!(await store.setPatchAfterDays(repository, v.value.patchAfterDays))) throw new HttpError(404, { error: "That repository is not on the list" });
        log.info("Automatic patch release set", { repository, days: v.value.patchAfterDays, by: who(principal) });
        return json({ repository, patchAfterDays: v.value.patchAfterDays });
      }
      if (method === "DELETE") {
        // By stored name, so a repository the App was removed from can still be taken off the list.
        if (!(await store.removeReleaseRepository(repository))) throw new HttpError(404, { error: "That repository is not on the list" });
        return json({ repositories: await store.listReleaseRepositories() });
      }
    }

    const rebuild = rawId === "rebuild" && parts.length === 2 && method === "POST";
    if (resource === "releases" && (rebuild || (parts.length === 1 && (method === "GET" || method === "POST")))) {
      // `progress` once asked for part of the view. Pages opened before that ended still send it, and get all of it.
      if (method === "GET") return json(await withPatch(await answerFor(principal, "release", "release", url)));
      authorize(principal, "release");
      const body = await readJson(req);
      const repository = await bodyRepository(principal, body);
      const v = validateRelease(body, () => repository);
      if (!v.ok) return json({ error: "Invalid release", fields: v.errors }, 400);
      return cutRelease(principal, v.value, rebuild);
    }

    if (resource === "releases" && rawId === "public" && parts.length === 2 && method === "POST") {
      authorize(principal, "release");
      const body = await readJson(req);
      const repository = await bodyRepository(principal, body);
      const v = validatePromotion(body, () => repository);
      // A tag that is no version, like one that names no release, is 422; a repository out of reach is 400 as for a cut.
      if (!v.ok) return json({ error: "Invalid release", fields: v.errors }, v.errors.repository ? 400 : 422);
      return makePublic(principal, v.value);
    }

    if (resource === "releases" && (rawId === "staging" || rawId === "promote") && parts.length === 2 && method === "POST") {
      authorize(principal, "release");
      const body = await readJson(req);
      const repository = await bodyRepository(principal, body);
      const v = validateDeployment(body, () => repository);
      if (!v.ok) return json({ error: "Invalid deployment", fields: v.errors }, 400);
      return deploy(principal, rawId === "staging" ? "staging" : "production", v.value);
    }

    if (resource === "schedules" && parts.length === 1) {
      if (method === "GET") {
        authorize(principal, "read");
        return json({ schedules: await schedulesView(await readableSchedules(principal)) });
      }
      if (method === "POST") {
        authorize(principal, "create");
        const v = await validateBody(req, principal);
        if (!v.ok) return json({ error: "Invalid schedule", fields: v.errors }, 400);
        if (principal.kind === "token") return createForToken(principal.token, v.value);
        return json({ schedule: await scheduleView(store, await scheduleOr404(await scheduler.create(v.value, null))) }, 201);
      }
    }

    if (resource === "schedules" && parts.length === 2) {
      const scheduleId = id(rawId);
      if (method === "GET") {
        const s = await scheduleFor(principal, "read", scheduleId);
        const occurrences = await historyView([scheduleId], 50);
        return json({ schedule: await scheduleView(store, s), occurrences });
      }
      if (method === "PUT") {
        const { createdByTokenId } = await scheduleFor(principal, "edit", scheduleId);
        const v = await validateBody(req, principal);
        if (!v.ok) return json({ error: "Invalid schedule", fields: v.errors }, 400);
        const { name } = v.value;
        await store.locked(async () => {
          const other = createdByTokenId === null ? null : await store.tokenScheduleNamed(createdByTokenId, name);
          if (other && other.id !== scheduleId) {
            const error = `The token that created this schedule already has one named ${name}`;
            throw new HttpError(409, { error, fields: { name: error } });
          }
          await scheduler.update(scheduleId, v.value);
        });
        return json({ schedule: await scheduleView(store, await scheduleOr404(scheduleId)) });
      }
      if (method === "DELETE") {
        await scheduleFor(principal, "delete", scheduleId);
        if (!(await scheduler.delete(scheduleId))) throw new HttpError(404, { error: "Schedule not found" });
        return new Response(null, { status: 204 });
      }
    }

    if (resource === "schedules" && parts.length === 3 && method === "POST") {
      const scheduleId = id(rawId);
      if (action === "pause" || action === "resume") {
        await scheduleFor(principal, "pause", scheduleId);
        const done = action === "pause" ? await scheduler.pause(scheduleId) : await scheduler.resume(scheduleId);
        if (!done) throw new HttpError(404, { error: "Schedule not found" });
        return json({ schedule: await scheduleView(store, await scheduleOr404(scheduleId)) });
      }
      if (action === "trigger") {
        await scheduleFor(principal, "trigger", scheduleId);
        const cooldown = principal.kind === "token" ? (principal.token.limits.triggerCooldownMinutes ?? 0) : 0;
        const result = await scheduler.trigger(scheduleId, cooldown * MINUTE);
        if (result === "not_found") throw new HttpError(404, { error: "Schedule not found" });
        if (result === "conflict") throw new HttpError(409, { error: "A manual trigger for this schedule is already in progress" });
        if ("retryAfterMs" in result) {
          return json({ error: `This token may trigger a schedule once every ${count(cooldown, "minute")}` }, 429, { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) });
        }
        return occurrenceResponse(result.occurrenceId, 201);
      }
    }

    if (resource === "occurrences" && parts.length === 1 && method === "GET") {
      const scheduleParam = url.searchParams.get("scheduleId");
      const limit = limitParam(url, HISTORY_LIMIT, 500);
      authorize(principal, "read");
      const requested = scheduleParam ? [id(scheduleParam)] : undefined;
      const { scheduleId: _, ...filter } = await historyFilter(url.searchParams, "scheduleId");
      if (principal.kind === "operator") return json({ occurrences: await historyView(requested, limit, filter) });
      const readable = (await readableSchedules(principal)).map((s) => s.id);
      return json({ occurrences: await historyView(requested?.filter((i) => readable.includes(i)) ?? readable, limit, filter) });
    }

    if (resource === "attempts" && parts.length === 3 && method === "POST") {
      const attempt = await attemptFor(principal, id(rawId));
      if (action === "reconcile") {
        if (attempt.runId !== null || !["unknown", "accepted"].includes(attempt.state)) {
          throw new HttpError(409, { error: "Only unknown or unlinked accepted attempts can be reconciled" });
        }
        await scheduler.reconcile(attempt);
        return occurrenceResponse(attempt.occurrenceId);
      }
      if (action === "resolve") {
        if (attempt.state !== "unknown") throw new HttpError(409, { error: "Only unknown attempts can be resolved" });
        const body = await readJson(req);
        // The attempt may have been resolved or linked while this request waited; then nothing is written.
        const changed = new HttpError(409, { error: "This attempt was resolved by someone else" });
        if (body.outcome === "not_dispatched") {
          if (!(await store.resolveAttempt(attempt.id, now(), null))) throw changed;
        } else if (body.outcome === "dispatched" && Number.isSafeInteger(body.runId) && (body.runId as number) > 0) {
          let run;
          try {
            run = await github.getRun(attempt.request.repository, body.runId as number);
          } catch (err) {
            const status = err instanceof GitHubError && err.status === 404 ? 400 : 502;
            throw new HttpError(status, { error: `Could not read run ${body.runId}: ${(err as Error).message}` });
          }
          await store.locked(async () => {
            if ((await store.linkedRunIds()).has(run.id)) throw new HttpError(409, { error: `Run ${run.id} is already linked to another attempt` });
            if (!(await store.resolveAttempt(attempt.id, now(), { runId: run.id, runUrl: run.url, htmlUrl: run.htmlUrl }))) throw changed;
          });
        } else {
          throw new HttpError(400, { error: 'Send {"outcome":"not_dispatched"} or {"outcome":"dispatched","runId":<id>}' });
        }
        return occurrenceResponse(attempt.occurrenceId);
      }
    }

    if (resource === "webhook" && parts.length === 1 && ["GET", "POST", "DELETE"].includes(method)) {
      operatorOnly(principal);
      // Making a secret replaces the one before; deliveries signed with the old one are refused from then on.
      if (method === "POST") {
        const secret = randomBytes(32).toString("base64url");
        log.addSecret(secret);
        await store.setWebhookSecret(secret, now());
        log.info("Webhook secret made", { by: who(principal) });
      }
      if (method === "DELETE") {
        await store.deleteWebhook();
        log.info("Webhook turned off", { by: who(principal) });
      }
      return json(await webhook(), method === "POST" ? 201 : 200);
    }

    if (resource === "webhook" && rawId === "events" && parts.length === 2 && method === "GET") {
      operatorOnly(principal);
      const events = await fromGitHub("the App's events", readEvents);
      // Someone back from the App's settings may have turned on the last one missing, or turned one off.
      await publish();
      return json(events);
    }

    if (resource === "github-usage" && parts.length === 1 && method === "GET") {
      operatorOnly(principal);
      const hours = limitParam(url, 24, USAGE_HOURS, "hours");
      return json({
        usage: (await store.usageSince(now() - hours * HOUR)).map((row) => ({ ...row, hour: new Date(row.hour).toISOString() })),
        installations: [...github.remaining].map(([installation, { remaining, resetAt }]) => ({ installation, remaining, resetAt: new Date(resetAt).toISOString() })),
      });
    }

    if (resource === "tokens") operatorOnly(principal);

    if (resource === "tokens" && parts.length === 1) {
      if (method === "GET") return json({ tokens: (await store.listTokens()).map(tokenView) });
      if (method === "POST") {
        const v = await validateTokenBody(req);
        if (!v.ok) return json({ error: "Invalid token", fields: v.errors }, 400);
        const { secret, hash } = mintTokenSecret();
        return json({ token: tokenView(await store.insertToken(v.value, hash, now())), secret }, 201);
      }
    }

    if (resource === "tokens" && parts.length === 2) {
      const tokenId = id(rawId);
      if (method === "PUT") {
        const v = await validateTokenBody(req, await tokenOr404(tokenId));
        if (!v.ok) return json({ error: "Invalid token", fields: v.errors }, 400);
        await store.updateToken(tokenId, v.value);
        return json({ token: tokenView(await tokenOr404(tokenId)) });
      }
      if (method === "DELETE") {
        if (!(await store.revokeToken(tokenId, now()))) throw new HttpError(404, { error: "Token not found" });
        return new Response(null, { status: 204 });
      }
    }

    if (resource === "tokens" && parts.length === 3 && action === "regenerate" && method === "POST") {
      const tokenId = id(rawId);
      await tokenOr404(tokenId);
      const { secret, hash } = mintTokenSecret();
      await store.setTokenHash(tokenId, hash);
      return json({ token: tokenView(await tokenOr404(tokenId)), secret });
    }

    throw new HttpError(404, { error: "Not found" });
  }

  async function beginOidc(options: Parameters<Oidc["begin"]>[0] = {}): Promise<Response> {
    try {
      const { location, cookie } = await oidc!.begin(options);
      return new Response(null, { status: 302, headers: { Location: location, "Set-Cookie": cookie, "Cache-Control": "no-store" } });
    } catch (err) {
      if (err instanceof DatabaseUnavailable) throw err;
      const code = (err as { code?: unknown }).code;
      log.warn("OIDC provider unavailable", { error: typeof code === "string" ? code : (err as Error).name });
      const res = await page("login", 502, "Pocket ID is unavailable. Sign in with the operator token.");
      // Ends automatic sign-in here, so the next page shows this choice instead of trying again.
      res.headers.append("Set-Cookie", auth.ssoCookie(false));
      return res;
    }
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path === "/healthz") return json({ status: "ok" });
    if (path === "/readyz") {
      // Null when the database does not answer.
      const backgroundWork = await store.leads().catch(() => null);
      const ready = backgroundWork !== null && !leaving;
      return json(
        { status: leaving ? "stopping" : ready ? "ready" : "not_ready", version: config.version, lastTickAt: lastTickAt && new Date(lastTickAt).toISOString(), backgroundWork },
        ready ? 200 : 503,
      );
    }
    const [, version, file = path] = path.match(VERSIONED) ?? [];
    const type = method === "GET" ? STATIC.get(file) : undefined;
    if (type) {
      // A release never changes, so its versioned files are kept; anything else is checked with the server each time.
      // While an update rolls out, a page of the other version may ask here, and must not keep this one's file as its own.
      const keep = version === undefined ? "no-cache" : version !== ownVersion ? "no-store" : RELEASE.test(config.version) ? "public, max-age=31536000, immutable" : "no-cache";
      return new Response(Bun.file(join(PUBLIC_DIR, file.slice(1))), { headers: { "Content-Type": type, "Cache-Control": keep } });
    }
    // The manual-login URL: both ways to sign in, without starting single sign-on.
    if (method === "GET" && path === "/login") return page("login");
    if (method === "POST" && path === "/login") {
      const form = await req.formData().catch(() => null);
      const token = form?.get("token");
      if (typeof token === "string" && auth.checkToken(token)) {
        log.info("Sign-in", { method: "token", outcome: "accepted" });
        const headers = await auth.startSession({ method: "token" });
        if (oidc) headers.append("Set-Cookie", oidc.clearLoginCookie());
        headers.set("Location", "/");
        return new Response(null, { status: 303, headers });
      }
      log.warn("Sign-in", { method: "token", outcome: "rejected" });
      return page("login", 401, "Invalid token");
    }
    if (method === "GET" && path === "/auth/oidc/login" && oidc) {
      const challenge = url.searchParams.get("native_challenge");
      if (challenge !== null && !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return json({ error: "Invalid sign-in challenge" }, 400);
      return beginOidc({ nativeChallenge: challenge ?? undefined });
    }
    if (method === "POST" && path === "/auth/native/exchange" && oidc) {
      if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return json({ error: "Expected JSON" }, 415);
      const { code, verifier } = await readJson(req);
      const result = await oidc.redeem(code, verifier);
      if (!result) return json({ error: "Sign-in expired or invalid" }, 401);
      const headers = await auth.startSession(result.identity, result.provider);
      headers.set("Cache-Control", "no-store");
      return Response.json({ returnTo: result.returnTo }, { headers });
    }
    if (method === "GET" && path === CALLBACK_PATH && oidc) {
      const result = await oidc.complete(req);
      if (!result.ok) {
        // A silent attempt gets one interactive sign-in; that attempt is never silent, so it cannot lead to another.
        if (result.interactive !== undefined) return beginOidc({ returnTo: result.interactive });
        const res = await page("login", result.status, result.message);
        res.headers.append("Set-Cookie", oidc.clearLoginCookie());
        res.headers.append("Set-Cookie", auth.ssoCookie(false));
        return res;
      }
      if (result.nativeChallenge) {
        return new Response(null, { status: 302, headers: {
          Location: (await oidc.handoff(result, result.nativeChallenge)).href,
          "Cache-Control": "no-store", "Set-Cookie": oidc.clearLoginCookie(),
        } });
      }
      // Finish on a same-site navigation after the provider's callback.
      const headers = await auth.startSession(result.identity, result.provider);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.append("Set-Cookie", oidc.clearLoginCookie());
      return new Response(signedInDocument(result.returnTo), { status: 200, headers });
    }
    if (method === "POST" && path === "/logout") {
      const headers = await auth.endSession(req);
      if (oidc) headers.append("Set-Cookie", oidc.clearLoginCookie());
      headers.set("Location", "/");
      return new Response(null, { status: 303, headers });
    }
    if (method === "POST" && path === WEBHOOK_PATH) return github.countAs("webhook", () => delivery(req));
    const signedInPage = method === "GET" ? PAGES[path] : undefined;
    if (signedInPage) {
      // An API token can't load a page, only the operator can.
      if ((await auth.authenticate(req))?.kind !== "operator") {
        // Single sign-on starts by itself unless this browser chose manual login; the phone app signs in natively.
        if (oidc && auth.signInChoice(req) !== "manual" && !req.headers.get("user-agent")?.includes("SchedulerDuo/")) return beginOidc({ silent: true, returnTo: url.pathname + url.search });
        return page("login");
      }
      const identity = (await auth.identity(req)) ?? { method: "token" };
      const firstView = { session: sessionView(identity), version: config.version, revision: revision(), page: signedInPage.name, ...(await signedInPage.data(url)) };
      const res = await page(signedInPage.name, 200, undefined, firstView, await header(path, firstView.session));
      // Existing OIDC sessions acquire the recovery hint without another sign-in after an upgrade.
      if (identity.method === "oidc" && auth.signInChoice(req) !== "sso") res.headers.append("Set-Cookie", auth.ssoCookie(true));
      return res;
    }
    if (path === "/mcp") {
      const principal = await auth.authenticate(req);
      if (!principal || (principal.kind === "operator" && principal.via === "session")) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      // The only callers in scope are command-line agents, which send no Origin; browsers have no reason to reach this.
      if (req.headers.has("origin")) return json({ error: "Requests with an Origin header are not allowed" }, 403);
      return mcp(req);
    }
    if (path.startsWith("/api/")) {
      // What another copy heard of before this request holds for its answer, however late the news of it is.
      if (method === "GET" && !store.alone) await publish();
      const principal = await auth.authenticate(req);
      if (!principal) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      // Browsers cannot send a cross-site JSON request without a CORS preflight, which this server never grants.
      if (principal.kind === "operator" && principal.via === "session" && method !== "GET" && !req.headers.get("content-type")?.startsWith("application/json")) {
        return json({ error: "Content-Type must be application/json" }, 415);
      }
      return github.countAs(principal.kind === "operator" && principal.via === "session" ? "page" : "api", () => api(req, path, url, principal));
    }
    return json({ error: "Not found" }, 404);
  }

  /**
   * Render a page: its fragment from `public/pages` inside the one layout. `error` must be fixed server text, never
   * request data. `data` is embedded as inert JSON, and `top` is the sidebar of a signed-in page.
   */
  async function page(name: string, status = 200, error?: string, data?: unknown, top = ""): Promise<Response> {
    const [layout, fragment, icons] = await Promise.all([template("layout.html"), template(`pages/${name}.html`), template("icons.svg")]);
    const [path, signedIn] = Object.entries(PAGES).find(([, p]) => p.name === name) ?? [];
    // Linked under the version, so a release's script, what it imports and the stylesheet are downloaded once.
    const versioned = `/v/${ownVersion}`;
    const parts: Record<string, string> = {
      title: signedIn ? (signedIn.name === "schedules" ? TITLE : `${signedIn.label} · ${TITLE}`) : `Sign in · ${TITLE}`,
      script: signedIn ? `<script type="module" src="${versioned}/${name}.js"></script>` : "",
      body: signedIn ? "" : ' class="login-page"',
      // Icons are part of the page, so they are there at its first paint. The prefix keeps their names apart from element IDs.
      sprite: icons.replace("<svg ", '<svg class="sprite" aria-hidden="true" ').replaceAll('<symbol id="', '<symbol id="i-'),
      header: top,
      subnav: signedIn?.settings && path ? subnav(path) : "",
      brand: BRAND_ICON,
      page: fragment.replaceAll('href="/icons.svg#', 'href="#i-'),
      // "<" is escaped so no stored text (a schedule name) can close the script element.
      data: data ? `<script id="first-view" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` : "",
      error: error ? `<p class="error" role="alert">${error}</p>` : "",
      oidc: oidc ? OIDC_SIGN_IN : "",
    };
    // One pass, with a function, so text put in (a name with "$&" in it) is never read as a pattern, and nothing put in is itself filled in.
    const fill = (html: string) => html.replace(/<!--([a-z]+)-->/g, (marker, key: string) => parts[key] ?? marker);
    const html = fill(layout.replace("<!--page-->", () => fill(parts.page!))).replace('href="/style.css"', `href="${versioned}/style.css"`);
    return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "X-Scheduler-Page": name } });
  }

  /**
   * `route` with its errors turned into responses, then open pages told of any write. MCP tools come through
   * here but not `fetch`, so they log no request line of their own. They need the `publish` here: a legacy
   * MCP client's response is a stream that `fetch` gets back before the tool has run.
   */
  async function respond(req: Request): Promise<Response> {
    let res: Response;
    try {
      res = await route(req);
    } catch (err) {
      const signedInPage = req.method === "GET" && PAGES[new URL(req.url).pathname];
      if (err instanceof ProviderUnavailable) err = new HttpError(503, { error: err.message });
      if (err instanceof HttpError && err.status === 503 && signedInPage) {
        res = await page("login", 503, "Pocket ID verification is temporarily unavailable. Try again or sign in with the operator token.");
      } else if (err instanceof HttpError) res = json(err.body, err.status);
      else if (err instanceof DatabaseUnavailable) {
        log.error("Request failed", { method: req.method, path: new URL(req.url).pathname, error: err, reason: err.reason });
        res = signedInPage ? await page("login", 503, `${err.message}. Try again in a moment.`) : json({ error: err.message }, 503);
      } else {
        log.error("Request failed", { method: req.method, path: new URL(req.url).pathname, error: err });
        res = json({ error: "Internal error" }, 500);
      }
    }
    // What was done stands, and the log keeps what pages are to be told until they can be.
    if (req.method !== "GET") await publish().catch((err) => log.error("Telling open pages failed", { error: err }));
    return res;
  }
  const mcp = createMcp(respond, config.version, log, TOKEN_ROUTES);
  await store.listen((revision) => void publish([], revision).catch((err) => log.error("Reading the change log failed", { error: err })));
  await publish();

  async function fetch(req: Request): Promise<Response> {
    const started = performance.now();
    const path = new URL(req.url).pathname;
    const arrivedAt = revision();
    const res = await respond(req);
    // Anything a signed-in browser asks for keeps its session going: a page, or the requests an open page makes.
    // Not when this response already sets the session (signing in or out), which must stand.
    if (!STATIC.has(path.match(VERSIONED)?.[2] ?? path) && !res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))) {
      const renewed = await auth.renewSession(req).catch((err) => {
        if (!(err instanceof DatabaseUnavailable)) throw err;
        return null; // The next request renews it.
      });
      if (renewed) res.headers.append("Set-Cookie", renewed);
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    res.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    // The answer is at least this new, so a page can tell whether it has seen what the event stream announces.
    if (req.method === "GET" && path.startsWith("/api/") && res.status !== 401) res.headers.set("X-Scheduler-Revision", arrivedAt);
    if (path !== "/healthz" && path !== "/readyz") {
      log.info("request", { method: req.method, path, status: res.status, ms: Math.round(performance.now() - started) });
    }
    return res;
  }

  return {
    fetch,
    tick,
    /** From here on `/readyz` says that this copy is stopping, while everything else is answered as before. */
    leave: () => void (leaving = true),
    drain,
    store,
    /** What saved answers are kept under: the GitHub they came from. */
    source,
    /** Ends open event streams, whose clients reconnect. `stopping` ends those let in later too, which would keep the server from stopping. */
    endStreams: (stopping = false) => {
      ended = stopping;
      for (const s of [...streams]) s.end();
    },
    close() {
      for (const { timer } of settling.values()) clearTimeout(timer);
      return store.close();
    },
  };
}
