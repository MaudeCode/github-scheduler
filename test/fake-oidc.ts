import { createHash, randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";

export type FakeUser = { sub: string; name?: string; email?: string; picture?: string; groups?: string[] };

/** ID-token faults injected for one approval. */
export type TokenFault = {
  nonce?: string;
  issuer?: string;
  audience?: string;
  expired?: boolean;
  /** Sign with a key the provider does not publish. */
  foreignKey?: boolean;
};

type Grant = { user: FakeUser; nonce: string; challenge: string; redirectUri: string; fault: TokenFault };

/**
 * Local OpenID Connect provider for tests: discovery, JWKS, and an authorization-code
 * token endpoint with PKCE (S256) and client_secret_basic. The browser's visit to the
 * authorization endpoint is replaced by `approve`, which returns the callback URL.
 */
export class FakeOidc {
  readonly clientId = "pipeline-test";
  readonly clientSecret = `fake-oidc-client-secret-${randomBytes(12).toString("hex")}`;
  private server!: ReturnType<typeof Bun.serve>;
  private grants = new Map<string, Grant>();
  private refreshTokens = new Map<string, FakeUser>();
  private accessTokens = new Map<string, FakeUser>();
  refreshable = false;
  groupsOverride?: string[];
  userInfoUnavailable = false;
  /** Requests to renew a session's tokens, granted or not. */
  renewals = 0;
  private held = new Map<string, { captured(): void; resume: Promise<void> }>();
  private signing!: CryptoKey;
  private foreign!: CryptoKey;
  private jwk!: Record<string, unknown>;
  /** When set, a browser visiting the authorization endpoint is approved as this user. */
  autoApproveAs?: FakeUser;
  /** When set, an interactive (not `prompt=none`) visit is approved as this user, as if they typed their credentials; otherwise they cancel. */
  signInAs?: FakeUser;
  /** Every credential the provider handed out or received, for leak checks. */
  readonly issued: string[] = [];

  static async start(): Promise<FakeOidc> {
    const fake = new FakeOidc();
    const [own, other] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
    fake.signing = own.privateKey;
    fake.foreign = other.privateKey;
    fake.jwk = { ...(await exportJWK(own.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
    fake.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => fake.handle(req) });
    return fake;
  }

  get issuer(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  /** Leave the next request to `path` unread until released; those after it are answered. */
  holdNext(path: string) {
    const captured = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    this.held.set(path, { captured: captured.resolve, resume: resume.promise });
    return { captured: captured.promise, release: resume.resolve };
  }

  /** End every session at the provider, as its administrator can. */
  endSessions(): void {
    this.refreshTokens.clear();
    this.accessTokens.clear();
  }

  /** Approve an authorization request as `user`; returns the redirect back to the client. */
  approve(authorizationUrl: string, user: FakeUser, fault: TokenFault = {}): string {
    const url = new URL(authorizationUrl);
    const p = url.searchParams;
    if (`${url.origin}${url.pathname}` !== `${this.issuer}/authorize`) throw new Error(`unexpected authorization endpoint ${url.href}`);
    if (p.get("client_id") !== this.clientId || p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256") {
      throw new Error("unexpected authorization request");
    }
    const code = randomBytes(24).toString("base64url");
    this.issued.push(code, p.get("state")!, p.get("nonce")!);
    this.grants.set(code, { user, nonce: p.get("nonce")!, challenge: p.get("code_challenge")!, redirectUri: p.get("redirect_uri")!, fault });
    const back = new URL(p.get("redirect_uri")!);
    back.searchParams.set("code", code);
    back.searchParams.set("state", p.get("state")!);
    return back.href;
  }

  /** Answer an authorization request with an error, as the provider redirects back on refusal or cancellation. */
  refuse(authorizationUrl: string, error: string): string {
    const p = new URL(authorizationUrl).searchParams;
    const back = new URL(p.get("redirect_uri")!);
    back.searchParams.set("error", error);
    back.searchParams.set("state", p.get("state")!);
    return back.href;
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const held = this.held.get(path);
    this.held.delete(path);
    held?.captured();
    await held?.resume;
    if (path === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        userinfo_endpoint: `${this.issuer}/userinfo`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    }
    if (path === "/jwks") return Response.json({ keys: [this.jwk] });
    if (path === "/authorize") {
      if (this.autoApproveAs) return Response.redirect(this.approve(req.url, this.autoApproveAs), 302);
      if (new URL(req.url).searchParams.get("prompt") === "none") return Response.redirect(this.refuse(req.url, "login_required"), 302);
      return Response.redirect(this.signInAs ? this.approve(req.url, this.signInAs) : this.refuse(req.url, "access_denied"), 302);
    }
    if (path === "/userinfo") {
      if (this.userInfoUnavailable) return new Response(null, { status: 503 });
      const user = this.accessTokens.get(req.headers.get("authorization")?.slice(7) ?? "");
      if (!user) return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } });
      return Response.json({ sub: user.sub, groups: this.groupsOverride ?? user.groups });
    }
    if (path === "/token" && req.method === "POST") return this.token(req);
    return new Response("not found", { status: 404 });
  }

  private async token(req: Request): Promise<Response> {
    // RFC 6749 §2.3.1: Basic credentials are form-urlencoded before base64.
    const [id, secret] = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Basic /, ""), "base64")
      .toString()
      .split(":")
      .map((part) => decodeURIComponent(part.replace(/\+/g, " ")));
    if (id !== this.clientId || secret !== this.clientSecret) return Response.json({ error: "invalid_client" }, { status: 401 });
    const form = new URLSearchParams(await req.text());
    if (form.get("grant_type") === "refresh_token") {
      this.renewals++;
      const token = form.get("refresh_token") ?? "";
      const user = this.refreshTokens.get(token);
      if (!user) return Response.json({ error: "invalid_grant" }, { status: 400 });
      this.refreshTokens.delete(token);
      return Response.json(this.credentials(user));
    }
    const code = form.get("code") ?? "";
    const grant = this.grants.get(code);
    this.grants.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    this.issued.push(verifier);
    if (!grant || form.get("grant_type") !== "authorization_code" || form.get("redirect_uri") !== grant.redirectUri) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) {
      return Response.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, { status: 400 });
    }
    const now = Math.floor(Date.now() / 1000);
    const { user, fault } = grant;
    const idToken = await new SignJWT({
      nonce: fault.nonce ?? grant.nonce,
      name: user.name,
      email: user.email,
      picture: user.picture,
      groups: user.groups,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(fault.issuer ?? this.issuer)
      .setAudience(fault.audience ?? this.clientId)
      .setSubject(user.sub)
      .setIssuedAt(fault.expired ? now - 7200 : now)
      .setExpirationTime(fault.expired ? now - 3600 : now + 300)
      .sign(fault.foreignKey ? this.foreign : this.signing);
    this.issued.push(idToken);
    return Response.json({ ...this.credentials(user), id_token: idToken });
  }

  private credentials(user: FakeUser) {
    const accessToken = randomBytes(24).toString("base64url");
    this.issued.push(accessToken);
    this.accessTokens.set(accessToken, user);
    const refreshToken = this.refreshable ? randomBytes(24).toString("base64url") : undefined;
    if (refreshToken) {
      this.issued.push(refreshToken);
      this.refreshTokens.set(refreshToken, user);
    }
    return { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: 300 };
  }
}
