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

type IssuedToken = { repositories: string[]; permissions: Record<string, string>; expiresAt: number };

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
  readonly tokenRequests: Array<{ installation: number; repositories: string[]; permissions: Record<string, string> }> = [];
  readonly faults: { dispatch: Fault[]; token: Fault[] } = { dispatch: [], token: [] };
  tokenTtlMs = 60 * 60_000;

  constructor(
    readonly repositories: string[],
    readonly now: () => number = Date.now,
    /** Demo mode: runs report in_progress, then completed/success after this long. */
    private autoCompleteMs?: number,
  ) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    this.publicKey = publicKey;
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

  private installationFor(repository: string): number | null {
    const owners = [...new Set(this.repositories.map((r) => r.split("/")[0]!.toLowerCase()))];
    const known = this.repositories.some((r) => r.toLowerCase() === repository.toLowerCase());
    return known ? 1000 + owners.indexOf(repository.split("/")[0]!.toLowerCase()) : null;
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

    if ((m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/installation$/)) && req.method === "GET") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const installation = this.installationFor(`${m[1]}/${m[2]}`);
      return installation === null ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ id: installation });
    }

    if ((m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/)) && req.method === "POST") {
      if (!this.validJwt(req)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      const body = (await req.json()) as { repositories: string[]; permissions: Record<string, string> };
      this.tokenRequests.push({ installation: Number(m[1]), ...body });
      const fault = this.faults.token.shift();
      if (fault?.kind === "status") return this.respond(fault);
      if (fault) return this.hang();
      const value = `ghs_fake_${randomBytes(18).toString("hex")}`;
      const expiresAt = this.now() + this.tokenTtlMs;
      this.tokens.set(value, { ...body, expiresAt });
      return Response.json({ token: value, expires_at: new Date(expiresAt).toISOString() }, { status: 201 });
    }

    m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/actions\/(.+)$/);
    if (!m) return Response.json({ message: "Not Found" }, { status: 404 });
    const [, owner, repo, rest] = m as unknown as [string, string, string, string];
    const repository = `${owner}/${repo}`;
    const token = this.token(req);
    if (!token) return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (!token.repositories.includes(repo)) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });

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
