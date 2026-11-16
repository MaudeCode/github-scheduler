import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store, TokenRow } from "./store";

export const SESSION_COOKIE = "gs_session";
const COOKIE = SESSION_COOKIE;
/**
 * How long a single sign-on session stands before the provider is asked again. It is not renewed by use: a local
 * session is never checked against the provider, so one that slid forever would outlive the person's removal from
 * the allowed groups. When it ends, the next page load asks the provider silently and, if it still vouches for
 * them, starts a new one.
 */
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
export type Principal = { kind: "operator"; via: "bearer" | "session" } | { kind: "token"; token: TokenRow };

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

/**
 * Authentication for both UI and API. The operator uses a bearer token, or a session cookie
 * issued after signing in with the token or through OIDC. Sessions are stored in the database
 * by the hash of their cookie value, so they survive restarts. An operator-token session lasts
 * `sessionMs` from the last request it made, so it ends after that long unused. A single sign-on
 * session lasts twelve hours and is then re-verified with the provider. API tokens are bearer-only, so
 * they can't open a session.
 */
export class Auth {
  private expected: Buffer;

  constructor(
    operatorToken: string,
    private cookieSecure: boolean,
    private now: () => number,
    private store: Store,
    private sessionMs: number,
  ) {
    this.expected = digest(operatorToken);
  }

  checkToken(candidate: string): boolean {
    return timingSafeEqual(digest(candidate), this.expected);
  }

  identity(req: Request): Identity | null {
    const id = readCookie(req, COOKIE);
    const identity = id && this.store.getSession(digestHex(id), this.now());
    return identity ? (JSON.parse(identity) as Identity) : null;
  }

  /** Who the request authenticated as, or null. A bearer is the operator token first, then an unrevoked API token. */
  authenticate(req: Request): Principal | null {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ")) {
      const bearer = header.slice(7);
      if (this.checkToken(bearer)) return { kind: "operator", via: "bearer" };
      const token = this.store.tokenByHash(digestHex(bearer));
      if (!token) return null;
      this.store.touchToken(token.id, this.now(), TOKEN_TOUCH_MS);
      return { kind: "token", token };
    }
    return this.identity(req) ? { kind: "operator", via: "session" } : null;
  }

  private cookie(value: string, maxAgeSeconds: number): string {
    return cookieHeader(COOKIE, value, { maxAgeSeconds, secure: this.cookieSecure, sameSite: "Lax" });
  }

  prefersSso(req: Request): boolean {
    return readCookie(req, SSO_COOKIE) === "1";
  }

  ssoCookie(remember: boolean): string {
    return cookieHeader(SSO_COOKIE, remember ? "1" : "", { maxAgeSeconds: remember ? SSO_HINT_SECONDS : 0, secure: this.cookieSecure, sameSite: "Lax" });
  }

  private sessionHeaders(cookie: string, rememberSso: boolean): Headers {
    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.append("Set-Cookie", this.ssoCookie(rememberSso));
    return headers;
  }

  startSession(identity: Identity): Headers {
    const id = randomBytes(32).toString("base64url");
    const lasts = identity.method === "oidc" ? SSO_SESSION_MS : this.sessionMs;
    this.store.insertSession(digestHex(id), JSON.stringify(identity), this.now() + lasts, this.now());
    return this.sessionHeaders(this.cookie(id, lasts / 1000), identity.method === "oidc");
  }

  /**
   * A request keeps an operator-token session going: its full length starts again from now. The cookie to send
   * back, or null when there is no such live session or it was renewed lately. A single sign-on session is left
   * to run out, so the provider is asked again (see SSO_SESSION_MS).
   */
  renewSession(req: Request): string | null {
    const id = readCookie(req, COOKIE);
    if (this.identity(req)?.method !== "token") return null;
    const now = this.now();
    const every = Math.min(RENEW_EVERY_MS, this.sessionMs / 2);
    if (!id || !this.store.renewSession(digestHex(id), now, now + this.sessionMs, now + this.sessionMs - every)) return null;
    return this.cookie(id, this.sessionMs / 1000);
  }

  endSession(req: Request): Headers {
    const id = readCookie(req, COOKIE);
    if (id) this.store.deleteSession(digestHex(id));
    return this.sessionHeaders(this.cookie("", 0), false);
  }
}
