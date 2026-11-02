import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE = "gs_session";
const SESSION_MS = 12 * 60 * 60_000;

const digest = (v: string) => createHash("sha256").update(v).digest();

/** How a UI session was created: the operator token, or an OIDC sign-in. */
export type Identity = { method: "token" } | { method: "oidc"; subject: string; name: string };

type Session = { expires: number; identity: Identity };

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
 * Operator authentication for both UI and API: a bearer token, or a session cookie issued
 * after signing in with the token or through OIDC. Sessions live in memory; a restart signs
 * everyone out.
 */
export class Auth {
  private expected: Buffer;
  private sessions = new Map<string, Session>();

  constructor(
    operatorToken: string,
    private cookieSecure: boolean,
    private now: () => number,
  ) {
    this.expected = digest(operatorToken);
  }

  checkToken(candidate: string): boolean {
    return timingSafeEqual(digest(candidate), this.expected);
  }

  private session(req: Request): Session | null {
    const id = readCookie(req, COOKIE);
    if (!id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expires <= this.now()) {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  /** How the request authenticated, or null. Only the operator token is accepted as a bearer. */
  authenticate(req: Request): "bearer" | "session" | null {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ")) return this.checkToken(header.slice(7)) ? "bearer" : null;
    return this.session(req) ? "session" : null;
  }

  identity(req: Request): Identity | null {
    return this.session(req)?.identity ?? null;
  }

  private cookie(value: string, maxAgeSeconds: number): string {
    return cookieHeader(COOKIE, value, { maxAgeSeconds, secure: this.cookieSecure, sameSite: "Strict" });
  }

  startSession(identity: Identity): string {
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, { expires: this.now() + SESSION_MS, identity });
    return this.cookie(id, SESSION_MS / 1000);
  }

  endSession(req: Request): string {
    const id = readCookie(req, COOKIE);
    if (id) this.sessions.delete(id);
    return this.cookie("", 0);
  }
}
