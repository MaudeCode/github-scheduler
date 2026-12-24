import { createHash, randomBytes } from "node:crypto";
import * as client from "openid-client";
import { cookieHeader, readCookie, type Identity, type ProviderSession } from "./auth";
import { isSecureOrLoopback, type OidcConfig } from "./config";
import type { Logger } from "./log";

const LOGIN_COOKIE = "gs_oidc";
const LOGIN_TTL_MS = 10 * 60_000;
// ponytail: pending sign-ins are capped in memory; abandoned ones expire after ten minutes.
const MAX_PENDING = 1000;
export const CALLBACK_PATH = "/auth/oidc/callback";

type Pending = { state: string; nonce: string; verifier: string; createdAt: number; returnTo: string; silent: boolean; nativeChallenge?: string };

export type OidcResult =
  | { ok: true; identity: Extract<Identity, { method: "oidc" }>; returnTo: string; provider?: ProviderSession; nativeChallenge?: string }
  /** `interactive` is where a silent sign-in the provider answered with login_required should return after one interactive sign-in. */
  | { ok: false; status: 401 | 403; message: string; interactive?: string };

/**
 * OpenID Connect sign-in (authorization code with PKCE) through openid-client, which owns
 * discovery and ID-token validation. Login state is server-side, single-use and short-lived.
 */
export class Oidc {
  private configuration?: Promise<client.Configuration>;
  private pending = new Map<string, Pending>();

  private handoffs = new Map<string, { expires: number; result: Extract<OidcResult, { ok: true }> }>();

  /** The validated identity stays here until the original phone redeems its code. */
  handoff(result: Extract<OidcResult, { ok: true }>, challenge: string): URL {
    const code = randomBytes(32).toString("base64url");
    for (const [key, item] of this.handoffs) if (item.expires <= this.now()) this.handoffs.delete(key);
    if (this.handoffs.size >= MAX_PENDING) this.handoffs.delete(this.handoffs.keys().next().value!);
    this.handoffs.set(code, { result, expires: this.now() + 60_000 });
    const callback = new URL("house.thezoo.githubscheduler://sign-in");
    callback.search = new URLSearchParams({ code, state: challenge }).toString();
    return callback;
  }

  redeem(code: unknown, verifier: unknown) {
    if (typeof code !== "string" || typeof verifier !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) return;
    const handoff = this.handoffs.get(code);
    if (!handoff || handoff.expires <= this.now() || createHash("sha256").update(verifier).digest("base64url") !== handoff.result.nativeChallenge) return;
    this.handoffs.delete(code);
    return handoff.result;
  }

  constructor(
    private settings: OidcConfig,
    private cookieSecure: boolean,
    private now: () => number,
    private log: Logger,
  ) {}

  private get redirectUri(): string {
    return this.settings.publicUrl + CALLBACK_PATH;
  }

  /** Discovery is fetched on first use and cached; a failure is retried on the next sign-in. */
  private config(): Promise<client.Configuration> {
    this.configuration ??= client
      .discovery(
        this.settings.issuer,
        this.settings.clientId,
        { redirect_uris: [this.redirectUri], response_types: ["code"] },
        client.ClientSecretBasic(this.settings.clientSecret),
        {
          timeout: 10,
          execute: [
            // Verify ID-token signatures against the provider's JWKS, not only TLS to the token endpoint.
            client.enableNonRepudiationChecks,
            // Plain HTTP is accepted only for a loopback issuer (local runs and tests).
            ...(this.settings.issuer.protocol === "http:" && isSecureOrLoopback(this.settings.issuer) ? [client.allowInsecureRequests] : []),
          ],
        },
      )
      .catch((err) => {
        this.configuration = undefined;
        throw err;
      });
    return this.configuration;
  }

  private loginCookie(value: string, maxAgeSeconds: number): string {
    return cookieHeader(LOGIN_COOKIE, value, { maxAgeSeconds, secure: this.cookieSecure, sameSite: "Lax", path: "/auth/oidc" });
  }

  clearLoginCookie(): string {
    return this.loginCookie("", 0);
  }

  /** Start a sign-in: returns the authorization URL and the cookie that ties the callback to it. */
  async begin(options: { returnTo?: string; silent?: boolean; nativeChallenge?: string } = {}): Promise<{ location: string; cookie: string }> {
    const config = await this.config();
    const now = this.now();
    for (const [id, p] of this.pending) if (now - p.createdAt > LOGIN_TTL_MS) this.pending.delete(id);
    if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);

    const pending: Pending = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier: client.randomPKCECodeVerifier(),
      createdAt: now,
      returnTo: options.returnTo ?? "/",
      silent: options.silent ?? false,
      nativeChallenge: options.nativeChallenge,
    };
    const id = randomBytes(32).toString("base64url");
    this.pending.set(id, pending);
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: "openid profile email groups offline_access",
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(pending.verifier),
      code_challenge_method: "S256",
      ...(pending.silent ? { prompt: "none" } : {}),
    });
    return { location: url.href, cookie: this.loginCookie(id, LOGIN_TTL_MS / 1000) };
  }

  /** Finish a sign-in from the callback request. Every outcome consumes the login state. */
  async complete(req: Request): Promise<OidcResult> {
    const id = readCookie(req, LOGIN_COOKIE);
    const pending = id ? this.pending.get(id) : undefined;
    if (id) this.pending.delete(id);
    const fail = (reason: string, status: 401 | 403 = 401, message = "Sign-in failed. Start again."): OidcResult => {
      this.log.warn("Sign-in", { method: "oidc", outcome: "rejected", reason });
      return { ok: false, status, message };
    };
    if (!pending) return fail("missing or used login state");
    if (this.now() - pending.createdAt > LOGIN_TTL_MS) return fail("login state expired", 401, "Sign-in expired. Start again.");

    let claims: client.IDToken | undefined;
    let provider: ProviderSession | undefined;
    try {
      const config = await this.config();
      // The callback reaches us through the proxy; validate it against the registered redirect URI.
      const callback = new URL(this.redirectUri);
      callback.search = new URL(req.url).search;
      const tokens = await client.authorizationCodeGrant(config, callback, {
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        pkceCodeVerifier: pending.verifier,
        idTokenExpected: true,
      });
      claims = tokens.claims();
      if (tokens.refresh_token && config.serverMetadata().userinfo_endpoint) {
        provider = {
          issuer: this.settings.issuer.href,
          clientId: this.settings.clientId,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          tokenExpires: this.now() + (tokens.expires_in ?? 300) * 1000,
          checked: this.now(),
        };
      }
    } catch (err) {
      if (pending.silent && err instanceof client.AuthorizationResponseError && err.error === "login_required") {
        this.log.info("Sign-in", { method: "oidc", outcome: "login required" });
        return { ok: false, status: 401, message: "Sign-in failed. Start again.", interactive: pending.returnTo };
      }
      // Error codes only: messages and causes can echo provider responses.
      const code = (err as { code?: unknown }).code;
      return fail(typeof code === "string" ? code : (err as Error).name || "error");
    }
    if (!claims) return fail("no ID token");

    const groups = Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === "string") : [];
    if (!groups.some((g) => this.settings.allowedGroups.includes(g))) {
      this.log.warn("Sign-in", { method: "oidc", outcome: "not allowed", subject: claims.sub });
      return { ok: false, status: 403, message: "Your account is not allowed to use Pipeline." };
    }
    const label = [claims.name, claims.preferred_username, claims.email].find((v): v is string => typeof v === "string" && v.length > 0);
    this.log.info("Sign-in", { method: "oidc", outcome: "accepted", subject: claims.sub });
    const email = typeof claims.email === "string" && claims.email ? claims.email : undefined;
    return { ok: true, identity: { method: "oidc", subject: claims.sub, name: label ?? claims.sub, email, picture: this.picture(claims.picture) }, nativeChallenge: pending.nativeChallenge, returnTo: pending.returnTo, provider };
  }

  async recheck(provider: ProviderSession, subject: string, save: (session: ProviderSession) => Promise<boolean>): Promise<boolean> {
    if (provider.issuer !== this.settings.issuer.href || provider.clientId !== this.settings.clientId) return false;
    try {
      const config = await this.config();
      if (provider.tokenExpires <= this.now() + 30_000) {
        const tokens = await client.refreshTokenGrant(config, provider.refreshToken);
        provider = {
          ...provider,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token ?? provider.refreshToken,
          checked: this.now() - 60_000,
          tokenExpires: this.now() + (tokens.expires_in ?? 300) * 1000,
        };
        // Record rotation before UserInfo, which can fail independently.
        if (!(await save(provider))) return false;
      }
      const info = await client.fetchUserInfo(config, provider.accessToken, subject);
      return Array.isArray(info.groups) && info.groups.some((group) =>
        typeof group === "string" && this.settings.allowedGroups.includes(group),
      ) && await save({ ...provider, checked: this.now() });
    } catch (err) {
      if (err instanceof client.WWWAuthenticateChallengeError && err.status === 401) return false;
      if (err instanceof client.ResponseBodyError && ["invalid_grant", "invalid_token", "access_denied"].includes(err.error)) return false;
      throw err;
    }
  }

  /** The profile picture the provider names, when the provider itself serves it: pages may load images from there and nowhere else. */
  private picture(claim: unknown): string | undefined {
    try {
      return typeof claim === "string" && new URL(claim).origin === this.origin ? claim : undefined;
    } catch {
      return undefined;
    }
  }

  /** The provider's origin, the one place besides this server that pages may load an image from. */
  get origin(): string {
    return this.settings.issuer.origin;
  }
}
