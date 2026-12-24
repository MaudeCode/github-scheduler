import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store, TokenRow } from "./store";

export const SESSION_COOKIE = "gs_session";
const COOKIE = SESSION_COOKIE;
// Legacy sessions without a provider refresh token retain their original expiry.
const SSO_SESSION_MS = 12 * 60 * 60_000;
/** A session is renewed at most this often, so a request is rarely a database write; a short session renews by its half-life. */
const RENEW_EVERY_MS = 24 * 60 * 60_000;
const SSO_COOKIE = "gs_sso";
// This remembers a sign-in method, never an authorization or provider-session lifetime.
const SSO_HINT_SECONDS = 365 * 24 * 60 * 60;

const TOKEN_TOUCH_MS = 60_000;

const digest = (v: string) => createHash("sha256").update(v).digest();
const digestHex = (v: string) => digest(v).toString("hex");

/** A new API token secret and the hash to store; the secret is never kept. */
export function mintTokenSecret(): { secret: string; hash: string } {
  const secret = `gsch_${randomBytes(32).toString("base64url")}`;
  return { secret, hash: digestHex(secret) };
}

/** How a UI session was created: the operator token, or an OIDC sign-in. */
export type Identity = { method: "token" } | { method: "oidc"; subject: string; name: string; email?: string; picture?: string };

/** Who is calling: the operator, by bearer token or UI session, or an API token. */
/** `scheduler` is the scheduler loop acting on the operator's settings, such as an automatic patch release. */
export type Principal = { kind: "operator"; via: "bearer" | "session" | "scheduler" } | { kind: "token"; token: TokenRow };

export function readCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get("cookie") ?? "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)`));
  return match?.[1] ?? null;
}

export function cookieHeader(
  name: string,
  value: string,
  opts: { maxAgeSeconds: number; secure: boolean; sameSite: "Strict" | "Lax"; path?: string },
): string {
  return `${name}=${value}; Path=${opts.path ?? "/"}; HttpOnly; SameSite=${opts.sameSite}; Max-Age=${opts.maxAgeSeconds}${opts.secure ? "; Secure" : ""}`;
}

export type ProviderSession = { issuer: string; clientId: string; accessToken: string; refreshToken: string; tokenExpires: number; checked: number };
type Session = Identity & { provider?: ProviderSession };
type Recheck = (session: ProviderSession, subject: string, save: (updated: ProviderSession) => Promise<boolean>) => Promise<boolean>;

export class Auth {
  private expected: Buffer;
  private checking = new Map<string, Promise<boolean>>();

  constructor(
    operatorToken: string,
    private cookieSecure: boolean,
    private now: () => number,
    private store: Store,
    private sessionMs: number,
    private recheck?: Recheck,
  ) {
    this.expected = digest(operatorToken);
  }

  checkToken(candidate: string): boolean {
    return timingSafeEqual(digest(candidate), this.expected);
  }

  private async session(idHash: string): Promise<Session | null> {
    const stored = await this.store.getSession(idHash, this.now());
    return stored ? JSON.parse(stored) as Session : null;
  }

  async identity(req: Request): Promise<Identity | null> {
    const id = readCookie(req, COOKIE);
    const session = id && (await this.session(digestHex(id)));
    if (!session) return null;
    const { provider: _provider, ...identity } = session;
    return identity;
  }

  private async verifiedSession(req: Request): Promise<boolean> {
    const id = readCookie(req, COOKIE);
    if (!id) return false;
    const hash = digestHex(id);
    // Asked before the session is read too: a check that ends in between may have replaced the tokens in what is read.
    const running = this.checking.get(hash);
    if (running) return running;
    const session = await this.session(hash);
    if (!session) return false;
    if (session.method !== "oidc" || !session.provider) return true;
    const recheck = this.recheck;
    if (!recheck) return false;
    const existing = this.checking.get(hash);
    if (existing) return existing;
    const provider = session.provider;
    if (provider.checked + 60_000 > this.now() && provider.tokenExpires > this.now() + 30_000) return true;
    const check = recheck(provider, session.subject, (updated) =>
      this.store.updateSessionIdentity(hash, JSON.stringify({ ...session, provider: updated }), this.now()),
    ).then(async (allowed) => {
      if (!allowed) await this.store.deleteSession(hash);
      return allowed;
    }).finally(() => this.checking.delete(hash));
    this.checking.set(hash, check);
    return check;
  }

  /** Who the request authenticated as, or null. A bearer is the operator token first, then an unrevoked API token. */
  async authenticate(req: Request): Promise<Principal | null> {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ")) {
      const bearer = header.slice(7);
      if (this.checkToken(bearer)) return { kind: "operator", via: "bearer" };
      const token = await this.store.tokenByHash(digestHex(bearer));
      if (!token) return null;
      await this.store.touchToken(token, this.now(), TOKEN_TOUCH_MS);
      return { kind: "token", token };
    }
    return await this.verifiedSession(req) ? { kind: "operator", via: "session" } : null;
  }

  private cookie(value: string, maxAgeSeconds: number): string {
    return cookieHeader(COOKIE, value, { maxAgeSeconds, secure: this.cookieSecure, sameSite: "Lax" });
  }

  /** How this browser signs in when it has no session: "sso" after an SSO sign-in, "manual" after sign-out, token sign-in or a failed SSO attempt, "fresh" before either. */
  signInChoice(req: Request): "sso" | "manual" | "fresh" {
    const value = readCookie(req, SSO_COOKIE);
    return value === "1" ? "sso" : value === "0" ? "manual" : "fresh";
  }

  ssoCookie(remember: boolean): string {
    return cookieHeader(SSO_COOKIE, remember ? "1" : "0", { maxAgeSeconds: SSO_HINT_SECONDS, secure: this.cookieSecure, sameSite: "Lax" });
  }

  private sessionHeaders(cookie: string, rememberSso: boolean): Headers {
    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.append("Set-Cookie", this.ssoCookie(rememberSso));
    return headers;
  }

  async startSession(identity: Identity, provider?: ProviderSession): Promise<Headers> {
    const id = randomBytes(32).toString("base64url");
    const lasts = identity.method === "oidc" ? (provider ? 30 * RENEW_EVERY_MS : SSO_SESSION_MS) : this.sessionMs;
    await this.store.insertSession(digestHex(id), JSON.stringify({ ...identity, provider }), this.now() + lasts, this.now());
    return this.sessionHeaders(this.cookie(id, lasts / 1000), identity.method === "oidc");
  }

  /**
   * A request keeps an operator-token session going: its full length starts again from now. The cookie to send
   * back, or null when there is no such live session or it was renewed lately. Single sign-on sessions have a fixed expiry.
   */
  async renewSession(req: Request): Promise<string | null> {
    const id = readCookie(req, COOKIE);
    if ((await this.identity(req))?.method !== "token") return null;
    const now = this.now();
    const every = Math.min(RENEW_EVERY_MS, this.sessionMs / 2);
    if (!id || !(await this.store.renewSession(digestHex(id), now, now + this.sessionMs, now + this.sessionMs - every))) return null;
    return this.cookie(id, this.sessionMs / 1000);
  }

  async endSession(req: Request): Promise<Headers> {
    const id = readCookie(req, COOKIE);
    if (id) await this.store.deleteSession(digestHex(id));
    return this.sessionHeaders(this.cookie("", 0), false);
  }
}
