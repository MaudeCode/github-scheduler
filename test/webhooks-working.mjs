import assert from "node:assert/strict";
import { DEMO_REPOSITORIES, tagList } from "../src/fake-github";
import { deliver, harness, OPERATOR_TOKEN } from "./harness";

const MINUTE = 60_000;
const UNREADABLE = tagList(/** @type {string} */ (DEMO_REPOSITORIES.at(-1)));

/**
 * What webhooks that are working change in the browser: the Webhook page says whether they are, and why not, and an
 * idle page stops asking while it is told of every change. It has a server of its own, whose scheduler loop it runs.
 * @param {import("playwright-core").Browser} browser @param {number[][]} sizes @param {(state: string, width: number) => string} shot Where a screenshot goes. */
export async function checkWebhooksWorking(browser, sizes, shot) {
  const h = await harness({ realTime: true, demo: true, env: { DISPATCH_TIMEOUT_SECONDS: "10" } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => h.app.fetch(req) });
  const origin = `http://localhost:${server.port}`;
  const context = await browser.newContext({ colorScheme: "dark" });
  const loop = async () => {
    await h.tick();
    await h.app.drain();
  };
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/login`);
    await page.locator("#token").fill(OPERATOR_TOKEN);
    await Promise.all([page.waitForURL(`${origin}/`), page.getByRole("button", { name: "Sign in", exact: true }).click()]);

    /** The page says this, at every size. @param {string} state @param {string} badge @param {string | null} found */
    const says = async (state, badge, found) => {
      await page.locator("#w-facts .badge", { hasText: badge }).waitFor();
      if (found) await page.locator("#w-facts .sub", { hasText: found }).waitFor();
      else assert.equal(await page.locator("#w-facts dt", { hasText: "Last catch-up" }).count(), 0, `${state}: there has been no catch-up`);
      await page.locator("#w-events .badge").first().waitFor();
      for (const [width, height] of /** @type {[number, number][]} */ (sizes)) {
        await page.setViewportSize({ width, height });
        assert(await page.locator("#w-facts dd, .page-head button").evaluateAll((all) => all.every((e) => !e.checkVisibility() || e.getBoundingClientRect().right <= innerWidth)), `${state} ${width}: the webhook's facts run off the screen`);
        await page.screenshot({ path: shot(state, width), animations: "disabled" });
      }
    };
    await loop();
    await page.goto(`${origin}/webhook`);
    await says("events-missing", "Events missing", "1 failed delivery. What it was about was read again.");
    h.fake.allEventsAt = 0;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // back from the App's settings
    await says("working", "Working", "1 failed delivery");

    // Idle pages. Their clock stands still, so what they ask for is what a timer had them ask.
    h.fake.refusedReads.delete(UNREADABLE);
    let held = /** @type {(import("playwright-core").Route)[] | null} */ (null);
    await context.route("**/api/events*", (route) => (held ? void held.push(route) : route.continue()));
    /** @param {string} path @param {string} read @param {(tab: import("playwright-core").Page, asked: (ms: number) => Promise<number>) => Promise<void>} check */
    const idle = async (path, read, check) => {
      const tab = await context.newPage();
      try {
        const now = Date.now();
        await tab.clock.install({ time: new Date(now) });
        await tab.clock.pauseAt(new Date(now + 1_000));
        await Promise.all([tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/events"), tab.goto(origin + path)]);
        await tab.locator(".checked", { hasText: "Checked" }).waitFor();
        await tab.waitForLoadState("networkidle");
        let reads = 0;
        tab.on("request", (r) => void (new URL(r.url()).pathname === read && reads++));
        await check(tab, async (ms) => {
          reads = 0;
          await tab.clock.fastForward(ms);
          await tab.evaluate(() => fetch("/api/meta").then((r) => r.text())); // after whatever the timer started
          await tab.waitForLoadState("networkidle");
          return reads;
        });
      } finally {
        await tab.close();
      }
    };
    for (const [path, read] of /** @type {const} */ ([["/releases?repository=example-org/api", "/api/releases"], ["/runs?repository=acme-labs/docs", "/api/runs"]])) {
      await idle(path, read, async (tab, asked) => {
        assert.equal(await asked(10 * MINUTE), 0, `${path}: an idle page that is told of every change asks nothing`);
        held = [];
        h.app.endStreams();
        await tab.locator("#live-status", { hasText: "Reconnecting" }).waitFor({ state: "attached" });
        assert(await asked(MINUTE) > 0, `${path}: without its stream it asks within a minute`);
        while (!held.length) await tab.waitForTimeout(50); // the browser's own retry
        const waiting = held;
        held = null;
        for (const route of waiting) await route.continue().catch(() => {}); // one may be of a page since closed
        await tab.locator("#live-status").waitFor({ state: "detached" });
        await tab.waitForLoadState("networkidle");
        assert.equal(await asked(10 * MINUTE), 0, `${path}: it stops asking once the stream is back`);
      });
    }
    h.fake.refusedReads.add(UNREADABLE);
    await h.call("GET", `/api/releases?repository=${DEMO_REPOSITORIES.at(-1)}&fresh=1`);
    await h.sql("UPDATE page_snapshots SET checked_at = 1 WHERE kind = 'release'");
    await idle("/releases?repository=example-org/api", "/api/releases", async (_, asked) => {
      assert(await asked(MINUTE) > 0, "a page with a row that could not be read keeps asking");
    });

    await h.restart();
    h.fake.faults.deliveries.push({ kind: "status", status: 500, body: { message: "Server Error" } });
    await loop();
    await page.goto(`${origin}/webhook`);
    await says("failed", "Catch-up failed", "Listing webhook deliveries failed: HTTP 500 Server Error");
    await page.locator("#turn-off").click();
    await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
    assert.notEqual(await h.app.store.getWebhook(), null, "cancelling the question keeps the webhook on");
    await page.locator("#turn-off").click();
    await page.locator("#ask-submit").waitFor();
    await page.screenshot({ path: shot("turn-off", page.viewportSize()?.width ?? 0), animations: "disabled" });
    await page.locator("#ask-submit").click();
    await page.getByText("No webhook yet").waitFor();
    assert.equal(await page.locator("#turn-off:visible").count(), 0, "a webhook that is off can't be turned off");
    await page.getByRole("button", { name: "Make a secret" }).click();
    await says("unheard", "No delivery yet", null);
    await deliver(h, (await h.app.store.getWebhook())?.secret ?? "", "ping", {});
    await says("catching-up", "Catching up", null);
  } finally {
    await context.close();
    server.stop(true);
    await h.cleanup();
  }
}
