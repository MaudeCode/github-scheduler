import assert from "node:assert/strict";
import { seedDemo } from "../src/demo";
import { DEMO_REPOSITORIES } from "../src/fake-github";

const HOUR = 3_600_000;
const STALE = /** @type {string} */ (DEMO_REPOSITORIES.at(-1));
const RUNS = "example-org/api";

/**
 * A saved answer says it is being checked, then how old it is: its true age when it could not be read again, on the
 * row too. The pages' own reads are answered here, so nothing the server saved changes.
 * @param {import("playwright-core").BrowserContext} signedIn @param {string} origin @param {import("./harness").Harness} h */
export async function checkAnswerAge(signedIn, origin, h) {
  await seedDemo(h.app, h.fake, Date.now()); // puts the old release view back if a step before this one deleted what was saved
  const context = await /** @type {import("playwright-core").Browser} */ (signedIn.browser()).newContext({ storageState: await signedIn.storageState(), viewport: { width: 951, height: 585 } });
  /** @param {number} ahead How far this page's clock is ahead of the server's. */
  async function open(ahead) {
    const tab = await context.newPage();
    await tab.clock.install({ time: new Date(Date.now() + ahead) });
    await tab.route("**/api/events*", () => {});
    const line = () => tab.evaluate(() => document.querySelector(".checked")?.textContent ?? null);
    const says = async (/** @type {string} */ text, /** @type {string} */ why) => {
      await tab.waitForFunction((t) => document.querySelector(".checked")?.textContent === t, text).catch(async () => assert.equal(await line(), text, why));
    };
    /** Where everything around the line is. */
    const places = () => tab.evaluate(() => [...document.querySelectorAll(".page-head > :not(.checked), .detail-bar .button, .detail-bar button, .detail-title h2, .hero .big, .list-pane .pick-list a")]
      .filter((e) => e.checkVisibility()).map((e) => (({ x, y, height }) => [x, y, height])(e.getBoundingClientRect())));
    const again = () => tab.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return { tab, line, says, places, again };
  }
  /** Hold the next read of `url` until it is answered. @param {import("playwright-core").Page} tab @param {(url: URL) => boolean} url */
  async function hold(tab, url) {
    const held = /** @type {PromiseWithResolvers<import("playwright-core").Route>} */ (Promise.withResolvers());
    await tab.route(url, (route) => held.resolve(route), { times: 1 });
    return held.promise;
  }

  try {
    {
      const { tab, line, says, places, again } = await open(0);
      const isRead = (/** @type {URL} */ url) => url.pathname === "/api/releases" && url.searchParams.get("repository") === STALE;
      const read = hold(tab, isRead);
      await tab.goto(`${origin}/releases?repository=${STALE}`);
      const held = await read;
      const row = tab.locator('#release-list a[aria-current="true"]');
      const mark = row.locator(".lead .mark");
      assert.equal(await line(), "Checking…", "a saved release view is not yet confirmed");
      assert.equal(await mark.count(), 0, "a row still being read has not failed");
      const before = await places();
      await held.fallback();
      await tab.locator("#d-hero .error").waitFor();
      assert.equal(await line(), "Checked 3 hours ago", "a release view that could not be read again keeps its true age");
      assert.deepEqual(await places(), before, "nothing moves when the line changes");
      const why = async (/** @type {string} */ age) => assert.match((await mark.getAttribute("title")) ?? "", new RegExp(`^Could not load .+ · Checked ${age}$`), "the row says why it was not refreshed, and how old it is");
      await why("3 hours ago");
      assert.match((await row.locator(".lead").textContent()) ?? "", /v2\.3\.0$/, "the row keeps its version");
      await tab.clock.fastForward(HOUR);
      await says("Checked 4 hours ago", "the line keeps time");
      await why("4 hours ago");
      const now = new Date(await tab.evaluate(() => Date.now())).toISOString();
      const { known } = await tab.evaluate(() => JSON.parse(document.getElementById("first-view")?.textContent ?? ""));
      await tab.route(isRead, (route) => route.fulfill({ json: { ...known[STALE], checkedAt: now } }));
      await again();
      await says("Checked just now", "a good read confirms the view");
      await mark.waitFor({ state: "detached" });
      await tab.close();
    }
    {
      // Not even the list of repositories arrives, so no release view is asked for.
      const { tab, says } = await open(0);
      await tab.addInitScript(() => localStorage.clear()); // the copy the tab before confirmed
      await tab.route("**/api/release-repositories", (route) => route.fulfill({ status: 503, json: { error: "Releases interrupted" } }));
      await tab.goto(`${origin}/releases?repository=${STALE}`);
      await tab.locator("#status", { hasText: "Releases interrupted" }).waitFor();
      await says("Checked 3 hours ago", "a view nobody could ask about does not stay at Checking");
      await tab.close();
    }
    {
      await h.call("GET", `/api/runs?repository=${RUNS}`); // so the page arrives with a list
      const { tab, line, says, places, again } = await open(3 * HOUR + 60_000);
      const isRead = (/** @type {URL} */ url) => url.pathname === "/api/runs";
      const read = hold(tab, isRead);
      await tab.goto(`${origin}/runs?repository=${RUNS}`);
      const held = await read;
      assert.equal(await line(), "Checking…", "a saved run list is not yet confirmed");
      const before = await places();
      await held.fulfill({ status: 502, json: { error: "Runs interrupted" } });
      await tab.locator("#status", { hasText: "Runs interrupted" }).waitFor();
      assert.equal(await line(), "Checked 3 hours ago", "a run list that could not be read again keeps its true age");
      assert.deepEqual(await places(), before, "nothing moves when the line changes");
      await tab.clock.fastForward(5_000); // the event stream is held, which the page now says as well
      const notice = await tab.locator("#live-status:popover-open").boundingBox();
      const bar = await tab.locator(".page-head").boundingBox();
      assert(notice && bar && notice.y >= bar.y + bar.height, "a connection message leaves the age in sight");
      const { known } = await tab.evaluate(() => JSON.parse(document.getElementById("first-view")?.textContent ?? ""));
      const now = new Date(await tab.evaluate(() => Date.now())).toISOString();
      await tab.route(isRead, (route) => route.fulfill({ json: { ...known, checkedAt: now } }));
      await again();
      await says("Checked just now", "a good read confirms the list");
      await tab.close();
    }
  } finally {
    await context.close();
  }
}
