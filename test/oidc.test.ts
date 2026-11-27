import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { FakeOidc, type FakeUser, type TokenFault } from "./fake-oidc";
import { MINUTE, OPERATOR_TOKEN, harness, type Harness } from "./harness";

let h: Harness;
let idp: FakeOidc;
afterEach(() => {
  h?.cleanup();
  idp?.stop();
});

const ADA: FakeUser = { sub: "user-ada", name: "Ada Lovelace", email: "ada@example.test", groups: ["scheduler-admins"] };

async function setup() {
  idp = await FakeOidc.start();
  h = harness({
    env: {
      OIDC_ISSUER_URL: idp.issuer,
      OIDC_CLIENT_ID: idp.clientId,
      OIDC_CLIENT_SECRET: idp.clientSecret,
      PUBLIC_URL: "http://localhost:8080",
      OIDC_ALLOWED_GROUPS: "scheduler-admins, operators",
    },
  });
}

/** A request with no bearer token, as a browser sends it. */
function browser(path: string, init: { cookie?: string; method?: string; body?: BodyInit } = {}) {
  const headers: Record<string, string> = init.cookie ? { cookie: init.cookie } : {};
  return h.app.fetch(new Request(`http://scheduler.test${path}`, { method: init.method ?? "GET", headers, body: init.body }));
}

function setCookie(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
}
const cookieValue = (header: string | undefined) => header?.split(";")[0]!.split("=")[1] ?? "";

/** Start a sign-in, let the provider approve it, and deliver the callback. */
async function signIn(user: FakeUser, opts: { fault?: TokenFault; tamper?: (url: URL) => void; withoutCookie?: boolean; delayMs?: number; nativeChallenge?: string } = {}) {
  const start = await browser("/auth/oidc/login" + (opts.nativeChallenge ? `?native_challenge=${opts.nativeChallenge}` : ""));
  const loginCookie = setCookie(start, "gs_oidc");
  const back = new URL(idp.approve(start.headers.get("location")!, user, opts.fault));
  opts.tamper?.(back);
  if (opts.delayMs) h.clock.advance(opts.delayMs);
  const callbackPath = back.pathname + back.search;
  const cookie = opts.withoutCookie ? undefined : `gs_oidc=${cookieValue(loginCookie)}`;
  const callback = await browser(callbackPath, { cookie });
  return { start, loginCookie, callback, callbackPath, cookie };
}

describe("OIDC sign-in", () => {
  test("the sidebar shows who is signed in: the provider's picture when the provider serves it, initials otherwise, a figure for the operator token", async () => {
    await setup();
    const sidebar = async (user: FakeUser) => {
      const { callback } = await signIn(user);
      const page = await browser("/", { cookie: `gs_session=${cookieValue(setCookie(callback, "gs_session"))}` });
      return { csp: page.headers.get("content-security-policy"), block: (await page.text()).match(/<div class="session".*?<\/form>/s)![0] };
    };
    const own = `${idp.issuer}/api/users/ada/profile-picture.png`;
    const withPicture = await sidebar({ ...ADA, email: "ada@example.com", picture: own });
    expect(withPicture.block).toContain(`<img src="${own}" alt="" data-initials="AL" />`);
    expect(withPicture.block).toContain("<b>Ada Lovelace</b><span>ada@example.com</span>");
    // Pages may load an image from the provider, and from nowhere else.
    expect(withPicture.csp).toContain(`img-src 'self' ${new URL(idp.issuer).origin};`);

    const elsewhere = await sidebar({ sub: ADA.sub, name: ADA.name, groups: ADA.groups, picture: "https://tracker.example/pixel.png" });
    expect(elsewhere.block).not.toContain("<img");
    expect(elsewhere.block).toContain('<span class="avatar">AL</span>');
    expect(elsewhere.block).toContain("<span>Single sign-on</span>");

    const operator = await (await browser("/", { cookie: `gs_session=${cookieValue(setCookie(await browser("/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) }), "gs_session"))}` })).text();
    expect(operator).toContain('<span class="avatar"><svg aria-hidden="true"><use href="#i-user"></use></svg></span><span class="who"><b>Operator</b><span>Token sign-in</span></span>');
  });

  test("a member of an allowed group signs in through the provider and gets the same session as the token path", async () => {
    await setup();
    const loginPage = await (await browser("/")).text();
    expect(loginPage).toContain('href="/auth/oidc/login"');
    expect(loginPage).toContain('action="/login"');

    const { start, loginCookie, callback } = await signIn(ADA);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://localhost:8080/auth/oidc/callback");
    expect(authorize.searchParams.get("scope")).toBe("openid profile email groups offline_access");
    expect(loginCookie).toContain("HttpOnly; SameSite=Lax");

    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain('<meta http-equiv="refresh" content="0;url=/">');
    const session = setCookie(callback, "gs_session");
    expect(session).toContain("HttpOnly; SameSite=Lax; Max-Age=43200");
    expect(setCookie(callback, "gs_oidc")).toContain("Max-Age=0");

    const cookie = `gs_session=${cookieValue(session)}`;
    expect(await (await browser("/", { cookie })).text()).toContain("/schedules.js");
    const meta = await (await browser("/api/meta", { cookie })).json();
    expect(meta.session).toMatchObject({ method: "oidc", label: "Signed in as Ada Lovelace" });

    const tokenSignIn = await browser("/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) });
    expect(tokenSignIn.status).toBe(303);
    const tokenCookie = `gs_session=${cookieValue(setCookie(tokenSignIn, "gs_session"))}`;
    expect((await (await browser("/api/meta", { cookie: tokenCookie })).json()).session.method).toBe("token");
  });

  test("system sign-in issues a WebKit session only for the original verifier and only once", async () => {
    await setup();
    const verifier = "v".repeat(43);
    const nativeChallenge = createHash("sha256").update(verifier).digest("base64url");
    const { callback } = await signIn(ADA, { nativeChallenge });
    expect(callback.status).toBe(302);
    expect(setCookie(callback, "gs_session")).toBeUndefined();
    const handoff = new URL(callback.headers.get("location")!);
    expect([handoff.protocol, handoff.host, handoff.pathname]).toEqual(["house.thezoo.githubscheduler:", "sign-in", ""]);
    expect(handoff.searchParams.get("state")).toBe(nativeChallenge);
    const exchange = (proof: string) => h.app.fetch(new Request("http://scheduler.test/auth/native/exchange", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: handoff.searchParams.get("code"), verifier: proof }),
    }));
    expect((await exchange("w".repeat(43))).status).toBe(401);
    const signedIn = await exchange(verifier);
    const cookie = `gs_session=${cookieValue(setCookie(signedIn, "gs_session"))}`;
    expect((await (await browser("/api/meta", { cookie })).json()).session.name).toBe(ADA.name);
    expect((await exchange(verifier)).status).toBe(401);
  });

  test("an expired phone handoff cannot establish a session", async () => {
    await setup();
    const verifier = "x".repeat(43);
    const { callback } = await signIn(ADA, { nativeChallenge: createHash("sha256").update(verifier).digest("base64url") });
    const code = new URL(callback.headers.get("location")!).searchParams.get("code");
    h.clock.advance(MINUTE);
    const res = await h.app.fetch(new Request("http://scheduler.test/auth/native/exchange", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, verifier }),
    }));
    expect(res.status).toBe(401);
    expect(setCookie(res, "gs_session")).toBeUndefined();
  });

  test("a single sign-on session is not kept going by use: after twelve hours the provider is asked again, so a removal from the group takes effect", async () => {
    await setup();
    const { callback } = await signIn(ADA);
    const cookie = `gs_session=${cookieValue(setCookie(callback, "gs_session"))}; gs_sso=1`;
    h.clock.advance(11 * 60 * MINUTE);
    const active = await browser("/", { cookie });
    expect([active.status, setCookie(active, "gs_session")]).toEqual([200, undefined]);
    h.clock.advance(2 * 60 * MINUTE);
    const lapsed = await browser("/", { cookie });
    expect(lapsed.status).toBe(302);
    expect(new URL(lapsed.headers.get("location")!).searchParams.get("prompt")).toBe("none");
  });

  test("returning after the old SSO cutoff refreshes server-side across restarts", async () => {
    await setup();
    idp.refreshable = true;
    const { callback } = await signIn(ADA);
    const cookie = `gs_session=${cookieValue(setCookie(callback, "gs_session"))}; gs_sso=1`;
    for (let visit = 0; visit < 2; visit++) {
      h.clock.advance(13 * 60 * MINUTE);
      h.restart();
      const page = await browser("/", { cookie });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("/schedules.js");
    }
    expect(setCookie(callback, "gs_session")).toContain("Max-Age=2592000");
  });

  test("an existing session loses API access when the provider removes its allowed groups", async () => {
    await setup();
    idp.refreshable = true;
    const { callback } = await signIn(ADA);
    const cookie = `gs_session=${cookieValue(setCookie(callback, "gs_session"))}`;
    idp.groupsOverride = [];
    h.clock.advance(2 * MINUTE);
    expect((await browser("/api/meta", { cookie })).status).toBe(401);
  });

  test("a provider outage leaves operator-token sign-in available without losing the SSO session", async () => {
    await setup();
    idp.refreshable = true;
    const { callback } = await signIn(ADA);
    const cookie = `gs_session=${cookieValue(setCookie(callback, "gs_session"))}`;
    h.clock.advance(13 * 60 * MINUTE);
    idp.userInfoUnavailable = true;
    const outage = await browser("/", { cookie });
    expect(outage.status).toBe(503);
    expect(await outage.text()).toContain('action="/login"');
    expect((await browser("/api/meta", { cookie })).status).toBe(503);
    idp.userInfoUnavailable = false;
    const recovered = await browser("/", { cookie });
    expect(await recovered.text()).toContain("/schedules.js");
  });

  test.each(["expired", "missing", "legacy"])("an %s local session is restored through the still-valid provider session", async (local) => {
    await setup();
    const { callback } = await signIn(ADA);
    const oldSession = `gs_session=${cookieValue(setCookie(callback, "gs_session"))}`;
    const upgraded = local === "legacy" ? await browser("/", { cookie: oldSession }) : callback;
    const hint = `gs_sso=${cookieValue(setCookie(upgraded, "gs_sso"))}`;
    h.clock.advance(30 * 24 * 60 * MINUTE);
    h.restart();
    const cookie = local === "missing" ? hint : `${hint}; ${oldSession}`;
    const returning = await browser("/history?schedule=7&limit=25", { cookie });
    expect(returning.status).toBe(302);
    const authorize = new URL(returning.headers.get("location")!);
    expect(authorize.searchParams.get("prompt")).toBe("none");
    const back = new URL(idp.approve(authorize.href, ADA));
    const restored = await browser(back.pathname + back.search, { cookie: `gs_oidc=${cookieValue(setCookie(returning, "gs_oidc"))}` });
    expect(restored.status).toBe(200);
    expect(await restored.text()).toContain('content="0;url=/history?schedule=7&amp;limit=25"');
    const fresh = `gs_session=${cookieValue(setCookie(restored, "gs_session"))}`;
    expect((await browser("/api/meta", { cookie: fresh })).status).toBe(200);
    expect(setCookie(restored, "gs_session")).toContain("Max-Age=43200");
    expect(setCookie(restored, "gs_sso")).toContain("HttpOnly; SameSite=Lax");
  });

  test.each(["login_required", "interaction_required", "consent_required", "access_denied"])("silent %s returns to login once and clears automatic recovery", async (error) => {
    await setup();
    const returning = await browser("/tokens", { cookie: "gs_sso=1" });
    expect(returning.status).toBe(302);
    const authorize = new URL(returning.headers.get("location")!);
    const callback = await browser(`/auth/oidc/callback?${new URLSearchParams({ error, state: authorize.searchParams.get("state")! })}`, {
      cookie: `gs_oidc=${cookieValue(setCookie(returning, "gs_oidc"))}`,
    });
    expect(callback.status).toBe(401);
    expect(await callback.text()).toContain('action="/login"');
    expect(setCookie(callback, "gs_session")).toBeUndefined();
    expect(setCookie(callback, "gs_sso")).toContain("Max-Age=0");
    expect((await browser("/tokens")).status).toBe(200);
    expect((await browser("/tokens")).headers.get("location")).toBeNull();
  });

  test("silent recovery still enforces current groups and consumes state", async () => {
    await setup();
    const start = await browser("/", { cookie: "gs_sso=1" });
    expect(start.status).toBe(302);
    const back = new URL(idp.approve(start.headers.get("location")!, { ...ADA, groups: ["viewers"] }));
    const cookie = `gs_oidc=${cookieValue(setCookie(start, "gs_oidc"))}`;
    const denied = await browser(back.pathname + back.search, { cookie });
    expect(denied.status).toBe(403);
    expect(setCookie(denied, "gs_session")).toBeUndefined();
    expect(setCookie(denied, "gs_sso")).toContain("Max-Age=0");
    expect((await browser(back.pathname + back.search, { cookie })).status).toBe(401);
  });

  test.each(["/logout", "/login"])("%s clears SSO recovery while preserving the operator path", async (path) => {
    await setup();
    const { callback } = await signIn(ADA);
    const res = await browser(path, { method: "POST", cookie: `gs_session=${cookieValue(setCookie(callback, "gs_session"))}; gs_sso=1`,
      ...(path === "/login" ? { body: new URLSearchParams({ token: OPERATOR_TOKEN }) } : {}),
    });
    expect(res.status).toBe(303);
    expect(setCookie(res, "gs_sso")).toContain("Max-Age=0");
    expect(setCookie(res, "gs_oidc")).toContain("Max-Age=0");
    const cookie = `gs_session=${cookieValue(setCookie(res, "gs_session"))}`;
    h.clock.advance(30 * 24 * 60 * MINUTE);
    expect(await (await browser("/", { cookie })).text()).toContain('action="/login"');
  });

  test("an SSO hint grants no API or MCP access, and a provider outage remains recoverable", async () => {
    await setup();
    for (const path of ["/api/meta", "/api/schedules", "/mcp"]) {
      const res = await browser(path, { cookie: "gs_sso=1" });
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
    }
    idp.stop();
    const unavailable = await browser("/history", { cookie: "gs_sso=1" });
    expect(unavailable.status).toBe(502);
    expect(setCookie(unavailable, "gs_sso")).toContain("Max-Age=0");
    expect(await unavailable.text()).toContain('action="/login"');
    expect((await browser("/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) })).status).toBe(303);
  });

  test.each([
    { name: "a mismatched state", opts: { tamper: (u: URL) => u.searchParams.set("state", "forged") } },
    { name: "missing login state", opts: { withoutCookie: true } },
    { name: "login state older than ten minutes", opts: { delayMs: 10 * MINUTE + 1000 } },
    { name: "a nonce mismatch", opts: { fault: { nonce: "other-nonce" } } },
    { name: "an ID token signed by an unpublished key", opts: { fault: { foreignKey: true } } },
    { name: "an ID token from another issuer", opts: { fault: { issuer: "http://issuer.example.test" } } },
    { name: "an ID token for another client", opts: { fault: { audience: "another-client" } } },
    { name: "an expired ID token", opts: { fault: { expired: true } } },
  ])("rejects $name without a session", async ({ opts }) => {
    await setup();
    const { callback } = await signIn(ADA, opts);
    expect(callback.status).toBe(401);
    expect(setCookie(callback, "gs_session")).toBeUndefined();
  });

  test("login state is single-use, and a user outside the allowed groups is refused", async () => {
    await setup();
    // Two valid codes for one authorization request: only the first callback may use its login state.
    const start = await browser("/auth/oidc/login");
    const cookie = `gs_oidc=${cookieValue(setCookie(start, "gs_oidc"))}`;
    const [first, second] = [0, 1].map(() => new URL(idp.approve(start.headers.get("location")!, ADA)));
    const accepted = await browser(first!.pathname + first!.search, { cookie });
    expect(setCookie(accepted, "gs_session")).toBeDefined();
    const reused = await browser(second!.pathname + second!.search, { cookie });
    expect(reused.status).toBe(401);
    expect(setCookie(reused, "gs_session")).toBeUndefined();

    const { callback } = await signIn({ ...ADA, sub: "user-eve", groups: ["viewers"] });
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("not allowed");
    expect(setCookie(callback, "gs_session")).toBeUndefined();
  });

  test("an unreachable provider leaves token sign-in and readiness working", async () => {
    await setup();
    idp.stop();
    const start = await browser("/auth/oidc/login");
    expect(start.status).toBe(502);
    expect(await start.text()).toContain("Pocket ID is unavailable");
    expect((await browser("/login", { method: "POST", body: new URLSearchParams({ token: OPERATOR_TOKEN }) })).status).toBe(303);
    expect((await browser("/readyz")).status).toBe(200);
  });

  test("provider tokens are not API credentials, and no credential reaches logs, responses or assets", async () => {
    await setup();
    const { callback } = await signIn(ADA);
    const cookie = `gs_session=${cookieValue(setCookie(callback, "gs_session"))}`;
    await signIn(ADA, { fault: { nonce: "other-nonce" } });
    const [idToken, accessToken] = idp.issued.slice(-2);
    for (const token of [idToken, accessToken]) {
      const res = await h.app.fetch(new Request("http://scheduler.test/api/schedules", { headers: { authorization: `Bearer ${token}` } }));
      expect(res.status).toBe(401);
    }

    const bodies = [await callback.text(), callback.headers.getSetCookie().join("\n")];
    for (const path of ["/", "/api/meta", "/api/schedules", "/app.js", "/style.css"]) bodies.push(await (await browser(path, { cookie })).text());
    bodies.push(await (await browser("/")).text());
    const exposed = [...bodies, ...h.logs].join("\n");
    expect(idp.issued.length).toBeGreaterThan(5);
    for (const credential of [idp.clientSecret, ...idp.issued]) expect(exposed).not.toContain(credential);
    expect(h.logs.some((l) => l.includes('"msg":"Sign-in"') && l.includes('"subject":"user-ada"') && l.includes('"outcome":"accepted"'))).toBe(true);
  });
});

describe("OIDC configuration", () => {
  const base = { OPERATOR_TOKEN, FAKE_GITHUB: "1" };
  const oidc = {
    OIDC_ISSUER_URL: "https://sso.example.test",
    OIDC_CLIENT_ID: "client",
    OIDC_CLIENT_SECRET: "client-secret-value",
    PUBLIC_URL: "https://scheduler.example.test",
    OIDC_ALLOWED_GROUPS: "admins",
  };
  const error = (env: Record<string, string>) => {
    try {
      loadConfig({ ...base, ...env });
    } catch (err) {
      if (err instanceof ConfigError) return err.message;
      throw err;
    }
    return null;
  };

  test("partial or groupless configuration fails startup naming what is missing, without secret values", () => {
    const partial = error({ OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, OIDC_CLIENT_SECRET: oidc.OIDC_CLIENT_SECRET });
    expect(partial).toContain("OIDC_CLIENT_ID");
    expect(partial).toContain("PUBLIC_URL");
    expect(partial).toContain("OIDC_ALLOWED_GROUPS");
    expect(partial).not.toContain(oidc.OIDC_CLIENT_SECRET);
    expect(error({ ...oidc, OIDC_ALLOWED_GROUPS: " , " })).toContain("OIDC_ALLOWED_GROUPS must list at least one group");
    expect(error({ ...oidc, OIDC_ISSUER_URL: "http://sso.example.test" })).toContain("OIDC_ISSUER_URL must be an https URL");
    expect(loadConfig(base).oidc).toBeNull();
  });

  test("the client secret can come from a file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ghs-oidc-"));
    try {
      writeFileSync(join(dir, "secret"), "from-file-secret\n");
      const { OIDC_CLIENT_SECRET: _, ...rest } = oidc;
      const config = loadConfig({ ...base, ...rest, OIDC_CLIENT_SECRET_FILE: join(dir, "secret") });
      expect(config.oidc).toMatchObject({ clientSecret: "from-file-secret", allowedGroups: ["admins"], publicUrl: "https://scheduler.example.test" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
