import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE = "gs_session";
const SESSION_MS = 12 * 60 * 60_000;

const digest = (v: string) => createHash("sha256").update(v).digest();

/**
 * Operator authentication for both UI and API: a bearer token, or a session cookie issued
 * after signing in with the same token. Sessions live in memory; a restart signs everyone out.
 */
export class Auth {
  private expected: Buffer;
  private sessions = new Map<string, number>();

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

  private sessionId(req: Request): string | null {
    const cookie = req.headers.get("cookie") ?? "";
    const match = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
    return match?.[1] ?? null;
  }

  /** How the request authenticated, or null. */
  authenticate(req: Request): "bearer" | "session" | null {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ")) return this.checkToken(header.slice(7)) ? "bearer" : null;
    const id = this.sessionId(req);
    if (!id) return null;
    const expires = this.sessions.get(id);
    if (expires === undefined) return null;
    if (expires <= this.now()) {
      this.sessions.delete(id);
      return null;
    }
    return "session";
  }

  private cookie(value: string, maxAgeSeconds: number): string {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${this.cookieSecure ? "; Secure" : ""}`;
  }

  startSession(): string {
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, this.now() + SESSION_MS);
    return this.cookie(id, SESSION_MS / 1000);
  }

  endSession(req: Request): string {
    const id = this.sessionId(req);
    if (id) this.sessions.delete(id);
    return this.cookie("", 0);
  }
}
