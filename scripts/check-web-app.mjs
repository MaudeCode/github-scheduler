// Run with Bun so the disposable API harness can be imported. Browser binaries belong to Playwright.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { harness, OPERATOR_TOKEN } from "../test/harness.ts";

if (!process.env.PLAYWRIGHT_CORE) throw new Error("Set PLAYWRIGHT_CORE to an installed playwright-core package directory");
const { chromium, webkit } = await import(pathToFileURL(`${process.env.PLAYWRIGHT_CORE}/index.mjs`).href);
const out = process.argv[2] ?? "/tmp/github-scheduler-web-app";
mkdirSync(out, { recursive: true });
const h = harness({ realTime: true });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: h.app.fetch });
const origin = `http://127.0.0.1:${server.port}`;
const schedule = await h.createSchedule({ name: "Talaria Nightly" });
await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
await h.call("POST", "/api/tokens", { name: "Factory integration agent", permissions: { read: "all", edit: "all", pause: "all", trigger: "all", delete: "all", attempts: "all", create: true }, repositories: ["example-org/api", "example-org/web"] });
const sizes = [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585], [1440, 900]];
try {
  for (const [engine, type] of Object.entries({ chromium, webkit })) {
    const browser = await type.launch(engine === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    try {
      const context = await browser.newContext({ isMobile: true, hasTouch: true, colorScheme: "dark" });
      const page = await context.newPage();
      const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      // Hold the real event stream pending: return must refresh even before it reconnects.
      await page.route("**/api/events", () => {});
      await page.goto(origin);
      await page.locator("#token").fill(OPERATOR_TOKEN);
      await Promise.all([page.waitForURL(origin + "/"), page.getByRole("button", { name: "Sign in", exact: true }).click()]);
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        for (const path of ["/", "/history", "/tokens"]) {
          await page.goto(origin + path);
          const label = page.locator('nav [aria-current="page"] span');
          assert(await label.isVisible(), `${engine} ${width} ${path}: current page must have a visible label`);
          const geometry = await page.evaluate(() => ({
            width: document.documentElement.scrollWidth,
            viewport: innerWidth,
            bar: document.querySelector(".side").getBoundingClientRect().height,
            control: document.querySelector("nav a").getBoundingClientRect().height,
          }));
          assert(geometry.width <= geometry.viewport, `${engine} ${width} ${path}: horizontal overflow`);
          if (width <= 1100) assert(geometry.bar <= geometry.control + 20, `${engine} ${width} ${path}: enlarged top bar`);
          if (cdp && width <= 1100) {
            // The browser owns the safe content viewport. Raw insets must not pad it a second time.
            await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 80, right: 84, bottom: 34, left: 0 } });
            const insetBar = await page.locator(".side").boundingBox();
            assert.equal(insetBar?.height, geometry.bar, `${width} ${path}: reported insets enlarged navigation`);
            assert.equal(insetBar?.y, 0, `${width} ${path}: reported insets moved navigation`);
            await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, right: 0, bottom: 0, left: 0 } });
          }
          await page.screenshot({ path: `${out}/${engine}-${width}-${path.slice(1) || "schedules"}.png`, fullPage: true });
          if (path === "/history") continue;
          await page.locator(path === "/" ? "#new-schedule" : "#new-token").click();
          const footer = await page.locator("#editor .actions").boundingBox();
          assert(footer && footer.y >= 0 && footer.y + footer.height <= height, `${engine} ${width} ${path}: editor footer outside viewport`);
          assert(await page.locator("#editor .dialog-body").evaluate(el => el.clientHeight > 0), "Editor body must remain scrollable");
          assert(await page.locator("#editor .dialog-body").evaluate(el => el.scrollWidth <= el.clientWidth), "Editor fields must fit without horizontal scrolling");
          if (width === 594) await page.screenshot({ path: `${out}/${engine}-landscape-${path === "/" ? "schedule" : "token"}-editor.png` });
          await page.locator("#editor [data-cancel]").first().click();
        }
        console.log(`${engine} ${width}x${height}: navigation, content and editor fit`);
      }
      await page.goto(origin + "/");
      await page.locator("#new-schedule").click();
      await page.locator("#f-name").fill("Unfinished edit");
      const renamed = `${engine} resumed`;
      await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: renamed });
      const refresh = page.waitForResponse(origin + "/api/schedules");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await refresh;
      await page.getByRole("link").filter({ hasText: renamed }).waitFor();
      await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: `${renamed} restored` });
      const restore = page.waitForResponse(origin + "/api/schedules");
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      await restore;
      await page.getByRole("link").filter({ hasText: `${renamed} restored` }).waitFor();
      assert.equal(await page.locator("#f-name").inputValue(), "Unfinished edit", "Return must preserve the open editor");
      assert(await page.locator("#editor").isVisible(), "Return must preserve the dialog");
      assert.deepEqual(errors, [], "No browser errors");
      console.log(`${engine}: visible return and page restoration refresh without an event connection`);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.stop(true);
  h.cleanup();
}
