import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../src/app";
import { ConfigError, loadConfig } from "../src/config";
import { DatabaseUnavailable } from "../src/database";
import { FakeOidc, type FakeUser, type TokenFault } from "./fake-oidc";
import { MINUTE, OPERATOR_TOKEN, harness, type Harness } from "./harness";

let h: Harness;
let idp: FakeOidc;
afterEach(async () => {
  await h?.cleanup();
  idp?.stop();
});

const ADA: FakeUser = { sub: "user-ada", name: "Ada Lovelace", email: "ada@example.test", groups: ["scheduler-admins"] };

async function setup() {
  idp = await FakeOidc.start();
  h = await harness({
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
function browser(path: string, init: { cookie?: string; method?: string; body?: BodyInit; userAgent?: string; app?: App } = {}) {
  const headers: Record<string, string> = { ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.userAgent ? { "user-agent": init.userAgent } : {}) };
  return (init.app ?? h.app).fetch(new Request(`http://scheduler.test${path}`, { method: init.method ?? "GET", headers, body: init.body }));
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
    const loginPage = await (await browser("/login")).text();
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
      await h.restart();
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
    await h.restart();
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

  /** Deliver the provider's redirect back for the sign-in `start` began. */
  const callbackFor = (start: Response, back: string) => browser(new URL(back).pathname + new URL(back).search, { cookie: `gs_oidc=${cookieValue(setCookie(start, "gs_oidc"))}` });

  test.each([
    { visit: "fresh", cookie: undefined },
    { visit: "remembered", cookie: "gs_sso=1" },
  ])("a $visit browser asks the provider silently first and returns to the requested page and query", async ({ cookie }) => {
    await setup();
    const start = await browser("/history?schedule=7&limit=25", { cookie });
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${idp.issuer}/authorize`);
    expect(authorize.searchParams.get("prompt")).toBe("none");
    const restored = await callbackFor(start, idp.approve(authorize.href, ADA));
    expect(restored.status).toBe(200);
    expect(await restored.text()).toContain('content="0;url=/history?schedule=7&amp;limit=25"');
    expect(cookieValue(setCookie(restored, "gs_sso"))).toBe("1");
    const signedIn = `gs_session=${cookieValue(setCookie(restored, "gs_session"))}`;
    const stays = await browser("/history?schedule=7&limit=25", { cookie: signedIn });
    expect([stays.status, stays.headers.get("location")]).toEqual([200, null]);
  });

  test("when the provider requires login, one interactive sign-in follows and returns to the requested page", async () => {
    await setup();
    const start = await browser("/runs?repository=example-org/api");
    const silent = await callbackFor(start, idp.refuse(start.headers.get("location")!, "login_required"));
    expect(silent.status).toBe(302);
    const interactive = new URL(silent.headers.get("location")!);
    expect(`${interactive.origin}${interactive.pathname}`).toBe(`${idp.issuer}/authorize`);
    expect(interactive.searchParams.get("prompt")).toBeNull();
    expect(interactive.searchParams.get("state")).not.toBe(new URL(start.headers.get("location")!).searchParams.get("state"));
    const signedIn = await callbackFor(silent, idp.approve(interactive.href, ADA));
    expect(signedIn.status).toBe(200);
    expect(await signedIn.text()).toContain('content="0;url=/runs?repository=example-org/api"');
    expect(cookieValue(setCookie(signedIn, "gs_sso"))).toBe("1");
  });

  // access_denied is the person cancelling; login_required again shows the interactive attempt cannot start another.
  test.each(["access_denied", "login_required"])("an interactive sign-in answered with %s ends at manual login without another redirect", async (error) => {
    await setup();
    const start = await browser("/tokens");
    const interactive = await callbackFor(start, idp.refuse(start.headers.get("location")!, "login_required"));
    const failed = await callbackFor(interactive, idp.refuse(interactive.headers.get("location")!, error));
    expect(failed.status).toBe(401);
    expect(await failed.text()).toContain('action="/login"');
    expect(setCookie(failed, "gs_session")).toBeUndefined();
    const manual = `gs_sso=${cookieValue(setCookie(failed, "gs_sso"))}`;
    expect(manual).toBe("gs_sso=0");
    const next = await browser("/tokens", { cookie: manual });
    expect([next.status, next.headers.get("location")]).toEqual([200, null]);
    expect(await next.text()).toContain('href="/auth/oidc/login"');
  });

  test.each(["interaction_required", "consent_required", "access_denied"])("silent %s returns to manual login once", async (error) => {
    await setup();
    const returning = await browser("/tokens", { cookie: "gs_sso=1" });
    const callback = await callbackFor(returning, idp.refuse(returning.headers.get("location")!, error));
    expect(callback.status).toBe(401);
    expect(await callback.text()).toContain('action="/login"');
    expect(setCookie(callback, "gs_session")).toBeUndefined();
    expect(cookieValue(setCookie(callback, "gs_sso"))).toBe("0");
    const next = await browser("/tokens", { cookie: "gs_sso=0" });
    expect([next.status, next.headers.get("location")]).toEqual([200, null]);
  });

  test("the manual-login URL shows both choices without starting SSO, and token-only, phone and API requests never redirect", async () => {
    await setup();
    for (const cookie of [undefined, "gs_sso=1"]) {
      const manual = await browser("/login", { cookie });
      expect([manual.status, manual.headers.get("location")]).toEqual([200, null]);
      const html = await manual.text();
      expect(html).toContain('href="/auth/oidc/login"');
      expect(html).toContain('action="/login"');
    }
    const phone = await browser("/", { userAgent: "Mozilla/5.0 SchedulerDuo/1.9" });
    expect([phone.status, phone.headers.get("location")]).toEqual([200, null]);
    idp.stop();
    await h.cleanup();
    h = await harness();
    for (const path of ["/", "/login"]) {
      const tokenOnly = await browser(path);
      expect([tokenOnly.status, tokenOnly.headers.get("location")]).toEqual([200, null]);
      expect(await tokenOnly.text()).not.toContain("/auth/oidc/login");
    }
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
    expect(cookieValue(setCookie(denied, "gs_sso"))).toBe("0");
    expect((await browser(back.pathname + back.search, { cookie })).status).toBe(401);
  });

  test.each(["/logout", "/login"])("%s chooses manual login while preserving the operator path", async (path) => {
    await setup();
    const { callback } = await signIn(ADA);
    const res = await browser(path, { method: "POST", cookie: `gs_session=${cookieValue(setCookie(callback, "gs_session"))}; gs_sso=1`,
      ...(path === "/login" ? { body: new URLSearchParams({ token: OPERATOR_TOKEN }) } : {}),
    });
    expect(res.status).toBe(303);
    expect(cookieValue(setCookie(res, "gs_sso"))).toBe("0");
    expect(setCookie(res, "gs_oidc")).toContain("Max-Age=0");
    const cookie = `gs_session=${cookieValue(setCookie(res, "gs_session"))}; gs_sso=0`;
    h.clock.advance(30 * 24 * 60 * MINUTE);
    const after = await browser("/", { cookie });
    expect([after.status, after.headers.get("location")]).toEqual([200, null]);
    expect(await after.text()).toContain('href="/auth/oidc/login"');
  });

  test.each([undefined, "gs_sso=1"])("API and MCP requests with cookie %p are refused without a redirect, and a provider outage ends at manual login", async (cookie) => {
    await setup();
    for (const path of ["/api/meta", "/api/schedules", "/mcp"]) {
      const res = await browser(path, { cookie });
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
    }
    idp.stop();
    const unavailable = await browser("/history", { cookie });
    expect(unavailable.status).toBe(502);
    expect(cookieValue(setCookie(unavailable, "gs_sso"))).toBe("0");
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
  ])("rejects $name without a session and stops automatic sign-in", async ({ opts }) => {
    await setup();
    const { callback } = await signIn(ADA, opts);
    expect(callback.status).toBe(401);
    expect(setCookie(callback, "gs_session")).toBeUndefined();
    expect(cookieValue(setCookie(callback, "gs_sso"))).toBe("0");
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

describe("two copies on one database", () => {
  async function pair(): Promise<[App, App]> {
    await setup();
    idp.refreshable = true;
    return [h.app, await h.start()];
  }

  /** Go to the provider from `app`: the cookie that ties the answer to this browser, and `answer`, which delivers one to a copy. */
  async function begin(app: App, nativeChallenge?: string) {
    const start = await browser("/auth/oidc/login" + (nativeChallenge ? `?native_challenge=${nativeChallenge}` : ""), { app });
    const id = cookieValue(setCookie(start, "gs_oidc"));
    const answer = (to: App) => {
      const back = new URL(idp.approve(start.headers.get("location")!, ADA));
      return browser(back.pathname + back.search, { app: to, cookie: `gs_oidc=${id}` });
    };
    return { id, answer };
  }
  const session = (res: Response) => `gs_session=${cookieValue(setCookie(res, "gs_session"))}`;
  const status = async (app: App, cookie: string) => (await browser("/api/meta", { app, cookie })).status;

  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const handoffCode = (callback: Response) => new URL(callback.headers.get("location")!).searchParams.get("code")!;
  const exchange = (app: App, code: string) =>
    app.fetch(new Request("http://scheduler.test/auth/native/exchange", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, verifier }) }));

  /** Resolves once `app` has read a session `n` more times. */
  function sessionReads(app: App, n: number): Promise<void> {
    const { store } = app;
    const read = store.getSession;
    const done = Promise.withResolvers<void>();
    store.getSession = async (...args) => {
      const answer = await read.apply(store, args);
      if (--n === 0) done.resolve();
      return answer;
    };
    return done.promise;
  }

  test("a sign-in started on one finishes on the other", async () => {
    const [a, b] = await pair();
    const callback = await (await begin(a)).answer(b);
    expect(callback.status).toBe(200);
    expect(await status(a, session(callback))).toBe(200);
  });

  test("the app's hand-off made on one is redeemed on the other", async () => {
    const [a, b] = await pair();
    const callback = await (await begin(a, challenge)).answer(b);
    expect(callback.status).toBe(302);
    const signedIn = await exchange(a, handoffCode(callback));
    expect(signedIn.status).toBe(200);
    expect(await status(b, session(signedIn))).toBe(200);
  });

  test("a sign-in and a hand-off both get at the same moment work once", async () => {
    const copies = await pair();
    // The provider approves twice, so only the sign-in having been used can refuse the second answer.
    const { answer } = await begin(copies[0]);
    expect((await Promise.all(copies.map(answer))).map((res) => res.status).sort()).toEqual([200, 401]);
    const code = handoffCode(await (await begin(copies[0], challenge)).answer(copies[0]));
    expect((await Promise.all(copies.map((app) => exchange(app, code)))).map((res) => res.status).sort()).toEqual([200, 401]);
  });

  test("what a sign-in waits with is stored under a hash, gone once used or expired, and never logged", async () => {
    const [a] = await pair();
    const waiting = async () => JSON.stringify(await h.sql("SELECT * FROM sign_ins"));
    const { id, answer } = await begin(a, challenge);
    expect(await waiting()).toContain(createHash("sha256").update(id).digest("hex"));
    expect(await waiting()).not.toContain(id);
    const code = handoffCode(await answer(a));
    expect(await waiting()).toContain(ADA.sub);
    expect(await waiting()).not.toContain(code);
    await exchange(a, code);
    expect(await waiting()).toBe("[]");

    await begin(a);
    h.clock.advance(10 * MINUTE);
    await h.tick();
    expect(await waiting()).toBe("[]");
    for (const secret of [id, code, verifier, ...idp.issued]) expect(h.logs.join("\n")).not.toContain(secret);
  });

  test("requests to both as a session needs renewal cause one renewal, and both succeed", async () => {
    const [a, b] = await pair();
    const cookie = session(await (await begin(a)).answer(a));
    h.clock.advance(5 * MINUTE);
    const provider = idp.holdNext("/token");
    const first = status(a, cookie);
    await provider.captured;
    const read = sessionReads(b, 1);
    const second = status(b, cookie);
    await read;
    provider.release();
    expect(await Promise.all([first, second])).toEqual([200, 200]);
    expect(idp.renewals).toBe(1);
  });

  test("a copy that read a session just before the other renewed it does not use the old tokens again", async () => {
    const [a, b] = await pair();
    const cookie = session(await (await begin(a)).answer(a));
    h.clock.advance(5 * MINUTE);
    const claim = b.store.claimRenewal;
    b.store.claimRenewal = async (...args) => {
      expect(await status(a, cookie)).toBe(200);
      return claim.apply(b.store, args);
    };
    expect(await status(b, cookie)).toBe(200);
    expect(idp.renewals).toBe(1);
  });

  test("a copy that stops while renewing holds the next renewal up for 30 seconds, and coming back late uses that one", async () => {
    const [a, b] = await pair();
    const cookie = session(await (await begin(a)).answer(a));
    h.clock.advance(5 * MINUTE);
    const provider = idp.holdNext("/token");
    const stopped = status(a, cookie);
    await provider.captured;

    const waiting = sessionReads(b, 4);
    const next = status(b, cookie);
    await Promise.race([waiting, next]);
    h.clock.advance(29_999);
    await Promise.race([sessionReads(b, 2), next]);
    expect(idp.renewals).toBe(0);
    h.clock.advance(1);
    expect(await next).toBe(200);
    expect(idp.renewals).toBe(1);

    provider.release();
    expect(await stopped).toBe(200);
    expect(await status(b, cookie)).toBe(200);
  });

  test("a check that ends after the other's renewal does not put the old tokens back", async () => {
    const [a, b] = await pair();
    const cookie = session(await (await begin(a)).answer(a));
    h.clock.advance(4 * MINUTE);
    const provider = idp.holdNext("/userinfo");
    const slow = status(a, cookie);
    await provider.captured;
    h.clock.advance(MINUTE);
    expect(await status(b, cookie)).toBe(200);
    provider.release();
    expect(await slow).toBe(200);
    h.clock.advance(5 * MINUTE);
    expect(await status(b, cookie)).toBe(200);
  });

  test.each(["signing out", "the provider"])("a session ended by %s on one is over on the other", async (by) => {
    const [a, b] = await pair();
    const cookie = session(await (await begin(a)).answer(a));
    expect(await status(b, cookie)).toBe(200);
    if (by === "signing out") await browser("/logout", { app: a, method: "POST", cookie });
    else {
      idp.endSessions();
      h.clock.advance(5 * MINUTE);
      expect(await status(a, cookie)).toBe(401);
    }
    expect(await status(b, cookie)).toBe(401);
    expect(await h.sql("SELECT * FROM sessions")).toEqual([]);
  });

  test("a sign-in the database can't take is not blamed on the provider, and leaves automatic sign-in on", async () => {
    await setup();
    h.app.store.saveSignIn = () => Promise.reject(new DatabaseUnavailable("gone"));
    const res = await browser("/");
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("The database is unavailable");
    expect(setCookie(res, "gs_sso")).toBeUndefined();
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
