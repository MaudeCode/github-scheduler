import { generateKeyPairSync, randomBytes, verify, type KeyObject } from "node:crypto";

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
  ref: string;
  inputs: Record<string, unknown>;
  status: string;
  conclusion: string | null;
  createdAt: number;
};

/** `repositories` is absent for a token covering every repository of its installation. */
type IssuedToken = { installation: number; repositories?: string[]; permissions: Record<string, string>; expiresAt: number };

/** Synthetic repositories the demo mode's fake App is installed on. */
export const DEMO_REPOSITORIES = ["example-org/api", "example-org/web"];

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
  private nextRunId = 9_000_001;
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
  readonly faults: { dispatch: Fault[]; token: Fault[] } = { dispatch: [], token: [] };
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

  uninstall(repository: string): void {
    this.installed = this.installed.filter((r) => r !== repository);
  }

  static start(repositories: string[], now?: () => number, autoCompleteMs?: number): FakeGitHub {
    const fake = new FakeGitHub(repositories, now, autoCompleteMs);
    fake.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => fake.handle(req) });
    return fake;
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

  /** Invalidate every issued installation token, as an App key rotation or uninstall would. */
  revokeTokens(): void {
    this.tokens.clear();
  }

  completeRun(id: number, conclusion = "success"): void {
    const run = this.runs.find((r) => r.id === id);
    if (run) Object.assign(run, { status: "completed", conclusion });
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
      if (age >= this.autoCompleteMs) Object.assign(run, { status: "completed", conclusion: "success" });
      else if (age >= 5_000) run.status = "in_progress";
    }
    return {
      id: run.id,
      url: `${this.url}/repos/${run.repository}/actions/runs/${run.id}`,
      html_url: `${this.url}/${run.repository}/actions/runs/${run.id}`,
      status: run.status,
      conclusion: run.conclusion,
      event: "workflow_dispatch",
      head_branch: run.ref,
      created_at: new Date(run.createdAt).toISOString(),
    };
  }

  private hang(): Promise<Response> {
    return new Promise((resolve) => this.hanging.push(() => resolve(new Response(null, { status: 504 }))));
  }

  private respond(fault: Extract<Fault, { kind: "status" }>): Response {
    return Response.json(fault.body ?? { message: `Injected HTTP ${fault.status}` }, { status: fault.status, headers: fault.headers });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    let m: RegExpMatchArray | null;

    if (path === "/app/installations" && req.method === "GET") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(
        [...this.installationIds].map(([login, id]) => ({ id, account: { login }, suspended_at: this.suspended.has(id) ? new Date(this.now()).toISOString() : null })),
      );
    }

    if (path === "/installation/repositories" && req.method === "GET") {
      const token = this.token(req);
      if (!token) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const all = this.reposOf(token.installation).filter((r) => !token.repositories || token.repositories.includes(r.split("/")[1]!));
      const size = Math.min(Number(url.searchParams.get("per_page") ?? 30), this.pageSize);
      const page = Number(url.searchParams.get("page") ?? 1);
      const headers = new Headers();
      if (page * size < all.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.set("link", `<${next.href}>; rel="next"`);
      }
      const repositories = all.slice((page - 1) * size, page * size).map((full_name) => ({ full_name }));
      return Response.json({ total_count: all.length, repositories }, { headers });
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
      const names = this.reposOf(installation).map((r) => r.split("/")[1]!);
      if (body.repositories?.some((r) => !names.includes(r))) {
        return Response.json({ message: "There is at least one repository that does not exist or is not accessible to the parent installation." }, { status: 422 });
      }
      const value = `ghs_fake_${randomBytes(18).toString("hex")}`;
      const expiresAt = this.now() + this.tokenTtlMs;
      this.tokens.set(value, { installation, ...body, expiresAt });
      return Response.json({ token: value, expires_at: new Date(expiresAt).toISOString() }, { status: 201 });
    }

    m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/actions\/(.+)$/);
    if (!m) return Response.json({ message: "Not Found" }, { status: 404 });
    const [, owner, repo, rest] = m as unknown as [string, string, string, string];
    const repository = `${owner}/${repo}`;
    const token = this.token(req);
    if (!token) return Response.json({ message: "Bad credentials" }, { status: 401 });
    const reachable = this.reposOf(token.installation).includes(repository) && (!token.repositories || token.repositories.includes(repo));
    if (!reachable) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });

    if ((m = rest.match(/^workflows\/([^/]+)\/dispatches$/)) && req.method === "POST") {
      if (token.permissions.actions !== "write") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      const body = (await req.json()) as { ref: string; inputs?: Record<string, unknown> };
      const workflow = decodeURIComponent(m[1]!);
      this.dispatchRequests.push({ repository, workflow, ref: body.ref, inputs: body.inputs ?? {} });
      const fault = this.faults.dispatch.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault?.kind === "hang") return this.hang();
      const run: FakeRun = { id: this.nextRunId++, repository, workflow, ref: body.ref, inputs: body.inputs ?? {}, status: "queued", conclusion: null, createdAt: this.now() };
      this.runs.push(run);
      if (fault?.kind === "create-then-hang") return this.hang();
      if (fault?.kind === "create-then-status") return Response.json({ message: "Server Error" }, { status: fault.status });
      const view = this.view(run);
      return Response.json({ workflow_run_id: run.id, run_url: view.url, html_url: view.html_url });
    }

    if ((m = rest.match(/^workflows\/([^/]+)\/runs$/)) && req.method === "GET") {
      const workflow = decodeURIComponent(m[1]!);
      const since = Date.parse((url.searchParams.get("created") ?? ">=1970-01-01T00:00:00Z").replace(/^>=/, ""));
      const runs = this.runs.filter((r) => r.repository === repository && r.workflow === workflow && r.createdAt >= since);
      return Response.json({ total_count: runs.length, workflow_runs: runs.map((r) => this.view(r)) });
    }

    if ((m = rest.match(/^runs\/(\d+)$/)) && req.method === "GET") {
      const run = this.runs.find((r) => r.repository === repository && r.id === Number(m![1]));
      return run ? Response.json(this.view(run)) : Response.json({ message: "Not Found" }, { status: 404 });
    }

    return Response.json({ message: "Not Found" }, { status: 404 });
  }
}
