import { createHash, generateKeyPairSync, randomBytes, verify, type KeyObject } from "node:crypto";

/** Injected response for the next dispatch (or token) request. */
export type Fault =
  | { kind: "status"; status: number; body?: unknown; headers?: Record<string, string> }
  | { kind: "hang" }
  | { kind: "create-then-hang" }
  | { kind: "create-then-status"; status: number };

export type FakeRun = {
  id: number;
  repository: string;
  workflow: string;
  /** What started it; workflow_dispatch when left out. */
  event?: string;
  ref: string;
  /** The commit it runs on; made up from its ID when left out. */
  sha?: string;
  inputs: Record<string, unknown>;
  status: string;
  conclusion: string | null;
  createdAt: number;
  /** A deployment that had no credentials: it succeeds with its deploying job skipped. */
  undeployed?: boolean;
  /** Which attempt this is; the first when left out. */
  attempt?: number;
  /** Its jobs are still listed as running, as GitHub's job list can trail a run that finished. */
  jobsTrail?: boolean;
  /** Individual GET results in order. A null slot uses the current run. */
  reads?: (Extract<Fault, { kind: "status" }> | null)[];
};

/** One delivery of the App's webhook, answered with `status`. */
export type FakeDelivery = { guid: string; event: string; repository: string | null; status: number; at: number };
/** How long GitHub's list of deliveries holds one. */
const DELIVERIES_KEPT_MS = 3 * 24 * 60 * 60_000;

/** `repositories` is absent for a token covering every repository of its installation. */
type IssuedToken = { installation: number; repositories?: string[]; permissions: Record<string, string>; expiresAt: number };

/**
 * The repositories of the demo world, across two owners. `FakeGitHub.demo()` fills them in so every state the UI
 * shows exists somewhere: see `seedDemo`.
 */
export const DEMO_REPOSITORIES = ["example-org/api", "example-org/web", "example-org/mobile", "acme-labs/site", "acme-labs/docs", "acme-labs/cli", "example-org/worker"];
/** The read a release view takes a repository's version tags from. */
export const tagList = (repository: string) => `/repos/${repository}/git/matching-refs/tags/v`;
/** A workflow as the Actions API lists it. `content` is the file in `.github/workflows`; absent for dynamic workflows. */
export type FakeWorkflow = { name: string; path: string; state?: string; content?: string };
export type FakeRefs = { defaultBranch: string; branches: string[]; tags: string[] };

const DEMO_WORKFLOWS: FakeWorkflow[] = [
  { name: "Nightly", path: ".github/workflows/nightly.yml", content: "on:\n  workflow_dispatch:\n  schedule:\n    - cron: '0 3 * * *'\n" },
  { name: "Release", path: ".github/workflows/release.yml", content: "on: [push, workflow_dispatch]\n" },
  { name: "CI", path: ".github/workflows/ci.yml", content: "on: push\n" },
];
/** A release workflow by the tag-last contract (RELEASES.md in MaudeCode/.github): dispatched with the version and commit, it tags last. */
export const TAG_LAST_RELEASE: FakeWorkflow = {
  name: "Release",
  path: ".github/workflows/release.yml",
  content: "name: Release\nrun-name: Release ${{ inputs.tag }}\non:\n  workflow_dispatch:\n    inputs:\n      tag: { required: true, type: string }\n      sha: { required: true, type: string }\n",
};
export const REBUILD_RELEASE: FakeWorkflow = {
  ...TAG_LAST_RELEASE,
  content: TAG_LAST_RELEASE.content!.replace("run-name: Release", "run-name: ${{ inputs.rebuild && 'Rebuild' || 'Release' }}") +
    "      rebuild: { type: boolean, default: false }\n",
};
/** The workflow that makes a shipped TestFlight build public, by the same contract: dispatched with the version's tag. */
export const TESTFLIGHT_PUBLIC: FakeWorkflow = {
  name: "TestFlight Public",
  path: ".github/workflows/testflight-public.yml",
  content: "name: TestFlight Public\nrun-name: TestFlight Public ${{ inputs.tag }}\non:\n  workflow_dispatch:\n    inputs:\n      tag: { required: true, type: string }\n",
};

const deploys = (name: string, file: string, runName: string, automatic: string): FakeWorkflow => ({
  name,
  path: `.github/workflows/${file}`,
  content: `name: ${name}\nrun-name: ${name} \${{ ${runName} }}\non:\n${automatic}  workflow_dispatch:\n    inputs:\n      sha: { required: true, type: string }\n`,
});
/** The hosted deployment workflows, by the same contract: staging deploys each commit CI passes on, production only when dispatched. */
export const DEPLOY_STAGING = deploys("Deploy Staging", "deploy-staging.yml", "inputs.sha || github.event.workflow_run.head_sha", "  workflow_run: { workflows: [CI], types: [completed], branches: [main] }\n");
/** The staging workflow of a site Vercel deploys from Git: Vercel announces each deployment, and the run records it. */
export const RECORD_STAGING = deploys("Deploy Staging", "deploy-staging.yml", "inputs.sha || github.event.client_payload.git.sha", "  repository_dispatch: { types: [vercel.deployment.success] }\n");
export const PROMOTE_PRODUCTION = deploys("Promote Production", "promote-production.yml", "inputs.sha", "");

/**
 * Local stand-in for the GitHub REST endpoints the scheduler uses: App installation tokens,
 * workflow dispatch (2026-03-10 response shape), and workflow run reads. Used by tests and
 * by FAKE_GITHUB=1 demo mode. Never contacts GitHub.
 */
export class FakeGitHub {
  readonly appId = "12345";
  readonly privateKeyPem: string;
  private publicKey: KeyObject;
  private server!: ReturnType<typeof Bun.serve>;
  /** As long as GitHub's own run numbers are now, so a layout that holds here holds there. */
  private nextRunId = 43_800_000_001;
  private tokens = new Map<string, IssuedToken>();
  private hanging: Array<() => void> = [];

  readonly runs: FakeRun[] = [];
  /** Every dispatch request received, including ones answered with a fault. */
  readonly dispatchRequests: Array<{ repository: string; workflow: string; ref: string; inputs: Record<string, unknown> }> = [];
  readonly tokenRequests: Array<{ installation: number; repositories?: string[]; permissions: Record<string, string> }> = [];
  /** Repositories per page of /installation/repositories, at most the requested per_page. */
  pageSize = 100;
  private installationIds = new Map<string, number>();
  private suspended = new Set<number>();
  private installed: string[] = [];
  private repositoryIds = new Map<string, number>();
  private workflows = new Map<string, (FakeWorkflow & { id: number; state: string })[]>();
  private refs = new Map<string, FakeRefs>();
  private nextWorkflowId = 7_000_001;
  /** Whether the installation was granted Contents: read; without it GitHub refuses contents tokens. */
  contentsGranted = true;
  /** How long every answer takes, to behave like the real API over a network. */
  latencyMs = 0;
  /** Refuse requests above this concurrency with GitHub's secondary-limit response. */
  concurrencyLimit = Infinity;
  private activeRequests = 0;
  /** While true, log downloads hang until the client gives up. */
  holdLogs = false;
  /** Delay a captured response independently of later requests, for out-of-order delivery. */
  holdNext(path: string) {
    const captured = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    this.held.set(path, { captured: captured.resolve, resume: resume.promise });
    return { captured: captured.promise, release: resume.resolve };
  }
  private held = new Map<string, { captured(): void; resume: Promise<void> }>();
  /** Whether it was granted Contents: write as well, which creating tags needs. */
  contentsWriteGranted = true;
  /** When set, creating a tag ref is refused with this message, as a tag ruleset would. */
  refuseRefs: string | null = null;
  /** Paths whose every read is refused, as when a repository's access has been narrowed, until taken out again. */
  readonly refusedReads = new Set<string>();
  /** How long a tag just created stays out of the tag list, as GitHub's list can trail a new ref. */
  tagListLagMs = 0;
  /** How long a run just dispatched stays out of the run lists, as GitHub's lists can trail a dispatch it accepted. */
  runListLagMs = 0;
  private runListedAt = new Map<number, number>();
  private tagListedAt = new Map<string, number>();
  /** Default-branch commits per repository, oldest first. */
  private history = new Map<string, { sha: string; message: string; date: number }[]>();
  /** Tag refs per repository: tag name to the object it points at, a commit or an annotated tag. */
  private tagRefs = new Map<string, Map<string, { sha: string; type: "commit" | "tag" }>>();
  /** Annotated tag objects by SHA. */
  private tagObjects = new Map<string, { tag: string; commit: string; message: string; at: number; tagger?: { name: string; email: string; date: string } }>();
  /** A job's log text by job ID, in place of the generated one. */
  readonly jobLogs = new Map<number, string>();
  /** Every request received, as "METHOD /path", in order. */
  readonly requests: string[] = [];
  /** Data transferred by each repository JSON read GitHub answered, including empty 304 responses. */
  readonly transfers: { path: string; status: number; bytes: number }[] = [];
  /** Blob SHAs read through /git/blobs, in order. */
  get blobRequests(): string[] {
    return this.requests.flatMap((r) => r.match(/\/git\/blobs\/([0-9a-f]+)$/)?.slice(1) ?? []);
  }
  readonly faults: { app: Fault[]; deliveries: Fault[]; dispatch: Fault[]; token: Fault[]; repositories: Fault[] } = { app: [], deliveries: [], dispatch: [], token: [], repositories: [] };
  /** The webhook events the App is subscribed to. */
  appEvents = ["workflow_run", "workflow_job", "push", "create", "delete"];
  /** When someone turns the rest on in the App's settings. */
  allEventsAt = Infinity;
  /** What the App's webhook sent, oldest first. Nothing is sent by this: `addDelivery` only lists it. */
  readonly deliveries: FakeDelivery[] = [];
  tokenTtlMs = 60 * 60_000;

  constructor(
    repositories: string[],
    readonly now: () => number = Date.now,
    /** Demo mode: runs report in_progress, then completed/success after this long. */
    private autoCompleteMs?: number,
  ) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    this.publicKey = publicKey;
    for (const r of repositories) this.install(r);
    if (autoCompleteMs !== undefined) this.seedDemo();
  }

  /**
   * A fake GitHub holding the demo world, for `bun run dev`, the demo and the browser check. Runs it is asked to
   * start move to in progress after five seconds and succeed after a minute.
   */
  static demo(now: () => number = Date.now): FakeGitHub {
    const fake = FakeGitHub.start(DEMO_REPOSITORIES, now, 60_000);
    // Reachable from any machine looking at the demo, unlike this process's own port. The pages there do not exist.
    fake.htmlBase = "https://github.com";
    // A tag just cut is missing from the tag list for a moment, as it can be on GitHub, so every page that follows
    // a cut is seen waiting through it.
    fake.tagListLagMs = 3000;
    // The same for a run just dispatched: the run lists catch up a moment after GitHub accepts the dispatch.
    fake.runListLagMs = 3000;
    // The App was set up before Pipeline acted on pushes and tags, so the Webhook page has events to ask for.
    fake.appEvents = ["workflow_run", "workflow_job"];
    // Turned on in the App's settings five minutes in, which has webhooks working.
    fake.allEventsAt = now() + 5 * 60_000;
    return fake;
  }

  /**
   * The demo world. Every repository has the three workflows and a `main` branch, and between them they show
   * each state the UI has to draw:
   * - `example-org/api`: released (v1.3.0, v1.4.0, whose release run passed), two commits unreleased, one of them a
   *   feature, so a minor is suggested; a failed CI run with a long log, and a passed nightly. v1.4.0 was made public
   *   on TestFlight.
   * - `example-org/web`: v2.0.0 is being released right now (its run is in progress for the next 40 seconds).
   * - `example-org/mobile`: its last release run failed, and one commit is unreleased. Making v0.8.0 public on
   *   TestFlight failed, so it is offered again.
   *   It is hosted too: production runs what staging last deployed, and deploying the commit after it to staging failed.
   * - `acme-labs/site`: commits but no release yet, and a run on a branch with a very long name. It deploys without
   *   releases: staging runs its head, and production the commit before, so there is one to promote.
   * Commits follow Conventional Commits, and each release is dated when its run was, by its tagged commit.
   * - `acme-labs/docs`: a comparison beyond the 250-commit limit, and no runs.
   * - `acme-labs/cli`: releases tag last, by dispatching its release workflow; v0.4.0 shipped, and the run for v0.5.0
   *   failed, so v0.5.0 is offered again. A commit has landed since, so two are unreleased and the failed one's is not the head.
   *   v0.4.0 has not been made public on TestFlight yet.
   *   Vercel deploys its website to staging from Git: staging runs the head, whose CI failed, so it is not offered to production.
   * - `example-org/worker`: v2.3.1 shipped an hour ago, but GitHub refuses to list its tags, so its releases can't be
   *   read again and the page is left with the v2.3.0 `seedDemo` in `src/demo.ts` saved before that. Its runs are read as usual.
   * The App's webhook sent a delivery every 20 minutes for the last two days, more than one page of them. The one about
   * `example-org/web` five minutes ago failed.
   */
  private seedDemo(): void {
    const [api, web, mobile, site, docs, cli, worker] = DEMO_REPOSITORIES as [string, string, string, string, string, string, string];
    const ago = (minutes: number) => this.now() - minutes * 60_000;
    const done = (repository: string, workflow: string, event: string, ref: string, conclusion: string, minutes: number) =>
      this.addRun({ repository, workflow, event, ref, status: "completed", conclusion, createdAt: ago(minutes) });
    const madePublic = (repository: string, tag: string, conclusion: string, minutes: number) =>
      this.addRun({ repository, workflow: "testflight-public.yml", ref: "main", inputs: { tag }, status: "completed", conclusion, createdAt: ago(minutes) });
    const deployed = (repository: string, workflow: string, sha: string, conclusion: string, minutes: number) =>
      this.addRun({ repository, workflow, event: workflow === "deploy-staging.yml" ? "workflow_run" : "workflow_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion, createdAt: ago(minutes) });
    for (const r of DEMO_REPOSITORIES) {
      this.setWorkflows(r, DEMO_WORKFLOWS);
      this.setRefs(r, { defaultBranch: "main", branches: ["main", "develop"], tags: [] });
    }

    /** The head so far was committed `minutes` ago, so a release tagged there is that old. */
    const headAt = (repository: string, minutes: number) => (this.head(repository).date = ago(minutes));
    this.setRefs(docs, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    for (let i = 1; i <= 251; i++) this.commit(docs, `docs: revise chapter ${i}`);

    headAt(api, 2 * 24 * 60);
    this.setRefs(api, { defaultBranch: "main", branches: ["main", "develop"], tags: ["v1.3.0", "v1.4.0"] });
    done(api, "release.yml", "push", "v1.4.0", "success", 2 * 24 * 60);
    this.setWorkflows(api, [...DEMO_WORKFLOWS, TESTFLIGHT_PUBLIC]);
    madePublic(api, "v1.4.0", "success", 24 * 60);
    this.commit(api, "feat: show the next run in the schedule list", ago(20 * 60));
    this.commit(api, "fix: keep the history filter on narrow screens", ago(3 * 60));
    done(api, "nightly.yml", "schedule", "main", "success", 20 * 60);
    const failed = done(api, "ci.yml", "push", "main", "failure", 60);
    const line = (i: number) => `2026-01-01T12:00:${String(i % 60).padStart(2, "0")}.0000000Z line ${i} of a build log that is wider than any phone screen`;
    this.jobLogs.set(failed.id * 10 + 1, `${Array.from({ length: 200 }, (_, i) => line(i)).join("\n")}\nError: tests failed\n`);

    this.setRefs(web, { defaultBranch: "main", branches: ["main"], tags: ["v1.9.0", "v2.0.0"] });
    this.addRun({ repository: web, workflow: "release.yml", event: "push", ref: "v2.0.0", status: "in_progress", conclusion: null, createdAt: this.now() - 20_000 });
    done(web, "ci.yml", "push", "main", "success", 30);
    this.setWorkflows(web, [...DEMO_WORKFLOWS, DEPLOY_STAGING, PROMOTE_PRODUCTION]);
    const live = this.head(web).sha;
    deployed(web, "deploy-staging.yml", live, "success", 6 * 60);
    deployed(web, "promote-production.yml", live, "success", 5 * 60);
    deployed(web, "deploy-staging.yml", this.commit(web, "fix: load the dashboard fonts once", ago(28)), "failure", 26);

    headAt(mobile, 5 * 24 * 60);
    this.setRefs(mobile, { defaultBranch: "main", branches: ["main"], tags: ["v0.8.0"] });
    done(mobile, "release.yml", "push", "v0.8.0", "failure", 5 * 24 * 60);
    this.setWorkflows(mobile, [...DEMO_WORKFLOWS, TESTFLIGHT_PUBLIC]);
    madePublic(mobile, "v0.8.0", "failure", 4 * 24 * 60);
    this.commit(mobile, "chore: bump the base image", ago(26 * 60));

    const pricing = this.commit(site, "feat: add the pricing page", ago(4 * 60));
    const hero = this.commit(site, "fix: tighten the hero copy", ago(3 * 60));
    this.setWorkflows(site, [...DEMO_WORKFLOWS, DEPLOY_STAGING, PROMOTE_PRODUCTION]);
    deployed(site, "deploy-staging.yml", pricing, "success", 3 * 60 + 50);
    deployed(site, "promote-production.yml", pricing, "success", 3 * 60 + 30);
    deployed(site, "deploy-staging.yml", hero, "success", 2 * 60 + 50);
    this.ranCi(site, hero, "success", ago(2 * 60 + 55));
    // Open retry-demo, refresh and retry to see a temporary read failure without dispatching.
    const retry = done(site, "ci.yml", "push", "retry-demo", "failure", 24 * 60);
    retry.reads = [null, this.runUnavailable()];
    done(site, "ci.yml", "push", "main", "success", 3 * 60);
    // A branch name longer than a list row, as dependency bots make them.
    done(site, "ci.yml", "pull_request", "fast-update/ghcr.io-example-org-pipeline-1.x", "success", 25);

    this.setWorkflows(cli, [DEMO_WORKFLOWS[0]!, REBUILD_RELEASE, DEMO_WORKFLOWS[2]!, TESTFLIGHT_PUBLIC, RECORD_STAGING, PROMOTE_PRODUCTION]);
    headAt(cli, 3 * 24 * 60);
    this.setRefs(cli, { defaultBranch: "main", branches: ["main"], tags: ["v0.4.0"] });
    const release = (tag: string, conclusion: string, minutes: number) =>
      this.addRun({ repository: cli, workflow: "release.yml", ref: "main", inputs: { tag, sha: this.head(cli).sha }, status: "completed", conclusion, createdAt: ago(minutes) });
    release("v0.4.0", "success", 3 * 24 * 60);
    this.commit(cli, "feat: add the --json flag", ago(2 * 60));
    release("v0.5.0", "failure", 90);
    // The branch has moved since that attempt, so its commit is no longer the head.
    const broken = this.commit(cli, "fix: print the version with --version", ago(45));
    this.ranCi(cli, broken, "failure", ago(42));
    const announced = (sha: string, conclusion: string, minutes: number) =>
      this.addRun({ repository: cli, workflow: "deploy-staging.yml", event: "repository_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion, createdAt: ago(minutes) });
    announced(broken, "success", 43);
    // Vercel announces the repository's other deployments too, and their runs skip every job.
    announced(broken, "skipped", 41);
    done(cli, "ci.yml", "push", "main", "success", 100);

    headAt(worker, 60);
    this.setRefs(worker, { defaultBranch: "main", branches: ["main"], tags: ["v2.3.0", "v2.3.1"] });
    done(worker, "release.yml", "push", "v2.3.0", "success", 6 * 24 * 60);
    done(worker, "release.yml", "push", "v2.3.1", "success", 60);
    this.refusedReads.add(tagList(worker));

    for (let i = 144; i > 0; i--) this.addDelivery("workflow_run", DEMO_REPOSITORIES[i % 3]!, 204, ago(i * 20));
    this.addDelivery("workflow_run", web, 502, ago(5));
    this.addDelivery("workflow_job", web, 204, this.now() - 20_000);
  }

  /** List a delivery, answered with `status`: 204 as Pipeline does, or 502 as a proxy does while it restarts. */
  addDelivery(event: string, repository: string | null, status = 204, at = this.now()): FakeDelivery {
    const delivery = { guid: crypto.randomUUID(), event, repository, status, at };
    this.deliveries.push(delivery);
    return delivery;
  }

  /** The ID GitHub lists a repository under. One it no longer lists keeps its own. */
  private repositoryId(repository: string): number {
    if (!this.repositoryIds.has(repository)) this.repositoryIds.set(repository, 500_001 + this.repositoryIds.size);
    return this.repositoryIds.get(repository)!;
  }

  setWorkflows(repository: string, workflows: FakeWorkflow[]): void {
    this.workflows.set(
      repository,
      workflows.map((w) => ({ id: this.nextWorkflowId++, state: "active", ...w })),
    );
  }

  /** Branches, and tags created at the current default-branch head. */
  setRefs(repository: string, refs: FakeRefs): void {
    this.refs.set(repository, refs);
    const head = this.head(repository).sha;
    this.tagRefs.set(repository, new Map(refs.tags.map((t) => [t, { sha: head, type: "commit" as const }])));
  }

  /** Add a commit to the default branch, made now or at `date`, and return its SHA. */
  commit(repository: string, message: string, date = this.now()): string {
    const commits = this.history.get(repository) ?? [];
    const sha = createHash("sha1").update(`${repository}\n${commits.length}\n${message}`).digest("hex");
    commits.push({ sha, message, date });
    this.history.set(repository, commits);
    return sha;
  }

  /** The default branch's newest commit; a repository starts with one. */
  head(repository: string) {
    if (!this.history.get(repository)?.length) this.commit(repository, "Initial commit");
    return this.history.get(repository)!.at(-1)!;
  }

  /** The annotated tag object a tag points at, as it was sent. */
  tagObject(repository: string, tag: string) {
    return this.tagObjects.get(this.tagRefs.get(repository)?.get(tag)?.sha ?? "") ?? null;
  }

  /** Move a tag to a tag object that leads to its commit through `depth` of them, as `git tag` makes of a tag of a tag. */
  nestTag(repository: string, tag: string, depth: number): void {
    let target = this.taggedCommit(repository, tag)!;
    for (let i = 0; i < depth; i++) {
      const sha = createHash("sha1").update(`nested ${i} ${target}`).digest("hex");
      this.tagObjects.set(sha, { tag, commit: target, message: tag, at: this.now() });
      target = sha;
    }
    this.tagRefs.get(repository)!.set(tag, { sha: target, type: "tag" });
  }

  /** The commit a tag names, through an annotated tag object. */
  taggedCommit(repository: string, tag: string): string | null {
    const ref = this.tagRefs.get(repository)?.get(tag);
    if (!ref) return null;
    return ref.type === "commit" ? ref.sha : (this.tagObjects.get(ref.sha)?.commit ?? null);
  }

  /** Install the App on a repository; each owner gets one installation. */
  install(repository: string): void {
    const owner = repository.split("/")[0]!.toLowerCase();
    if (!this.installationIds.has(owner)) this.installationIds.set(owner, 1000 + this.installationIds.size);
    if (!this.installed.includes(repository)) this.installed.push(repository);
  }

  /** Suspend the installation of `owner`: GitHub refuses its tokens until unsuspended. */
  suspend(owner: string): void {
    const id = this.installationIds.get(owner.toLowerCase());
    if (id !== undefined) this.suspended.add(id);
  }

  /** Remove the App from `owner` and install it again: the same repositories under a new installation. */
  reinstall(owner: string): void {
    this.installationIds.set(owner.toLowerCase(), Math.max(...this.installationIds.values()) + 1);
  }

  uninstall(repository: string): void {
    this.installed = this.installed.filter((r) => r !== repository);
  }

  static start(repositories: string[], now?: () => number, autoCompleteMs?: number): FakeGitHub {
    const fake = new FakeGitHub(repositories, now, autoCompleteMs);
    fake.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => fake.serve(req) });
    return fake;
  }

  /** Where links meant for a person point, when that is not this server: the demo names github.com, as real answers do. */
  htmlBase: string | null = null;
  private get web(): string {
    return this.htmlBase ?? this.url;
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    for (const release of this.hanging) release();
    this.server.stop(true);
  }

  get issuedTokens(): string[] {
    return [...this.tokens.keys()];
  }

  /** Invalidate issued tokens, optionally limited to a permission set. */
  revokeTokens(permissions?: IssuedToken["permissions"]): void {
    for (const [value, token] of this.tokens) {
      if (!permissions || Bun.deepEquals(token.permissions, permissions)) this.tokens.delete(value);
    }
  }

  /** A run GitHub started on its own, such as a push. */
  addRun(run: Omit<FakeRun, "id" | "inputs"> & { inputs?: Record<string, unknown> }): FakeRun {
    const added: FakeRun = { inputs: {}, ...run, id: this.nextRunId++ };
    this.runs.push(added);
    return added;
  }

  /** A finished CI run for a commit pushed to the default branch. */
  ranCi(repository: string, sha: string, conclusion = "success", createdAt = this.now()): FakeRun {
    return this.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", sha, status: "completed", conclusion, createdAt });
  }

  /** Put back a run this fake created in an earlier life, under its old ID, so what recorded that ID still finds it. */
  restoreRun(run: FakeRun): void {
    if (this.runs.some((r) => r.id === run.id)) return;
    this.runs.push(run);
    this.nextRunId = Math.max(this.nextRunId, run.id + 1);
  }

  completeRun(id: number, conclusion = "success"): void {
    const run = this.runs.find((r) => r.id === id);
    if (run) this.finish(run, conclusion);
  }

  /** A run ends. A tag-last release run creates its tag as its last step, so only when it succeeds. */
  private finish(run: FakeRun, conclusion: string): void {
    Object.assign(run, { status: "completed", conclusion });
    const { tag, sha } = run.inputs;
    if (conclusion !== "success" || typeof tag !== "string" || typeof sha !== "string" || this.runName(run) !== `Release ${tag}`) return;
    const tags = this.tagRefs.get(run.repository) ?? new Map();
    if (!tags.has(tag)) {
      tags.set(tag, { sha, type: "commit" });
      if (this.tagListLagMs) this.tagListedAt.set(`${run.repository}/${tag}`, this.now() + this.tagListLagMs);
    }
    this.tagRefs.set(run.repository, tags);
  }

  private workflowOf(run: FakeRun) {
    return this.workflows.get(run.repository)?.find((w) => w.path.endsWith(`/${run.workflow}`) || String(w.id) === run.workflow);
  }

  /** The run's title as its workflow's `run-name` makes it, with `${{ inputs.x }}` filled in; null without one. */
  private runName(run: FakeRun): string | null {
    const content = this.workflowOf(run)?.content;
    const name = content ? (Bun.YAML.parse(content) as { "run-name"?: unknown } | null)?.["run-name"] : undefined;
    return typeof name === "string" ? name.replace("${{ inputs.rebuild && 'Rebuild' || 'Release' }}", String(run.inputs.rebuild) === "true" ? "Rebuild" : "Release")
      // A staging run CI started carries its commit in the same input, in place of the event that started it.
      .replace(/\$\{\{\s*inputs\.(\w+)(?: \|\| [\w.]+)?\s*\}\}/g, (_, key: string) => String(run.inputs[key] ?? "")) : null;
  }

  private reposOf(installation: number): string[] {
    return this.installed.filter((r) => this.installationIds.get(r.split("/")[0]!.toLowerCase()) === installation);
  }

  private validJwt(req: Request): boolean {
    const jwt = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const [header, payload, signature] = jwt.split(".");
    if (!header || !payload || !signature) return false;
    if (!verify("sha256", Buffer.from(`${header}.${payload}`), this.publicKey, Buffer.from(signature, "base64url"))) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; exp: number };
    return claims.iss === this.appId && claims.exp * 1000 > this.now();
  }

  private token(req: Request): IssuedToken | null {
    const value = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const token = this.tokens.get(value);
    return token && token.expiresAt > this.now() ? token : null;
  }

  private view(run: FakeRun) {
    if (this.autoCompleteMs !== undefined && run.status !== "completed") {
      const age = this.now() - run.createdAt;
      if (age >= this.autoCompleteMs) this.finish(run, "success");
      else if (age >= 5_000) run.status = "in_progress";
    }
    const workflow = this.workflowOf(run);
    return {
      id: run.id,
      name: workflow?.name ?? run.workflow,
      path: workflow?.path ?? `.github/workflows/${run.workflow}`,
      display_title: this.runName(run) ?? `${workflow?.name ?? run.workflow} on ${run.ref}`,
      url: `${this.url}/repos/${run.repository}/actions/runs/${run.id}`,
      html_url: `${this.web}/${run.repository}/actions/runs/${run.id}`,
      status: run.status,
      conclusion: run.conclusion,
      event: run.event ?? "workflow_dispatch",
      head_branch: run.ref,
      head_sha: run.sha ?? createHash("sha1").update(`${run.repository}#${run.id}`).digest("hex"),
      run_attempt: run.attempt ?? 1,
      created_at: new Date(run.createdAt).toISOString(),
      updated_at: new Date(run.createdAt + (run.status === "completed" ? 60_000 : 0)).toISOString(),
    };
  }

  /** What GitHub's webhook sends when a run, or its first job, changes. */
  webhookPayload(event: "workflow_run" | "workflow_job", run: FakeRun) {
    return { repository: { full_name: run.repository }, [event]: event === "workflow_run" ? this.view(run) : this.job(run) };
  }

  /** What GitHub's webhook sends when a branch or tag is pushed, created or deleted. A push names the whole ref, the others its name and type. */
  refPayload(event: "push" | "create" | "delete", repository: string, type: "branch" | "tag", name: string) {
    const ref = event === "push" ? { ref: `refs/${type === "tag" ? "tags" : "heads"}/${name}` } : { ref: name, ref_type: type };
    return { ...ref, repository: { full_name: repository, default_branch: this.refs.get(repository)?.defaultBranch ?? "main" } };
  }

  /** A run's one job, ID `run.id * 10 + 1`, with steps that follow the run: a failed run fails its middle step. */
  private job(run: FakeRun) {
    const { status, conclusion } = this.view(run);
    const at = (ms: number) => new Date(run.createdAt + ms).toISOString();
    const step = (number: number, name: string, s: string, c: string | null) => ({ number, name, status: s, conclusion: c, started_at: s === "queued" ? null : at(number * 1000), completed_at: s === "completed" ? at(number * 2000) : null });
    const done = status === "completed";
    const steps =
      status === "queued"
        ? []
        : [
            step(1, "Set up job", "completed", "success"),
            step(2, "Run", done ? "completed" : "in_progress", done ? (conclusion === "success" ? "success" : "failure") : null),
            step(3, "Complete job", done ? "completed" : "queued", done ? "success" : null),
          ];
    const id = run.id * 10 + 1;
    return { id, run_id: run.id, name: "build", status, conclusion, started_at: status === "queued" ? null : at(0), completed_at: done ? at(60_000) : null, html_url: `${this.web}/${run.repository}/actions/runs/${run.id}/job/${id}`, steps };
  }

  /**
   * A run's jobs: `build`, which follows the run, and `lint` (ID `run.id * 10 + 2`), which is quick and passes. A
   * deployment's are its deploying job, named after its workflow, and its check of the commit.
   */
  private jobs(run: FakeRun) {
    const workflow = this.workflowOf(run);
    const deploying = [DEPLOY_STAGING.path, PROMOTE_PRODUCTION.path].includes(workflow?.path ?? "");
    const build = { ...this.job(run), ...(deploying && { name: workflow!.name }), ...(run.undeployed && { conclusion: "skipped", steps: [] }), ...(run.jobsTrail && { status: "in_progress", conclusion: null }) };
    const started = build.status !== "queued";
    const at = (ms: number) => new Date(run.createdAt + ms).toISOString();
    const step = (number: number, name: string) => ({ number, name, status: "completed", conclusion: "success", started_at: at(number * 1000), completed_at: at(number * 2000) });
    const lint = {
      ...build,
      id: run.id * 10 + 2,
      name: deploying ? "Check commit" : "lint",
      status: started ? "completed" : "queued",
      conclusion: started ? "success" : null,
      completed_at: started ? at(15_000) : null,
      html_url: `${this.web}/${run.repository}/actions/runs/${run.id}/job/${run.id * 10 + 2}`,
      steps: started ? [step(1, "Set up job"), step(2, "Run lint"), step(3, "Complete job")] : [],
    };
    return [build, lint];
  }

  private jobRun(repository: string, jobId: number): FakeRun | undefined {
    return [1, 2].includes(jobId % 10) ? this.runs.find((r) => r.repository === repository && r.id === Math.floor(jobId / 10)) : undefined;
  }

  /** One page of `all` per GitHub's page/per_page parameters, with a Link header to the next page. */
  private page<T>(url: URL, all: T[], wrap: (items: T[]) => unknown): Response {
    const size = Math.min(Number(url.searchParams.get("per_page") ?? 30), this.pageSize);
    const page = Number(url.searchParams.get("page") ?? 1);
    const headers = new Headers();
    if (page * size < all.length) {
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      headers.set("link", `<${next.href}>; rel="next"`);
    }
    return Response.json(wrap(all.slice((page - 1) * size, page * size)), { headers });
  }

  private hang(): Promise<Response> {
    return new Promise((resolve) => this.hanging.push(() => resolve(new Response(null, { status: 504 }))));
  }

  runUnavailable(): Extract<Fault, { kind: "status" }> {
    return { kind: "status", status: 503, body: { message: "Run temporarily unavailable" } };
  }

  private respond(fault: Extract<Fault, { kind: "status" }>): Response {
    return Response.json(fault.body ?? { message: `Injected HTTP ${fault.status}` }, { status: fault.status, headers: fault.headers });
  }

  /** Each installation's hourly quota, which its tokens share: what is used of it, and when it starts over. */
  private quotas = new Map<number, { used: number; resetAt: number }>();

  /** Names what is left of the caller's quota on an answer, as GitHub does. A 304 uses none of it. It never runs out: tests inject a rate limit as a fault. */
  private metered(req: Request, response: Response): Response {
    const installation = this.token(req)?.installation;
    if (installation === undefined || response.headers.has("x-ratelimit-remaining")) return response;
    let quota = this.quotas.get(installation);
    if (!quota || quota.resetAt <= this.now()) this.quotas.set(installation, (quota = { used: 0, resetAt: this.now() + 60 * 60_000 }));
    if (response.status !== 304) quota.used++;
    response.headers.set("x-ratelimit-remaining", String(Math.max(5000 - quota.used, 1)));
    response.headers.set("x-ratelimit-reset", String(Math.ceil(quota.resetAt / 1000)));
    return response;
  }

  private async serve(req: Request): Promise<Response> {
    return this.metered(req, await this.answer(req));
  }

  private async answer(req: Request): Promise<Response> {
    if (this.activeRequests >= this.concurrencyLimit) {
      return this.respond({ kind: "status", status: 403, headers: { "retry-after": "1" }, body: { message: "You have exceeded a secondary rate limit." } });
    }
    this.activeRequests++;
    try {
      const path = new URL(req.url).pathname;
      const hold = this.held.get(path);
      if (hold) this.held.delete(path);
      const response = await this.handle(req);
      if (hold) {
        hold.captured();
        await hold.resume;
      }
      if (req.method === "GET" && response.ok && path.startsWith("/repos/")) {
        const body = await response.bytes();
        const etag = `"${createHash("sha256").update(body).update(response.headers.get("link") ?? "").digest("hex")}"`;
        const unchanged = req.headers.get("if-none-match") === etag;
        this.transfers.push({ path, status: unchanged ? 304 : 200, bytes: unchanged ? 0 : body.byteLength });
        if (unchanged) return new Response(null, { status: 304, headers: { etag } });
        const headers = new Headers(response.headers);
        headers.set("etag", etag);
        return new Response(body, { headers });
      }
      return response;
    } finally {
      this.activeRequests--;
    }
  }

  private async handle(req: Request): Promise<Response> {
    if (this.latencyMs) await Bun.sleep(this.latencyMs);
    const url = new URL(req.url);
    const path = url.pathname;
    this.requests.push(`${req.method} ${path}`);
    let m: RegExpMatchArray | null;

    if (path === "/app" && req.method === "GET") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const fault = this.faults.app.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault) return this.hang();
      if (this.now() >= this.allEventsAt) this.appEvents = ["workflow_run", "workflow_job", "push", "create", "delete"];
      return Response.json({ slug: "example-scheduler", owner: { login: "example-org", type: "Organization" }, html_url: `${this.web}/apps/example-scheduler`, events: this.appEvents });
    }

    if (path === "/app/hook/deliveries" && req.method === "GET") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const fault = this.faults.deliveries.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault) return this.hang();
      const kept = this.deliveries.filter((d) => this.now() - d.at < DELIVERIES_KEPT_MS).toReversed();
      return this.page(url, kept, (page) => page.map(({ guid, event, repository, status, at }) => ({
        guid, event, delivered_at: new Date(at).toISOString(), redelivery: false, repository_id: repository && this.repositoryId(repository),
        status: status < 300 ? "OK" : `Invalid HTTP Response: ${status}`, status_code: status,
      })));
    }

    if (path === "/app/installations" && req.method === "GET") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(
        [...this.installationIds].map(([login, id]) => ({ id, account: { login }, suspended_at: this.suspended.has(id) ? new Date(this.now()).toISOString() : null })),
      );
    }

    if (path === "/installation/repositories" && req.method === "GET") {
      const token = this.token(req);
      if (!token) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const fault = this.faults.repositories.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault) return this.hang();
      const all = this.reposOf(token.installation).filter((r) => !token.repositories || token.repositories.includes(r.split("/")[1]!));
      return this.page(url, all, (page) => ({ total_count: all.length, repositories: page.map((full_name) => ({ id: this.repositoryId(full_name), full_name })) }));
    }

    if ((m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/)) && req.method === "POST") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const installation = Number(m[1]);
      const body = (await req.json()) as { repositories?: string[]; permissions: Record<string, string> };
      this.tokenRequests.push({ installation, ...body });
      const fault = this.faults.token.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault) return this.hang();
      if (![...this.installationIds.values()].includes(installation)) return Response.json({ message: "Not Found" }, { status: 404 });
      if (this.suspended.has(installation)) return Response.json({ message: "This installation has been suspended" }, { status: 403 });
      if ((body.permissions?.contents && !this.contentsGranted) || (body.permissions?.contents === "write" && !this.contentsWriteGranted)) {
        return Response.json({ message: "The permissions requested are not granted to this installation." }, { status: 422 });
      }
      const names = this.reposOf(installation).map((r) => r.split("/")[1]!);
      if (body.repositories?.some((r) => !names.includes(r))) {
        return Response.json({ message: "There is at least one repository that does not exist or is not accessible to the parent installation." }, { status: 422 });
      }
      const value = `ghs_fake_${randomBytes(18).toString("hex")}`;
      const expiresAt = this.now() + this.tokenTtlMs;
      this.tokens.set(value, { installation, ...body, expiresAt });
      return Response.json({ token: value, expires_at: new Date(expiresAt).toISOString() }, { status: 201 });
    }

    // Log storage: where a job's logs URL redirects. Like GitHub's, it is signed by the URL alone and takes no token.
    if ((m = path.match(/^\/_logs\/(\d+)$/)) && req.method === "GET") {
      if (req.headers.has("authorization")) return Response.json({ message: "Authorization is not accepted here" }, { status: 400 });
      if (this.holdLogs) return this.hang();
      const jobId = Number(m[1]);
      return new Response(this.jobLogs.get(jobId) ?? `2026-01-01T00:00:00.0000000Z Job ${jobId}\n2026-01-01T00:00:01.0000000Z Done\n`, { headers: { "Content-Type": "text/plain" } });
    }

    m = path.match(/^\/repos\/([^/]+)\/([^/]+)(?:\/(.+))?$/);
    if (!m) return Response.json({ message: "Not Found" }, { status: 404 });
    const [, owner, repo, rest = ""] = m as unknown as [string, string, string, string?];
    const repository = `${owner}/${repo}`;
    const token = this.token(req);
    if (!token) return Response.json({ message: "Bad credentials" }, { status: 401 });
    const reachable = this.reposOf(token.installation).includes(repository) && (!token.repositories || token.repositories.includes(repo));
    if (!reachable) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    const denied = () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    if ((rest.startsWith("actions/") && !token.permissions.actions) || (req.method === "GET" && this.refusedReads.has(path))) return denied();
    const refs = this.refs.get(repository) ?? { defaultBranch: "main", branches: ["main"], tags: [] };
    const workflows = this.workflows.get(repository) ?? [];
    const blobSha = (content: string) => createHash("sha1").update(content).digest("hex");

    if (rest === "" && req.method === "GET") return Response.json({ full_name: repository, default_branch: refs.defaultBranch, html_url: `${this.web}/${repository}` });

    if (rest === "actions/workflows" && req.method === "GET") {
      return this.page(url, workflows, (page) => ({ total_count: workflows.length, workflows: page.map(({ content: _, ...w }) => w) }));
    }

    if ((rest === "branches" || rest === "tags") && req.method === "GET") {
      if (!token.permissions.contents) return denied();
      return this.page(url, rest === "tags" ? [...(this.tagRefs.get(repository)?.keys() ?? [])] : refs.branches, (page) => page.map((name) => ({ name })));
    }

    // Git data for releases. Reads need Contents: read; creating tags needs write.
    if (rest.startsWith("commits/") || rest.startsWith("compare/") || rest.startsWith("git/matching-refs/") || rest.startsWith("git/ref/") || rest.startsWith("git/tags") || rest === "git/refs") {
      if (!token.permissions.contents || (req.method !== "GET" && token.permissions.contents !== "write")) return denied();
      const tags = this.tagRefs.get(repository) ?? new Map<string, { sha: string; type: "commit" | "tag" }>();
      this.tagRefs.set(repository, tags);
      const head = this.head(repository);
      const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });
      const tagRef = (name: string) => ({ ref: `refs/tags/${name}`, object: tags.get(name) });

      if ((m = rest.match(/^commits\/(.+)$/)) && req.method === "GET") {
        const commits = this.history.get(repository)!;
        const wanted = decodeURIComponent(m[1]!);
        const c = wanted === refs.defaultBranch ? head : commits.find((x) => x.sha === wanted);
        if (!c) return notFound();
        return Response.json({ sha: c.sha, html_url: `${this.web}/${repository}/commit/${c.sha}`, commit: { message: c.message, committer: { date: new Date(c.date).toISOString() } } });
      }
      if ((m = rest.match(/^compare\/(.+)\.\.\.(.+)$/)) && req.method === "GET") {
        const all = this.history.get(repository)!;
        const commits = all.map((c) => c.sha);
        const resolve = (x: string) => commits.indexOf(this.taggedCommit(repository, decodeURIComponent(x)) ?? decodeURIComponent(x));
        const [base, tip] = [resolve(m[1]!), resolve(m[2]!)];
        if (base < 0 || tip < 0) return notFound();
        const ahead = all.slice(base + 1, tip + 1).map((c) => ({ sha: c.sha, html_url: `${this.web}/${repository}/commit/${c.sha}`, commit: { message: c.message, author: { name: "Ada", date: new Date(c.date).toISOString() } } }));
        return Response.json({ ahead_by: Math.max(tip - base, 0), behind_by: Math.max(base - tip, 0), commits: ahead.slice(-250) });
      }
      if ((m = rest.match(/^git\/matching-refs\/tags\/(.*)$/)) && req.method === "GET") {
        const listed = (t: string) => this.now() >= (this.tagListedAt.get(`${repository}/${t}`) ?? 0);
        return Response.json([...tags.keys()].filter((t) => t.startsWith(decodeURIComponent(m![1]!)) && listed(t)).map(tagRef));
      }
      if ((m = rest.match(/^git\/ref\/tags\/(.+)$/)) && req.method === "GET") {
        const name = decodeURIComponent(m[1]!);
        return tags.has(name) ? Response.json(tagRef(name)) : notFound();
      }
      if ((m = rest.match(/^git\/tags\/([0-9a-f]+)$/)) && req.method === "GET") {
        const o = this.tagObjects.get(m[1]!);
        // Like GitHub, a tag created without a tagger names the creator, dated when it was made.
        const tagger = o?.tagger ?? { name: "pipeline[bot]", email: "bot@example.com", date: new Date(o?.at ?? 0).toISOString() };
        return o ? Response.json({ sha: m[1], tag: o.tag, message: o.message, tagger, object: { sha: o.commit, type: this.tagObjects.has(o.commit) ? "tag" : "commit" } }) : notFound();
      }
      if (rest === "git/tags" && req.method === "POST") {
        const body = (await req.json()) as { tag: string; message: string; object: string; type: string; tagger?: { name: string; email: string; date: string } };
        if (body.type !== "commit" || !this.history.get(repository)!.some((c) => c.sha === body.object)) return Response.json({ message: "Object does not exist" }, { status: 422 });
        const sha = createHash("sha1").update(`tag ${body.tag} ${body.object} ${this.tagObjects.size}`).digest("hex");
        this.tagObjects.set(sha, { tag: body.tag, commit: body.object, message: body.message, at: this.now(), tagger: body.tagger });
        return Response.json({ sha, tag: body.tag, message: body.message, object: { sha: body.object, type: "commit" } }, { status: 201 });
      }
      if (rest === "git/refs" && req.method === "POST") {
        const body = (await req.json()) as { ref: string; sha: string };
        const name = body.ref.replace(/^refs\/tags\//, "");
        if (this.refuseRefs) return Response.json({ message: this.refuseRefs }, { status: 422 });
        if (tags.has(name)) return Response.json({ message: "Reference already exists" }, { status: 422 });
        if (!this.tagObjects.has(body.sha)) return Response.json({ message: "Object does not exist" }, { status: 422 });
        tags.set(name, { sha: body.sha, type: "tag" });
        if (this.tagListLagMs) this.tagListedAt.set(`${repository}/${name}`, this.now() + this.tagListLagMs);
        // Like a pushed tag, a v* tag starts the repository's tag-triggered release workflow.
        if (name.startsWith("v")) this.addRun({ repository, workflow: "release.yml", event: "push", ref: name, status: "queued", conclusion: null, createdAt: this.now() });
        return Response.json({ ref: body.ref, object: { sha: body.sha, type: "tag" } }, { status: 201 });
      }
      return notFound();
    }

    if (rest === "contents/.github/workflows" && req.method === "GET") {
      if (!token.permissions.contents) return denied();
      const files = workflows.filter((w) => w.content !== undefined && w.path.startsWith(".github/workflows/"));
      return Response.json(files.map((w) => ({ type: "file", name: w.path.split("/").pop(), path: w.path, sha: blobSha(w.content!) })));
    }

    if ((m = rest.match(/^git\/blobs\/([0-9a-f]+)$/)) && req.method === "GET") {
      if (!token.permissions.contents) return denied();
      const file = workflows.find((w) => w.content !== undefined && blobSha(w.content) === m![1]);
      if (!file) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ sha: m[1], encoding: "base64", content: Buffer.from(file.content!).toString("base64") });
    }

    if (!rest.startsWith("actions/")) return Response.json({ message: "Not Found" }, { status: 404 });

    if ((m = rest.match(/^actions\/workflows\/([^/]+)\/dispatches$/)) && req.method === "POST") {
      if (token.permissions.actions !== "write") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      const body = (await req.json()) as { ref: string; inputs?: Record<string, unknown> };
      const workflow = decodeURIComponent(m[1]!);
      this.dispatchRequests.push({ repository, workflow, ref: body.ref, inputs: body.inputs ?? {} });
      const fault = this.faults.dispatch.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault?.kind === "hang") return this.hang();
      // A dispatch runs on the branch's head at that moment.
      const run: FakeRun = { id: this.nextRunId++, repository, workflow, ref: body.ref, sha: this.head(repository).sha, inputs: body.inputs ?? {}, status: "queued", conclusion: null, createdAt: this.now() };
      this.runs.push(run);
      if (this.runListLagMs) this.runListedAt.set(run.id, this.now() + this.runListLagMs);
      if (fault?.kind === "create-then-hang") return this.hang();
      if (fault?.kind === "create-then-status") return Response.json({ message: "Server Error" }, { status: fault.status });
      const view = this.view(run);
      return Response.json({ workflow_run_id: run.id, run_url: view.url, html_url: view.html_url });
    }

    if ((m = rest.match(/^actions(?:\/workflows\/([^/]+))?\/runs$/)) && req.method === "GET") {
      const workflow = m[1] && decodeURIComponent(m[1]);
      const since = Date.parse((url.searchParams.get("created") ?? ">=1970-01-01T00:00:00Z").replace(/^>=/, ""));
      const branch = url.searchParams.get("branch");
      const event = url.searchParams.get("event");
      const sha = url.searchParams.get("head_sha");
      const runs = this.runs
        .filter((r) => r.repository === repository && (!workflow || r.workflow === workflow) && r.createdAt >= since && this.now() >= (this.runListedAt.get(r.id) ?? 0))
        .filter((r) => (!branch || r.ref === branch) && (!event || (r.event ?? "workflow_dispatch") === event) && (!sha || r.sha === sha))
        .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
        .slice(0, Number(url.searchParams.get("per_page") ?? 30));
      return Response.json({ total_count: runs.length, workflow_runs: runs.map((r) => this.view(r)) });
    }

    if ((m = rest.match(/^actions\/runs\/(\d+)\/jobs$/)) && req.method === "GET") {
      const run = this.runs.find((r) => r.repository === repository && r.id === Number(m![1]));
      if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
      return this.page(url, this.jobs(run), (jobs) => ({ total_count: 2, jobs }));
    }

    if ((m = rest.match(/^actions\/jobs\/(\d+)(\/logs)?$/)) && req.method === "GET") {
      const jobId = Number(m[1]);
      const run = this.jobRun(repository, jobId);
      if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
      const job = this.jobs(run).find((j) => j.id === jobId)!;
      if (!m[2]) return Response.json(job);
      if (job.status !== "completed") return Response.json({ message: "Not Found" }, { status: 404 });
      return new Response(null, { status: 302, headers: { Location: `${this.url}/_logs/${jobId}` } });
    }

    if ((m = rest.match(/^actions\/runs\/(\d+)$/)) && req.method === "GET") {
      const run = this.runs.find((r) => r.repository === repository && r.id === Number(m![1]));
      const fault = run?.reads?.shift();
      if (fault) return this.respond(fault);
      return run ? Response.json(this.view(run)) : Response.json({ message: "Not Found" }, { status: 404 });
    }

    return Response.json({ message: "Not Found" }, { status: 404 });
  }
}
