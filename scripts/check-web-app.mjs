// Run with Bun so the disposable API harness can be imported. Browser binaries belong to Playwright.
import { checkAnswerAge } from "../test/answer-age.mjs";
import { checkLiveRetry } from "../test/live-retry.mjs";
import { checkReturnReads } from "../test/return-reads.mjs";
import { checkWebhooksWorking } from "../test/webhooks-working.mjs";
import { checkDuo } from "./check-duo.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { deliver, harness, OPERATOR_TOKEN } from "../test/harness.ts";
import { FakeOidc } from "../test/fake-oidc.ts";

// The project's own playwright-core; PLAYWRIGHT_CORE points at another install, for a machine whose browsers match that one.
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_CORE ? pathToFileURL(`${process.env.PLAYWRIGHT_CORE}/index.mjs`).href : "playwright-core");
const out = process.argv[2] ?? "/tmp/pipeline-web-app";
mkdirSync(out, { recursive: true });
let h;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => h.app.fetch(req) });
const origin = `http://localhost:${server.port}`;
const idp = await FakeOidc.start();
h = await harness({ realTime: true, demo: true, env: {
  DISPATCH_TIMEOUT_SECONDS: "10",
  OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret,
  PUBLIC_URL: origin, OIDC_ALLOWED_GROUPS: "admins",
} });
h.fake.allEventsAt = Infinity; // however long this takes, the App goes on missing events
const schedule = await h.createSchedule({ name: "Talaria Nightly" });
const nightly = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
const sizes = [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585], [1440, 900]];
try {
  for (const [engine, type] of Object.entries({ chromium, webkit })) {
    const launch = () => type.launch(engine === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const browser = await launch();
    // The page's last navigations, so a step that gives up says where the page was and how it got there.
    const trail = [];
    const went = line => void (trail.push(line) > 12 && trail.shift());
    let page;
    try {
      const context = await browser.newContext({ isMobile: true, hasTouch: true, colorScheme: "dark" });
      page = await context.newPage();
      page.on("response", response => response.request().isNavigationRequest() && went(`${response.status()} ${response.url()}`));
      page.on("requestfailed", request => request.isNavigationRequest() && went(`failed ${request.url()}: ${request.failure()?.errorText}`));
      const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
      const errors = [];
      // Everything that moves into place has arrived: no animation is left but those that run for as long as something loads or runs.
      const atRest = () => page.waitForFunction(() => document.getAnimations().every((a) => a.effect?.getComputedTiming().iterations === Infinity));
      // WebKit reports a request that navigation cut off as a page error ("… due to access control checks"). The
      // app ends its own requests on leaving, but the browser can get there first; that is not a fault in the page.
      const cutOff = /due to access control checks/;
      page.on("pageerror", error => cutOff.test(error.message) || errors.push(`${new URL(page.url()).pathname}: ${error.message}`));
      // Hold the real event stream pending: return must refresh even before it reconnects.
      await page.route("**/api/events*", () => {});
      // With Pocket ID configured a fresh browser goes to the provider; the manual-login URL keeps the operator token.
      await page.goto(origin + "/login");
      await page.locator("#token").fill(OPERATOR_TOKEN);
      await Promise.all([page.waitForURL(origin + "/"), page.getByRole("button", { name: "Sign in", exact: true }).click()]);
      // Every page in the navigation is checked, and every page under a section's tabs, so a new page is covered the day it is added.
      await page.locator(".side nav a").first().waitFor();
      const paths = await page.locator(".side nav a").evaluateAll(links => links.map(a => a.getAttribute("href")));
      const tabs = paths.length;
      assert(tabs >= 5, "The navigation lists the pages");
      for (const path of paths.slice()) {
        await page.goto(origin + path);
        for (const sub of await page.locator(".subnav a").evaluateAll(links => links.map(a => a.getAttribute("href")))) if (!paths.includes(sub)) paths.push(sub);
      }
      // A transient lookup failure preserves the last successful detail and its expanded log.
      await page.goto(origin + "/runs?repository=example-org/api");
      await page.locator("#run-list a", { hasText: "CI on main" }).first().click();
      await page.locator("#detail .job").first().getByRole("button", { name: "Show log" }).click();
      const log = page.locator("#detail pre.log");
      await log.waitFor();
      await log.evaluate(node => node.dataset.kept = "1");
      const beforeWarning = (await log.boundingBox()).y;
      const selectedId = Number(new URL(page.url()).searchParams.get("run"));
      h.fake.runs.find(run => run.id === selectedId).reads = [h.fake.runUnavailable()];
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.getByText(/Run temporarily unavailable/).first().waitFor();
      assert.equal((await log.boundingBox()).y, beforeWarning, "a read warning must not move an expanded log");
      assert.equal(await page.locator('#detail pre.log[data-kept="1"]').count(), 1, "a temporary failure keeps the log");
      await page.getByRole("button", { name: "Retry run details" }).click();
      await page.getByRole("button", { name: "Retry run details" }).waitFor({ state: "detached" });
      assert.equal(await log.getAttribute("data-kept"), "1");
      assert.equal(await page.locator("#status").textContent(), "", "retry clears its own warning");
      // Signed events identify what needs a refresh, even on the aggregate list: a job's its run's detail, a run's the list too.
      const runsTab = await context.newPage();
      try {
        const repository = "example-org/web";
        const [selected, other] = h.fake.runs.filter(r => r.repository === repository);
        const connected = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
        await runsTab.goto(origin + "/runs?run=" + selected.id);
        await connected;
        await runsTab.locator("#detail .job").first().waitFor();
        const reads = [];
        runsTab.on("request", req => {
          const path = new URL(req.url()).pathname;
          if (path.startsWith("/api/runs")) reads.push(path);
        });
        const hint = async (run, event = "workflow_run") => deliver(h, (await h.app.store.getWebhook()).secret, event, h.fake.webhookPayload(event, run));
        const listed = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/runs");
        await hint(other);
        await listed;
        assert.deepEqual(reads, ["/api/runs"], "a different run needs only the list");
        const detail = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/runs/" + selected.id);
        await hint(selected, "workflow_job");
        await detail;
        assert.deepEqual(reads, ["/api/runs", "/api/runs/" + selected.id], "a job of the open run needs only its detail");
        // The old detail can still be in flight when a newer list chooses another run.
        const index = h.fake.runs.indexOf(selected);
        assert.ok(index >= 0);
        h.fake.runs.splice(index, 1);
        try {
          const updated = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/runs");
          await hint(selected);
          await updated;
          await runsTab.waitForFunction(old => {
            const id = new URL(location.href).searchParams.get("run");
            return id && id !== old;
          }, String(selected.id));
          const replacement = new URL(runsTab.url()).searchParams.get("run");
          await runsTab.waitForLoadState("networkidle");
          assert.equal(reads.filter(path => path === "/api/runs/" + replacement).length, 1,
            "the replacement detail loads once without waiting for a poll");
          await runsTab.locator("#detail .job").first().waitFor();
        } finally {
          h.fake.runs.splice(index, 0, selected);
          await hint(selected);
        }
        // An open Releases page reads a release again for its own runs, and nothing for a job.
        const release = h.fake.runs.find(r => r.repository === repository && r.workflow === "release.yml");
        const streaming = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
        await runsTab.goto(origin + "/releases?repository=" + repository);
        await streaming;
        await runsTab.locator("#d-runs a").first().waitFor();
        // Opened after the page's own stream, so what this one hears the page has heard.
        const heard = await runsTab.evaluateHandle(() => new Promise(open => {
          const stream = new EventSource("/api/events?scoped=1");
          const job = new Promise(done => stream.addEventListener("change", e => JSON.parse(e.data).changes.some(c => c.resource === "run") && (stream.close(), done())));
          stream.addEventListener("sync", () => open({ job }));
        }));
        const asked = [];
        runsTab.on("request", req => {
          const url = new URL(req.url());
          if (url.pathname.startsWith("/api/")) asked.push(url.pathname + url.search);
        });
        await hint(release, "workflow_job");
        await heard.evaluate(({ job }) => job);
        const followed = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/releases");
        await hint(release);
        await followed;
        assert.deepEqual(asked, ["/api/releases?repository=" + encodeURIComponent(repository)], "a job reads no release, its run reads one");
        // A push is on the open page from its delivery alone.
        const message = `chore: pushed for ${engine}`;
        h.fake.commit(repository, message);
        await deliver(h, (await h.app.store.getWebhook()).secret, "push", h.fake.refPayload("push", repository, "branch", "main"));
        await runsTab.locator("#d-commits li", { hasText: message }).waitFor();
        assert.equal(asked.length, 2, "a push reads the release once");
      } finally {
        await runsTab.close();
      }
      // An installed repository with no active runs must discover a new one even without a webhook.
      const idle = await browser.newPage({ storageState: await context.storageState(), viewport: { width: 382, height: 580 } });
      try {
        const repository = "acme-labs/docs";
        const clock = Date.now();
        await idle.clock.install({ time: new Date(clock) });
        await idle.clock.pauseAt(new Date(clock + 5_000));
        await idle.route("**/api/events*", () => {});
        await idle.addInitScript(() => {
          const fetch = window.fetch;
          window.listReads = 0;
          window.fetch = (...args) => {
            if (String(args[0]).startsWith("/api/runs?")) window.listReads++;
            return fetch(...args);
          };
        });
        await idle.goto(origin + "/runs?repository=" + repository);
        await idle.locator("#runs-empty").waitFor();
        const run = h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: Date.now() });
        // Only the page's clock jumps ahead, so the server is told to read what its saved answer would still stand for.
        const reread = () => h.call("GET", "/api/runs?fresh=1&repository=" + repository);
        await reread();
        try {
          await idle.clock.fastForward(60_000);
          assert.equal(await idle.getByRole("button", { name: "Retry live updates" }).count(), 1, "pending stream offers one retry");
          assert.equal(await idle.evaluate(() => window.listReads), 2, "one idle discovery read");
          await idle.locator(`#run-list a[href*="run=${run.id}"]`).waitFor();
          await idle.clock.fastForward(10_000);
          assert.equal(await idle.evaluate(() => window.listReads), 3, "active following resumes");
          await idle.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await idle.clock.fastForward(300_000);
          assert.equal(await idle.evaluate(() => window.listReads), 3, "no hidden follow-up");
          assert.equal(await idle.locator("#live-status").isVisible(), false);
        } finally {
          h.fake.runs.splice(h.fake.runs.indexOf(run), 1);
          await reread();
        }
      } finally {
        await idle.close();
      }
      await checkLiveRetry(context, origin, () => h.app.endStreams());
      await checkReturnReads(context, origin, h, schedule);
      await checkAnswerAge(context, origin, h);
      // A second tab uses the real stream. A schedule change is a delivery barrier for the preceding token write.
      const live = await context.newPage();
      try {
        const reads = [];
        live.on("request", request => {
          if (new URL(request.url()).pathname === "/api/schedules") reads.push(request.url());
        });
        const connected = live.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
        await live.goto(origin + "/");
        await connected;
        const initial = `Connected ${engine}`;
        await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: initial });
        await live.getByRole("link").filter({ hasText: initial }).waitFor();
        assert.equal(reads.length, 1, "opening a stream at the first-view revision needs no extra read");
        reads.length = 0;
        const token = await h.call("POST", "/api/tokens", { name: `Live ${engine}`, repositories: null });
        assert.equal(token.status, 201);
        const name = `Live schedule ${engine}`;
        await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name });
        await live.getByRole("link").filter({ hasText: name }).waitFor();
        assert.equal(reads.length, 1, "only the schedule write refreshes Schedules");

        // The page reconnects to a restarted server having missed nothing. The later edit is the barrier for a read it should not make.
        reads.length = 0;
        const stopped = h.app;
        await h.restart();
        const again = live.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
        stopped.endStreams();
        await again;
        await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);
        await live.getByRole("link").filter({ hasText: schedule.name }).waitFor();
        assert.equal(reads.length, 1, "a restart that no change was missed over needs no read");

        // A failed read did not apply the revision. Reconnecting at that same revision must retry it.
        await live.route("**/api/schedules", route => route.fulfill({ status: 503, json: { error: "Read interrupted" } }), { times: 1 });
        const missed = `Missed ${engine}`;
        await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: missed });
        await live.locator("#status", { hasText: "Read interrupted" }).waitFor();
        const reconnected = live.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
        h.app.endStreams();
        await live.locator("#live-status", { hasText: "Reconnecting" }).waitFor();
        assert.equal(await live.locator("#status").textContent(), "Read interrupted");
        await reconnected;
        await live.getByRole("link").filter({ hasText: missed }).waitFor();
        assert.equal(await live.locator("#status").textContent(), "");
        await live.locator("#live-status").waitFor({ state: "hidden" });
        await h.call("DELETE", `/api/tokens/${token.body.token.id}`);
        await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);

        // Abort a pending refresh, then deliver both return signals for the same restored page.
        await live.getByRole("link").filter({ hasText: schedule.name }).waitFor();
        const held = Promise.withResolvers();
        await live.route("**/api/schedules", route => held.resolve(route), { times: 1 });
        await live.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        const interrupted = await held.promise;
        await live.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
        await interrupted.abort().catch(() => {});
        reads.length = 0;
        const restored = live.waitForResponse(origin + "/api/schedules");
        await live.evaluate(() => {
          window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await restored;
        const resumed = `Restored ${engine}`;
        await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: resumed });
        await live.getByRole("link").filter({ hasText: resumed }).waitFor();
        assert.equal(reads.length, 2, "one restoration read and one later edit");
        await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);

        // Removing the selected row elsewhere must fetch the new default even if it was read recently.
        await live.setViewportSize({ width: 1440, height: 900 });
        await live.goto(origin + "/releases?repository=acme-labs/site");
        await live.locator("#cut-button:not([disabled])").waitFor();
        await live.locator("#release-list a", { hasText: "v0.4.0" }).waitFor();
        const releasesRead = [];
        live.on("request", request => {
          const url = new URL(request.url());
          if (url.pathname === "/api/releases") releasesRead.push(url.searchParams.get("repository"));
        });
        const patch = patchAfterDays => h.call("PUT", "/api/release-repositories?repository=acme-labs/cli", { patchAfterDays });
        const marker = live.locator('#release-list .mark[title="Automatic patch after 35 days"]');
        await patch(35);
        await marker.waitFor();
        assert.deepEqual(releasesRead, ["acme-labs/cli"], "only the changed background row loads");
        await patch(null);
        await marker.waitFor({ state: "detached" });
        const fallback = live.waitForResponse(r => {
          const url = new URL(r.url());
          return url.pathname === "/api/releases" && url.searchParams.get("repository") === "acme-labs/cli";
        });
        await h.call("DELETE", "/api/release-repositories?repository=acme-labs/site");
        await live.locator("#d-head", { hasText: "cli" }).waitFor();
        assert.equal((await fallback).status(), 200);
        await h.call("POST", "/api/release-repositories", { repository: "acme-labs/site" });
      } finally {
        await live.close();
      }
      // Filtering a list while its selected schedule stays visible leaves the detail intact.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(origin + "/?schedule=" + schedule.id);
      await page.locator("#detail .timeline .row, #detail .timeline li:not(.skeleton)").first().waitFor();
      const detailReads = [];
      const watchDetail = request => {
        const path = new URL(request.url()).pathname;
        if (path === "/api/cron-preview" || path === "/api/occurrences") detailReads.push(path);
      };
      page.on("request", watchDetail);
      await page.locator("#detail h2").first().evaluate(node => node.dataset.kept = "1");
      await page.locator("#schedule-filter-button").click();
      await page.locator("#schedule-q").fill("Talaria");
      await page.locator("#schedule-q").fill("Talaria Nightly");
      await page.keyboard.press("Escape");
      await page.locator("#schedule-list a").first().waitFor();
      page.off("request", watchDetail);
      assert.equal(await page.locator('#detail h2[data-kept="1"]').count(), 1, "filtering preserves the selected detail");
      assert.deepEqual(detailReads, [], "local filtering needs no preview or history reads");
      // Capture actual release cache writes and row identity while a slower repository is outstanding.
      const batch = await browser.newPage({ storageState: { cookies: await context.cookies(), origins: [] } });
      try {
        await batch.addInitScript(() => {
          localStorage.removeItem("releases.views");
          const save = Storage.prototype.setItem;
          window.releaseWrites = 0;
          Storage.prototype.setItem = function (key, value) {
            if (key === "releases.views") window.releaseWrites++;
            return save.call(this, key, value);
          };
        });
        await batch.route("**/api/events*", () => {});
        // Revalidate identical input bytes even if a demo run finishes between the two reads.
        const responses = new Map();
        await batch.route("**/api/releases?*", async route => {
          const url = route.request().url();
          if (!responses.has(url)) {
            const response = await route.fetch();
            responses.set(url, { status: response.status(), body: await response.body() });
          }
          await route.fulfill({ contentType: "application/json", ...responses.get(url) });
        });
        const held = Promise.withResolvers();
        await batch.route("**/api/releases?repository=example-org%2Fweb", route => held.resolve(route), { times: 1 });
        await batch.goto(origin + "/releases?repository=example-org/api");
        const slow = await held.promise;
        await batch.locator("#cut-button:not([disabled])").waitFor();
        const selected = batch.locator('#release-list [aria-current="true"]');
        await selected.evaluate(a => a.dataset.kept = "1");
        assert.equal(await batch.evaluate(() => window.releaseWrites), 0, "partial batches never overwrite the cache");
        const patchWeb = patchAfterDays => h.call("PUT", "/api/release-repositories?repository=example-org/web", { patchAfterDays });
        await patchWeb(35);
        await slow.fallback();
        await batch.waitForFunction(() => window.releaseWrites > 0);
        assert.equal(await selected.getAttribute("data-kept"), "1", "a different row changing preserves the selection");
        assert.equal(await batch.evaluate(() => window.releaseWrites), 1);
        await Promise.all([
          batch.waitForResponse(r => new URL(r.url()).pathname === "/api/releases"),
          batch.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
        ]);
        await batch.waitForLoadState("networkidle");
        assert.equal(await batch.evaluate(() => window.releaseWrites), 1, "identical reads do not rewrite the cache");
      } finally {
        await h.call("PUT", "/api/release-repositories?repository=example-org/web", { patchAfterDays: null });
        await batch.close();
      }
      // A removed schedule uses the server's unfiltered first paint. Local search must retain a failed read.
      await page.goto(origin + "/history?schedule=999999");
      await page.waitForFunction(() => !location.search.includes("schedule="));
      const obsolete = await page.locator("#history .timeline li").count();
      await page.goto(origin + "/history");
      await page.route("**/api/occurrences?*", route => route.fulfill({ status: 502, json: { error: "History interrupted" } }), { times: 1 });
      await page.locator(".page-head .waiting").click();
      await page.locator("#history .error").waitFor();
      await page.locator("#history-filter-button").click();
      await page.locator("#history-q").fill("nightly");
      assert.deepEqual([obsolete > 0, await page.locator("#history .error").count()], [true, 1], "history never leaves a non-pending filter on skeletons");
      await page.keyboard.press("Escape");
      const retainedAfterRefresh = selector => page.evaluate(async selector => {
        const entry = document.querySelector('script[type="module"]').src;
        const { refresh } = await import(new URL("./lib/api.js", entry).href);
        const row = document.querySelector(selector);
        const option = document.querySelector(".popover-panel select option");
        await refresh();
        return [row === document.querySelector(selector), option === document.querySelector(".popover-panel select option")];
      }, selector);
      // Wait for the page load promise itself so a late network response cannot mask a redraw.
      for (const [path, selector] of [["/", "#schedule-list li a"], ["/tokens", "#token-list li a"], ["/history", "#history .timeline li"]]) {
        await page.goto(origin + path);
        await page.locator(selector).first().waitFor();
        const retained = await retainedAfterRefresh(selector);
        assert.deepEqual(retained, [true, true], path + " preserves unchanged rows and filter choices");
      }
      // The count stays exact even when the comparison is too large to list.
      {
        const repository = "acme-labs/docs";
        await h.call("POST", "/api/release-repositories", { repository });
        await page.goto(origin + "/releases?repository=" + repository);
        const block = page.locator("#d-commits");
        await block.getByText("Unreleased · 251", { exact: true }).waitFor();
        const compare = block.getByRole("link", { name: "Compare on GitHub" });
        assert.equal(await compare.getAttribute("href"), (await h.call("GET", "/api/releases?repository=" + repository)).body.compareUrl);
        assert.doesNotMatch(await block.innerText(), /Nothing since/);
        assert.match(await block.innerText(), /too many commits/i);
        await h.call("DELETE", "/api/release-repositories?repository=" + repository);
      }
      // Changing detail inside a current list should never fetch that list again.
      await page.setViewportSize({ width: 382, height: 580 });
      await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === "/api/runs"), page.goto(origin + "/runs?repository=example-org/api")]);
      const row = page.locator("#run-list a", { hasText: "CI on main" }).first();
      const runPath = "/api/runs/" + new URL(await row.getAttribute("href"), origin).searchParams.get("run");
      const runReads = [];
      const record = r => {
        const path = new URL(r.url()).pathname;
        if (path.startsWith("/api/runs")) runReads.push(path);
      };
      page.on("request", record);
      await row.click();
      await page.locator("#detail .job").first().waitFor();
      await page.getByRole("button", { name: "Back to runs", exact: true }).click();
      await row.waitFor();
      page.off("request", record);
      assert.deepEqual(runReads, [runPath], "only the selected run is requested on the round trip");
      await checkDuo(context, origin, sizes, out, engine, h);
      // In a browser of its own: WebKit's network process can die on Linux, and takes every cookie of its browser with it.
      const another = await launch();
      try {
        await checkWebhooksWorking(another, sizes, (state, width) => `${out}/${engine}-${width}-webhook-${state}.png`);
      } finally {
        await another.close();
      }
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        for (const path of paths) {
          await page.goto(origin + path);
          const label = page.locator('nav [aria-current="page"] span');
          assert(await label.isVisible(), `${engine} ${width} ${path}: current page must have a visible label`);
          const geometry = await page.evaluate(() => ({
            width: document.documentElement.scrollWidth,
            viewport: innerWidth,
            bar: document.querySelector(".side").getBoundingClientRect().height,
            control: document.querySelector("nav a").getBoundingClientRect().height,
            navFits: document.querySelector(".side nav").scrollWidth <= document.querySelector(".side nav").clientWidth,
            pageScrolls: document.documentElement.scrollHeight > innerHeight,
            sideScrolls: (({ scrollWidth, clientWidth, scrollHeight, clientHeight }) => scrollWidth > clientWidth || scrollHeight > clientHeight)(document.querySelector(".side")),
          }));
          // The window is a fixed frame: its panes scroll, so the page itself has nothing to scroll and can't carry the navigation with it.
          assert(!geometry.pageScrolls, `${engine} ${width} ${path}: the page scrolls; its panes should`);
          assert(!geometry.sideScrolls, `${engine} ${width} ${path}: the navigation holds more than fits it`);
          {
            // Scrolled to the end, the navigation is where it was and the last thing on the page is clear of it.
            const before = await page.locator(".side").boundingBox();
            const last = await page.evaluate(() => {
              const panes = [...document.querySelectorAll("main, .list-pane, .detail-pane")].filter((el) => el.checkVisibility());
              for (const pane of panes) pane.scrollTo(0, pane.scrollHeight);
              const bottom = Math.max(...panes.flatMap((pane) => [...pane.children]).filter((el) => el.checkVisibility()).map((el) => el.getBoundingClientRect().bottom));
              for (const pane of panes) pane.scrollTo(0, 0);
              return bottom;
            });
            assert.deepEqual(await page.locator(".side").boundingBox(), before, `${engine} ${width} ${path}: scrolling moved the navigation`);
            if (width <= 640 || height <= 480) assert(last <= before.y + 1, `${engine} ${width} ${path}: the end of the page is under the tab bar (${last} past ${before.y})`);
          }
          assert(geometry.navFits, `${engine} ${width} ${path}: navigation overflows its bar`);
          assert(geometry.width <= geometry.viewport, `${engine} ${width} ${path}: horizontal overflow`);
          // Too narrow or too short for a sidebar, the pages are a tab bar at the bottom edge, every label showing and
          // its icons a size a thumb finds. Everything else, a foldable's inner display included, has the sidebar.
          const tabBar = width <= 640 || height <= 480;
          const bar = await page.locator(".side").boundingBox();
          if (tabBar) {
            assert(geometry.bar <= geometry.control + 20, `${engine} ${width} ${path}: enlarged navigation bar`);
            assert(Math.abs(bar.y + bar.height - height) <= 1, `${engine} ${width} ${path}: the tab bar sits at the bottom edge (${bar.y + bar.height} of ${height})`);
            assert.equal(await page.locator(".side nav a span:visible").count(), tabs, `${engine} ${width} ${path}: every tab is labelled`);
            assert(await page.locator(".side nav a > span").evaluateAll(labels => labels.every(l => l.scrollWidth <= l.clientWidth)), `${engine} ${width} ${path}: a tab's label is cut short`);
            assert.equal(await page.locator(".side nav a svg").first().evaluate(el => el.getBoundingClientRect().width), 24, `${engine} ${width} ${path}: tab icons are 24 px`);
          } else {
            assert.deepEqual([bar.x, bar.y, bar.height], [0, 0, height], `${engine} ${width} ${path}: the sidebar fills the left edge`);
            // No wider than a foldable's inner display it starts as a rail: the brand, each page under its icon, and who is signed in as a picture.
            const rail = width <= 1100;
            assert.equal(bar.width, rail ? 64 : 224, `${engine} ${width} ${path}: the sidebar is ${rail ? "a rail" : "open"}`);
            assert(await page.locator(".side .brand").isVisible() && await page.locator(rail ? ".session .avatar" : ".session .who").isVisible(), `${engine} ${width} ${path}: the sidebar shows the brand and who is signed in`);
          }
          if (cdp && tabBar) {
            // The browser owns the safe content viewport. Raw insets must not pad it a second time.
            await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 80, right: 84, bottom: 34, left: 0 } });
            const insetBar = await page.locator(".side").boundingBox();
            assert.equal(insetBar?.height, geometry.bar, `${width} ${path}: reported insets enlarged navigation`);
            assert.equal(insetBar?.y, bar.y, `${width} ${path}: reported insets moved navigation`);
            await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, right: 0, bottom: 0, left: 0 } });
          }
          if (path === "/runs") {
            // Runs of every repository; the one filter button holds the search box and the repository picker.
            await page.locator("#run-list a", { hasText: "example-org/web" }).first().waitFor();
            // A run on a long branch name keeps its own name readable: the row's right side never crowds it out.
            const squeezed = await page.locator("#run-list a").evaluateAll(rows => rows.filter(a => a.querySelector(".name").getBoundingClientRect().width < 60 || a.scrollWidth > a.clientWidth).length);
            assert.equal(squeezed, 0, `${engine} ${width}: every run's name has room`);
            // A row is two lines whatever it holds, the long branch name included.
            const heights = await page.locator("#run-list a").evaluateAll(rows => [...new Set(rows.map(a => Math.round(a.getBoundingClientRect().height)))]);
            assert.equal(heights.length, 1, `${engine} ${width}: a run's row grew past its two lines (${heights})`);
            const listTop = (await page.locator("#run-list").boundingBox()).y;
            await page.locator("#run-filter-button").click();
            const panel = await page.locator("#run-filters").boundingBox();
            assert(panel && panel.x >= 0 && panel.x + panel.width <= width, `${engine} ${width}: the filter panel is on screen`);
            assert.equal((await page.locator("#run-list").boundingBox()).y, listTop, `${engine} ${width}: opening the filters moves nothing`);
            const listed = await page.locator("#run-list a").count();
            await page.locator("#run-q").fill("failure");
            const found = await page.locator("#run-list a").evaluateAll(rows => rows.map(a => a.title));
            assert(found.length > 0 && found.length < listed && found.every(title => /failure/i.test(title)), `${engine} ${width}: the search box narrows the runs`);
            assert(await page.locator("#run-filter-button.active").count(), `${engine} ${width}: the button shows a filter is on`);
            await page.locator("#run-q").fill("");
            await page.locator("#run-repository").selectOption("example-org/api");
            await page.locator("#run-list a", { hasText: "CI on main" }).first().waitFor();
            await page.waitForTimeout(250);
            await page.screenshot({ path: `${out}/${engine}-${width}-run-filters.png` });
            await page.keyboard.press("Escape");
            // The filter is in the URL and shown as a chip; removing the chip removes the filter.
            assert.equal(new URL(page.url()).searchParams.get("repository"), "example-org/api", `${engine} ${width}: the filter is in the URL`);
            await page.locator(".filter-chips .chip", { hasText: "api" }).click();
            await page.locator("#run-list a", { hasText: "example-org/web" }).first().waitFor();
            assert.equal(await page.locator(".filter-chips .chip").count(), 0, `${engine} ${width}: removing its chip removes the filter`);
            await page.locator("#run-filter-button").click();
            await page.locator("#run-repository").selectOption("example-org/api");
            await page.locator("#run-list a", { hasText: "CI on main" }).first().waitFor();
            await page.keyboard.press("Escape");
            if (width === 1440) {
              // A running time counts up each second, not only when GitHub is read again.
              const ticks = await page.evaluate(() => new Promise(resolve => {
                const probe = Object.assign(document.createElement("span"), { textContent: "" });
                probe.dataset.since = new Date(Date.now() - 5_000).toISOString();
                document.body.append(probe);
                setTimeout(() => (resolve(probe.textContent), probe.remove()), 1_500);
              }));
              assert.match(ticks, /^[67]s$/, `${engine}: a running time counts up between reads of GitHub`);
            }
          }
          if (path === "/releases") await page.locator("#release-list strong", { hasText: /v1\.[45]/ }).waitFor();
          await page.screenshot({ path: `${out}/${engine}-${width}-${path.slice(1) || "schedules"}.png`, fullPage: true });
          if (path === "/history") {
            // A dispatch is two lines, its reason cut short; only one waiting for review is taller, by its actions on a phone.
            const tall = await page.locator("#history .timeline li").evaluateAll(rows => rows.filter(li => li.getBoundingClientRect().height > 64 && !li.querySelector(".row-action-group button")).length);
            assert.equal(tall, 0, `${engine} ${width}: a dispatch's row is taller than two lines`);
            // The count of dispatches waiting for review is the way to them.
            const every = await page.locator("#history .timeline li").count();
            const historyReads = [];
            const observeHistory = req => {
              const path = new URL(req.url()).pathname;
              if (["/api/schedules", "/api/occurrences"].includes(path)) historyReads.push(path);
            };
            page.on("request", observeHistory);
            await page.locator(".page-head .waiting").click();
            await page.waitForFunction((all) => { const n = document.querySelectorAll("#history .timeline li").length; return n > 0 && n < all; }, every);
            page.off("request", observeHistory);
            assert.deepEqual(historyReads, ["/api/occurrences"], "filtering uses the current schedule choices");
            assert.equal(new URL(page.url()).searchParams.get("outcome"), "attention", `${engine} ${width}: the review count filters the history`);
            await page.locator(".filter-chips .chip").click();
            await page.waitForFunction((all) => document.querySelectorAll("#history .timeline li").length === all, every);
            // The same filter button as Runs: a schedule picker and a search box, in a popup.
            const rows = await page.locator("#history .timeline li").count();
            await page.locator("#history-filter-button").click();
            await page.locator("#history-q").fill("needs review");
            assert.equal(await page.locator("#history .timeline li").count(), 1, `${engine} ${width}: the search box narrows the history`);
            assert(await page.locator("#history-filter-button.active").count(), `${engine} ${width}: the history filter button shows a filter is on`);
            await page.locator("#history-q").fill("");
            assert.equal(await page.locator("#history .timeline li").count(), rows, `${engine} ${width}: clearing the search shows everything again`);
            // By repository and by outcome, which the server narrows.
            await page.locator("#history-repository").selectOption("example-org/mobile");
            await page.waitForFunction(() => document.querySelectorAll("#history .timeline li").length === 1);
            await page.locator("#history-repository").selectOption("");
            await page.locator("#history-outcome").selectOption("attention");
            await page.waitForFunction((all) => { const n = document.querySelectorAll("#history .timeline li").length; return n > 0 && n < all; }, rows);
            await page.keyboard.press("Escape");
            await page.screenshot({ path: `${out}/${engine}-${width}-history-filtered.png`, fullPage: true });
            await page.locator(".filter-chips .chip").click();
            await page.waitForFunction((all) => document.querySelectorAll("#history .timeline li").length === all, rows);
            assert.match(await page.locator("#history .state a").first().getAttribute("href"), /^\/runs\?repository=/, "History opens runs in the site");
            continue;
          }
          if (path === "/releases") {
            await page.locator("#release-list a", { hasText: "api" }).click();
            await page.locator("#d-runs h3", { hasText: /Runs for v1\.[45]/ }).waitFor();
            await page.locator("#d-runs a").first().waitFor();
            if (engine === "chromium") {
              const submission = page.locator("#d-facts div").filter({ has: page.getByText("Submission run", { exact: true }) });
              assert.equal(await submission.getByRole("link", { name: "Success" }).count(), 1, "success belongs to the workflow, not Apple approval");
            }
            // The bump the commits call for is the choice. In the demo world one of api's two unreleased commits is a
            // feature; by the time WebKit looks, Chromium has released them.
            const suggested = (await page.locator("#h-suggested", { hasText: "suggested" }).textContent()) ?? "";
            if (engine === "chromium") assert.equal(suggested, "Minor suggested · 1 feature since v1.4.0", `${engine} ${width}: a feature suggests a minor`);
            const bump = suggested.split(" ")[0]?.toLowerCase();
            assert.equal(await page.locator("#cut-button").textContent(), `Cut ${await page.locator(`code[data-tag="${bump}"]`).textContent()}`, `${engine} ${width}: the suggested bump is the default`);
            await page.locator("#f-tag").fill("v1.5.0-rc.1");
            assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.5.0-rc.1", `${engine} ${width}: typing a version chooses Custom`);
            const cutButton = await page.locator("#cut-button").boundingBox();
            assert(cutButton && cutButton.x + cutButton.width <= width, `${engine} ${width}: cut button off screen`);
            assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width} /releases: release detail overflows`);
            await page.evaluate(() => scrollTo(0, 0));
            // Choosing from the list fades the panes; the picture is of the page once that has ended.
            await page.waitForFunction(() => !document.getAnimations().length);
            await page.screenshot({ path: `${out}/${engine}-${width}-release-detail.png`, fullPage: true });
            // A tag-last repository whose last version failed: the version shows as failed with its run, and comes first to cut again.
            await page.goto(origin + "/releases?repository=acme-labs/cli");
            await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();
            await page.locator("#d-runs a", { hasText: "Release v0.5.0" }).waitFor();
            await page.locator("#cut-button:not([disabled])").waitFor();
            assert.equal(await page.locator("#cut-button").textContent(), "Cut v0.5.0", `${engine} ${width}: a failed version is offered again first`);
            assert.equal(await page.locator("#cut-form code[data-tag]:visible, form code[data-tag]:visible").filter({ hasText: /^v0\.5\.0$/ }).count(), 1, `${engine} ${width}: the failed version is offered once`);
            assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width} /releases: retry overflows`);
            await page.screenshot({ path: `${out}/${engine}-${width}-release-retry.png`, fullPage: true });
            // The shipped build is a submission target, even when the next release failed.
            const testing = page.locator("#d-facts div").filter({ has: page.getByText("Public testing", { exact: true }) });
            assert.equal(await testing.count(), 1, "an internal build must not be presented as public");
            await testing.getByRole("button", { name: "Submit v0.4.0 for review", exact: true }).click();
            await page.locator("#ask h2", { hasText: "Submit v0.4.0 for Beta App Review?" }).waitFor();
            await atRest();
            await page.screenshot({ path: `${out}/${engine}-${width}-submission.png` });
            await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
            await page.getByRole("button", { name: "Publish new build", exact: true }).click();
            await page.locator("#ask h2", { hasText: "Publish another build of v0.4.0?" }).waitFor();
            const buildHead = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.head.sha;
            assert((await page.locator("#ask .facts").innerText()).includes(buildHead.slice(0, 7)), "rebuild confirmation identifies the current head");
            await atRest();
            await page.screenshot({ path: `${out}/${engine}-${width}-rebuild.png` });
            await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
            // Hosted repositories: staging ahead of production offers its commit, production on staging's commit offers nothing, and a commit CI failed on says so.
            for (const [repository, offered, blocked] of [["acme-labs/site", 1, 0], ["example-org/web", 0, 0], ["acme-labs/cli", 0, 1]]) {
              await page.goto(origin + "/releases?repository=" + repository);
              const deployment = page.locator("#d-deployment");
              await deployment.getByRole("heading", { name: "Deployment" }).waitFor();
              await deployment.getByRole("button", { name: "Deploy staging", exact: true }).and(page.locator(":enabled")).waitFor();
              const { staging } = (await h.call("GET", "/api/releases?repository=" + repository)).body.deployment;
              assert.equal(await deployment.getByRole("button", { name: `Promote ${staging.deployedSha.slice(0, 7)}`, exact: true }).count(), offered, `${engine} ${width} ${repository}: what staging runs is offered to production only while it is ahead`);
              assert.equal(await deployment.getByText(`${staging.deployedSha.slice(0, 7)} can't be promoted: its CI did not pass`).count(), blocked, `${engine} ${width} ${repository}: a commit that cannot be promoted says why`);
              assert(await page.evaluate(() => (({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth)(document.querySelector(".detail-pane"))), `${engine} ${width} ${repository}: the deployment section overflows its pane`);
              await deployment.scrollIntoViewIfNeeded();
              await page.screenshot({ path: `${out}/${engine}-${width}-deployment-${repository.split("/")[1]}.png` });
            }
            assert.equal(await page.goto(origin + "/releases?repository=example-org/mobile").then(() => page.locator("#d-facts dd", { hasText: "v0.8.1 in" }).waitFor()).then(() => page.locator("#d-deployment").isVisible()), false, `${engine} ${width}: a repository without the workflows has no Deployment section`);
            // A repository with an automatic patch release: the hero says when it is due, and its dialog holds the days.
            await page.goto(origin + "/releases?repository=example-org/mobile");
            await page.locator("#d-facts dd", { hasText: "v0.8.1 in" }).waitFor();
            await page.locator('#release-list a .mark[title="Automatic patch after 80 days"]').waitFor({ state: "attached" });
            assert.equal(await page.locator('#d-head button.active[aria-label="Automatic patch after 80 days"]').count(), 1, `${engine} ${width}: the calendar button shows the setting is on`);
            await page.screenshot({ path: `${out}/${engine}-${width}-release-patch-on.png`, fullPage: true });
            await page.locator('#d-head button[aria-label="Automatic patch after 80 days"]').click();
            assert.equal(await page.locator("#f-patch-days").inputValue(), "80", `${engine} ${width}: the dialog holds the days set`);
            const patcher = await page.locator("#patcher").boundingBox();
            assert(patcher && patcher.x >= 0 && patcher.x + patcher.width <= width, `${engine} ${width}: automatic patch dialog off screen`);
            await page.screenshot({ path: `${out}/${engine}-${width}-release-patch.png` });
            await page.keyboard.press("Escape");
            // The filter narrows the list to the repositories with an automatic patch release.
            await page.goto(origin + "/releases?patch=on");
            await page.locator("#release-list a", { hasText: "mobile" }).waitFor();
            assert.equal(await page.locator("#release-list a").count(), 1, `${engine} ${width}: the automatic patch filter lists only mobile`);
            continue;
          }
          if (path === "/runs") {
            // Forward across entries can land on a run in another repository than the one listed; it is restored, not dropped.
            await page.locator("#run-list a").filter({ hasText: "CI on main" }).first().click();
            const restored = page.url();
            await page.evaluate(() => history.back());
            await page.waitForFunction((url) => location.href !== url, restored);
            await page.locator(".filter-chips .chip", { hasText: "api" }).click();
            await page.waitForFunction(() => !new URLSearchParams(location.search).has("repository"));
            await page.evaluate(() => history.forward());
            await page.waitForFunction((url) => location.href === url, restored);
            await page.locator("#detail h2", { hasText: "CI" }).waitFor();
            assert.equal(new URL(page.url()).searchParams.get("repository"), "example-org/api", `${engine} ${width}: Forward restores the repository filter with its run`);
            if (width <= 900) await page.locator(".back").click();
            await page.locator("#run-list a").filter({ hasText: "CI" }).click();
            // A failed job is open and the passing one folded to its line; the tally says how they stand.
            await page.locator("#detail .job").first().waitFor();
            assert.deepEqual(await page.locator("#detail .job").evaluateAll(jobs => jobs.map(j => [j.querySelector("strong").textContent, j.open])), [["build", true], ["lint", false]], `${engine} ${width}: a failed job opens by itself`);
            assert.match(await page.locator("#detail .block-head .muted").first().textContent(), /2 of 2 done · 1 failed/, `${engine} ${width}: the jobs' tally`);
            await page.locator("#detail .job", { hasText: "lint" }).locator("summary strong").click();
            assert.equal(await page.locator("#detail .job[open]").count(), 2, `${engine} ${width}: a job opens to its steps`);
            await page.locator("#detail .job", { hasText: "build" }).getByRole("button", { name: "Show log" }).click();
            const log = page.locator("pre.log");
            await log.waitFor();
            assert(await log.evaluate(el => el.textContent.includes("Error: tests failed") && el.scrollTop > 0), `${engine} ${width}: the log opens at its end`);
            assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width} /runs: run detail overflows`);
            await page.evaluate(() => scrollTo(0, 0)); // A full-page capture draws the sticky bar where the page was scrolled to.
            await page.screenshot({ path: `${out}/${engine}-${width}-run-detail.png`, fullPage: true });
            continue;
          }
          if (path === "/webhook") {
            // The URL and secret to give GitHub, each with its copy button, whole on the narrowest screen.
            assert.equal(await page.locator("#w-hero .sub a").getAttribute("href"), "/runs?repository=example-org%2Fweb", `${engine} ${width}: the last delivery links its repository`);
            assert.equal(await page.locator("#w-facts .copy-field button").count(), 2, `${engine} ${width}: the URL and the secret can be copied`);
            assert(await page.locator("#w-facts .copy-field").evaluateAll(fields => fields.every(f => f.getBoundingClientRect().right <= innerWidth)), `${engine} ${width}: a copy field runs off the screen`);
            // Each event's state as GitHub gives it: missing ones say what is late and link to where they are turned on; no answer is no warning.
            const events = page.locator("#w-events");
            const all = h.fake.appEvents;
            const show = async (state, text) => {
              if (state !== "missing") await page.goto(origin + path);
              await events.getByText(text).first().waitFor();
              assert(await events.locator("li").evaluateAll(rows => rows.length === 5 && rows.every(r => r.getBoundingClientRect().right <= innerWidth)), `${engine} ${width}: the ${state} events run off the screen`);
              await events.scrollIntoViewIfNeeded();
              await page.screenshot({ path: `${out}/${engine}-${width}-webhook-${state}.png` });
              return [await events.locator(".tone-ok").count(), await events.locator(".tone-warn").count(), await events.getByRole("link", { name: "Turn on in the App's settings" }).count()];
            };
            try {
              assert.deepEqual(await show("missing", "New commits and version tags can show late"), [2, 3, 1], `${engine} ${width}: the demo App misses three events`);
              h.fake.faults.app.push({ kind: "status", status: 503 });
              assert.deepEqual(await show("unchecked", "Could not load the App's events from GitHub"), [0, 0, 0], `${engine} ${width}: events that could not be checked are no warning`);
              h.fake.appEvents = [...all, "push", "create", "delete"];
              assert.deepEqual(await show("on", "On"), [5, 0, 0], `${engine} ${width}: with every event on there is nothing to do`);
            } finally {
              h.fake.appEvents = all;
            }
            continue;
          }
          if (path === "/") {
            // Schedules narrow by repository too.
            await page.locator("#schedule-filter-button").click();
            await page.locator("#schedule-repository").selectOption("example-org/web");
            await page.keyboard.press("Escape");
            assert.deepEqual(await page.locator("#schedule-list .name").allTextContents(), ["Web smoke test"], `${engine} ${width}: schedules narrow by repository`);
            await page.locator(".filter-chips .chip").click();
            assert((await page.locator("#schedule-list .name").count()) > 1, `${engine} ${width}: removing the chip shows every schedule again`);
            if (width === 382) {
              // One pane at a time: the chosen schedule's bar, with the way back and its actions, stays while it scrolls.
              await page.locator("#schedule-list a").first().click();
              await page.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
              assert(await page.locator(".detail-pane").evaluate(el => (el.scrollTo(0, el.scrollHeight), el.scrollTop > 0)), `${engine} ${width}: the schedule detail is long enough to scroll`);
              assert.equal((await page.locator(".detail-bar").boundingBox()).y, 0, `${engine} ${width}: the detail's actions scrolled away`);
              // A question closes on a tap outside it, as Cancel does; an editor someone has typed into stays.
              await page.locator('.detail-bar button[aria-label="Delete"]').click();
              await page.locator("#ask[open]").waitFor();
              await page.mouse.click(2, 2);
              await page.locator("#ask").waitFor({ state: "detached" });
              await page.locator(".back").click();
              await page.locator("#new-schedule").click();
              await page.locator("#f-name").fill("Typed");
              await page.mouse.click(2, 2);
              assert(await page.locator("#editor").evaluate(el => el.open), `${engine} ${width}: a tap outside closed an editor someone had typed into`);
              await page.locator("#editor .dialog-head button").first().click();
              // A foldable opened on the list: the window is now wide with nothing chosen, and shows the first schedule as a wide one does from the start.
              const first = await page.locator("#schedule-list .name").first().textContent();
              await page.setViewportSize({ width: 951, height: 585 });
              await page.locator("#detail h2", { hasText: first }).waitFor();
              await page.setViewportSize({ width, height });
              await page.locator(".back").click();
            }
            if (width === 951) {
              // The sidebar folds to a rail and opens again. Its button names and draws what pressing it does, the choice outlives a reload, and open it still holds only what fits.
              const toggle = page.locator("#side-toggle");
              const drawn = () => toggle.locator("svg:visible use").getAttribute("href");
              assert.deepEqual([await toggle.getAttribute("aria-label"), await drawn()], ["Expand sidebar", "#i-panel-left-open"], `${engine} ${width}: the rail's button opens it`);
              await toggle.click();
              assert.deepEqual([await toggle.getAttribute("aria-label"), await drawn()], ["Collapse sidebar", "#i-panel-left-close"], `${engine} ${width}: the open sidebar's button folds it`);
              await page.reload();
              await page.locator("#schedule-list a").first().waitFor();
              assert.equal((await page.locator(".side").boundingBox()).width, 224, `${engine} ${width}: the sidebar's state outlives a reload`);
              assert(await page.locator(".side").evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) && await page.locator(".session .who").isVisible(), `${engine} ${width}: the open sidebar holds more than fits it`);
              assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width}: the open sidebar pushes the page off screen`);
              await toggle.click();
              // The sidebar eases to its width; the panes are measured once it is there.
              await atRest();
              // The choice was this step's own; the widths after it start from none.
              await page.evaluate(() => localStorage.removeItem("side"));
              // The edge between the panes resizes the list, this browser remembers the width, and a double tap resets it.
              const listWidth = async () => (await page.locator(".list-pane").boundingBox()).width;
              const [was, grip] = [await listWidth(), await page.locator(".grip").boundingBox()];
              await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
              await page.mouse.down();
              await page.mouse.move(grip.x + grip.width / 2 + 80, grip.y + 100, { steps: 4 });
              await page.mouse.up();
              assert.equal(await listWidth(), was + 80, `${engine} ${width}: dragging the edge resizes the list`);
              await page.reload();
              await page.locator("#schedule-list a").first().waitFor();
              assert.equal(await listWidth(), was + 80, `${engine} ${width}: the list's width outlives a reload`);
              // A page takes no pointer until it has faded in.
              await atRest();
              await page.locator(".grip").dblclick();
              assert.equal(await listWidth(), was, `${engine} ${width}: a double tap resets the list's width`);
              // The detail pane scrolls on its own and is reused, so another schedule must open at its top, not where this one was left.
              const detail = page.locator(".detail-pane");
              const title = await detail.locator("h2").first().textContent();
              assert(await detail.evaluate(el => (el.scrollTo(0, el.scrollHeight), el.scrollTop > 0)), `${engine} ${width}: the schedule detail is long enough to scroll`);
              assert.equal((await page.locator(".detail-head").boundingBox()).y, 0, `${engine} ${width}: the detail's bar scrolled away`);
              await page.locator("#schedule-list a:not([aria-current])").first().click();
              await page.waitForFunction((was) => document.querySelector(".detail-pane h2")?.textContent !== was, title);
              assert.equal(await detail.evaluate(el => el.scrollTop), 0, `${engine} ${width}: a newly chosen schedule opens at its top`);
            }
          }
          await page.locator(path === "/" ? "#new-schedule" : "#new-token").click();
          // The dialog rises into place; it is measured where it comes to rest.
          await atRest();
          // An editor opens ready to type its first field; only a dialog with no field to ask puts focus on its title.
          assert.equal(await page.evaluate(() => document.activeElement?.id), "f-name", `${engine} ${width} ${path}: the editor opens with focus on its name`);
          const footer = await page.locator("#editor .actions").boundingBox();
          assert(footer && footer.y >= 0 && footer.y + footer.height <= height, `${engine} ${width} ${path}: editor footer outside viewport`);
          assert(await page.locator("#editor .dialog-body").evaluate(el => el.clientHeight > 0), "Editor body must remain scrollable");
          assert(await page.locator("#editor .dialog-body").evaluate(el => el.scrollWidth <= el.clientWidth), "Editor fields must fit without horizontal scrolling");
          if (width === 594) await page.screenshot({ path: `${out}/${engine}-landscape-${path === "/" ? "schedule" : "token"}-editor.png` });
          await page.locator("#editor .dialog-head button").first().click();
        }
        console.log(`${engine} ${width}x${height}: navigation, content and editor fit`);
      }
      {
        // GitHub answering like GitHub: nothing may paint empty, and a return visit paints what was last known.
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(() => localStorage.clear());
        h.fake.latencyMs = 150;
        // A deployment now keeps snapshots. Exercise both cold starts and browser-only recovery explicitly.
        const startWithoutSnapshots = async () => {
          await h.restart();
          await h.sql("DELETE FROM page_snapshots");
        };
        // The demo Nightly would otherwise finish mid-poll and legitimately replace the list.
        h.fake.completeRun(nightly.body.occurrence.latestAttempt.run.id);
        await startWithoutSnapshots();
        const emptyStates = () => page.evaluate(() => [...document.querySelectorAll("#runs-empty, #releases-empty")].filter((e) => !e.hidden).length);
        await page.goto(origin + "/releases?repository=example-org/api", { waitUntil: "commit" });
        await page.locator("#release-list a").first().waitFor();
        assert((await page.locator("#release-list a").count()) > 1 && (await page.locator(".bone").count()) > 3, `${engine}: the first visit lists the repositories with placeholders for what GitHub has yet to say`);
        assert(await page.locator("#cut-button").isDisabled(), `${engine}: nothing is cut before GitHub has answered`);
        await page.screenshot({ path: `${out}/${engine}-slow-releases-first-visit.png` });
        await page.locator("#d-runs a").first().waitFor();
        await page.waitForFunction(() => !document.querySelector(".bone"), null, { timeout: 15_000 }).catch(() => assert.fail(`${engine}: placeholders go once everything has arrived`));
        await page.goto(origin + "/runs?repository=example-org/api", { waitUntil: "commit" });
        await page.locator("#run-list .skeleton").first().waitFor();
        assert.equal(await emptyStates(), 0, `${engine}: a loading run list is not an empty one`);
        await page.locator("#run-list a").first().waitFor();
        assert(await page.locator("#detail h2").isVisible(), `${engine}: the newest run shows from the list while its jobs load`);
        await page.locator("#detail .job").first().waitFor();
        // A return visit: both pages have their content before GitHub has answered anything. GitHub is held back for
        // seconds, so content that shows within them cannot have come from it, however slow the machine running this.
        const settled = () => page.waitForFunction(() => !document.querySelector(".bone, .skeleton"), null, { timeout: 15_000 });
        await settled();
        // Measure a completed read against the fully loaded list, before the return visit can race it.
        const [response, [retained]] = await Promise.all([
          page.waitForResponse(r => new URL(r.url()).pathname === "/api/runs"),
          retainedAfterRefresh("#run-list a"),
        ]);
        assert(response.ok() && retained, `${engine}: an unchanged list is not rebuilt`);
        h.fake.latencyMs = 4_000;
        for (const [path, content] of [["/releases?repository=example-org/api", "#d-runs a"], ["/runs?repository=example-org/api", "#run-list a"]]) {
          const answered = h.fake.requests.length;
          await page.goto(origin + path, { waitUntil: "commit" });
          await page.locator(content).first().waitFor({ timeout: 3_000 });
          assert.equal(h.fake.requests.length, answered, `${engine} ${path}: the return visit painted before GitHub answered`);
        }
        h.fake.latencyMs = 150;
        await page.locator("#detail .job").first().waitFor();
        // The page's copy and the browser's can each be the newer one. Whichever GitHub was asked for later is painted.
        const embeddedView = path => page.evaluate(async path => {
          const html = new DOMParser().parseFromString(await (await fetch(path)).text(), "text/html");
          return JSON.parse(html.getElementById("first-view").textContent);
        }, path);
        // The page's own read stays unanswered: the server would answer it from its saved copy, over what was painted.
        const reads = /\/api\/(releases|runs)\?/;
        await page.route(reads, () => {});
        for (const [path, key, content, copy] of [
          ["/releases?repository=example-org/api", "releases.views", "#d-hero .big", (known, checkedAt) => ({ "example-org/api": { ...known["example-org/api"], checkedAt, latest: { ...known["example-org/api"].latest, tag: "v9.9.9" } } })],
          ["/runs?repository=example-org/api", "runs.view", "#run-list a .name", (known, checkedAt) => ({ ...known, repository: "example-org/api", checkedAt, runs: known.runs.map(r => ({ ...r, workflow: "v9.9.9" })) })],
        ]) {
          for (const [age, hours] of [["newer", 1], ["older", -1]]) {
            // Tokens keeps neither copy, so nothing rewrites the one put there.
            await page.goto(origin + "/tokens");
            const { version, known } = await embeddedView(path);
            const answer = copy(known, new Date(Date.now() + hours * 3_600_000).toISOString());
            await page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, JSON.stringify({ build: String(version), answer })]);
            await page.goto(origin + path, { waitUntil: "commit" });
            const painted = await page.locator(content).first().textContent({ timeout: 3_000 });
            assert.equal(painted === "v9.9.9", age === "newer", `${engine} ${path}: the browser's ${age} copy, painted ${painted}`);
          }
        }
        await page.unroute(reads);
        // What the browser kept can go stale: an answer in a shape this build no longer draws, and a list of
        // repositories that has since changed. Both are replaced, and neither leaves the page stuck or showing an error.
        await page.evaluate(() => {
          const build = JSON.parse(document.getElementById("first-view").textContent).version;
          localStorage.setItem("releases.views", JSON.stringify({ build, answer: { "example-org/api": { latest: { tag: "v9.9.9" } } } }));
          localStorage.setItem("repositories", JSON.stringify({ build, answer: ["gone-org/gone"] }));
        });
        await startWithoutSnapshots();
        await page.goto(origin + "/releases?repository=example-org/api");
        await page.locator("#d-runs a").first().waitFor();
        assert.match(await page.locator("#d-hero .big").textContent(), /^v1\.[45]\.\d$/, `${engine}: a kept answer that no longer fits is replaced, not shown`);
        await page.goto(origin + "/runs");
        await page.locator("#run-list a").first().waitFor();
        await page.waitForFunction(() => [...document.querySelectorAll("#run-repository option")].some((o) => o.value === "example-org/api"));
        assert.equal(await page.locator("#status:popover-open").count(), 0, `${engine}: a kept repository list that is out of date is replaced without an error`);
        h.fake.latencyMs = 0;
        console.log(`${engine}: slow GitHub shows placeholders, then content; return visits paint at once`);
      }
      if (engine === "chromium") {
        // A version the person chose stays chosen when a refresh brings a new suggestion: only the line under the choices changes.
        await page.goto(origin + "/releases?repository=example-org/mobile");
        await page.locator("#h-suggested", { hasText: "Patch suggested" }).waitFor();
        await page.locator("#cut-button:not([disabled])", { hasText: "Cut v0.8.1" }).waitFor();
        await page.locator(".versions label", { hasText: "Major" }).click();
        h.fake.commit("example-org/mobile", "feat: a new screen");
        await deliver(h, (await h.app.store.getWebhook()).secret, "push", h.fake.refPayload("push", "example-org/mobile", "branch", "main"));
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await page.locator("#h-suggested", { hasText: "Minor suggested · 1 feature since v0.8.0" }).waitFor();
        assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0", `${engine}: a refresh with a new suggestion keeps the version the person chose`);
        // Add a repository, cut a release and follow the run its tag starts.
        await page.evaluate(() => localStorage.clear());
        await h.call("DELETE", "/api/release-repositories?repository=example-org/web");
        await page.goto(origin + "/releases?repository=example-org/api");
        await page.locator("#add-repository").click();
        await page.locator("#adder-list input[type=search]").fill("web");
        await page.locator("#adder-list label", { hasText: "web" }).click();
        await page.locator("#adder-submit", { hasText: "Add 1" }).click();
        await page.locator("#release-list a", { hasText: "web" }).waitFor();
        await page.locator("#release-list a", { hasText: "api" }).click();
        await page.locator("#d-runs a").first().waitFor();
        // The site's own dialog asks first; Cancel changes nothing.
        await page.locator("#cut-button:not([disabled])").click();
        await page.locator("#ask .dialog-head h2", { hasText: "Cut v1.5.0?" }).waitFor();
        await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
        assert.equal(h.fake.taggedCommit("example-org/api", "v1.5.0"), null, "Cancelling the question cuts nothing");
        await page.locator("#cut-button:not([disabled])").click();
        // What is about to be tagged is laid out to check: the repository, then the commit.
        assert.deepEqual(await page.locator("#ask .facts dt").allTextContents(), ["Repository", "Commit"], `${engine}: the question names what it tags`);
        assert.equal(await page.locator("#ask .facts dd").first().textContent(), "example-org/api", `${engine}: the question names the repository`);
        await page.screenshot({ path: `${out}/${engine}-1440-confirm.png` });
        // The demo world's tag list trails a new tag, as GitHub's can. Until it catches up the view is still the
        // release before, whose finished runs must not end the wait: the new tag's run shows without a reload.
        await page.locator("#ask-submit", { hasText: "Cut v1.5.0" }).click();
        await page.locator("#d-runs h3", { hasText: "Runs for v1.5.0" }).waitFor();
        await page.locator("#d-runs a", { hasText: "v1.5.0" }).waitFor({ timeout: 25_000 });
        assert.equal(h.fake.taggedCommit("example-org/api", "v1.5.0"), (await h.call("GET", "/api/releases?repository=example-org/api")).body.head.sha);
        await page.screenshot({ path: `${out}/${engine}-1440-release-cut.png`, fullPage: true });
        // A tag-last repository: the page starts its release workflow and creates no tag; the workflow tags when it succeeds.
        await page.goto(origin + "/releases?repository=acme-labs/cli");
        await page.locator("#cut-button:not([disabled])", { hasText: "Cut v0.5.0" }).click();
        await page.locator("#ask p", { hasText: "The tag is created when it succeeds." }).waitFor();
        await page.screenshot({ path: `${out}/${engine}-1440-confirm-dispatch.png` });
        await page.locator("#ask-submit", { hasText: "Cut v0.5.0" }).click();
        await page.locator("#d-runs h3", { hasText: "Releasing v0.5.0" }).waitFor();
        await page.locator("#d-runs a", { hasText: "Release v0.5.0" }).waitFor();
        assert.deepEqual(h.fake.dispatchRequests.at(-1)?.inputs, { tag: "v0.5.0", sha: (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.head.sha });
        assert.equal(h.fake.taggedCommit("acme-labs/cli", "v0.5.0"), null, "Starting a tag-last release creates no tag");
        await page.screenshot({ path: `${out}/${engine}-1440-release-dispatch.png`, fullPage: true });
        // It fails again, so the next engine finds the demo's failed version as this one did.
        h.fake.completeRun(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli").id, "failure");
        // Followed to its failure, the version becomes the choice again: the button retries it, not the next patch.
        await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor({ timeout: 25_000 });
        await page.locator("#cut-button:not([disabled])").waitFor();
        assert.equal(await page.locator("#cut-button").textContent(), "Cut v0.5.0", `${engine}: a release followed to its failure is offered again`);
        // Tag last, any unreleased commit can be the one released: the commit under the head has its own button,
        // the question names that commit, and the workflow is started for it.
        const earlier = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.commits[1];
        await page.locator("#d-commits li", { hasText: earlier.message }).getByRole("button", { name: `Release ${earlier.sha.slice(0, 7)}` }).click();
        assert.match(await page.locator("#ask .facts dd").nth(1).textContent(), new RegExp(earlier.sha.slice(0, 7)), `${engine}: the question names the commit that was picked`);
        await page.locator("#ask-submit", { hasText: "Cut v0.5.0" }).click();
        await page.locator("#d-runs h3", { hasText: "Releasing v0.5.0" }).waitFor();
        assert.deepEqual(h.fake.dispatchRequests.at(-1)?.inputs, { tag: "v0.5.0", sha: earlier.sha }, `${engine}: the picked commit is the one released`);
        h.fake.completeRun(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli").id, "failure");
        await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor({ timeout: 25_000 });
        // Staging, then production: each names its commit before it starts, waits for GitHub to list its run and follows it.
        const hosted = "acme-labs/site";
        const deployment = page.locator("#d-deployment");
        for (const [name, workflow, conclusion] of [["Deploy staging", "deploy-staging.yml", "success"], ["Promote", "promote-production.yml", "failure"]]) {
          await page.goto(origin + "/releases?repository=" + hosted);
          const { staging } = (await h.call("GET", "/api/releases?repository=" + hosted)).body.deployment;
          await deployment.getByRole("button", { name }).and(page.locator(":enabled")).click();
          assert.deepEqual(await page.locator("#ask .facts dd").allTextContents(), [hosted, staging.deployedSha], `${engine}: the question names the repository and the commit in full`);
          await atRest();
          await page.screenshot({ path: `${out}/${engine}-1440-confirm-${workflow}.png` });
          await page.locator("#ask-submit").click();
          await deployment.getByText(`Waiting for GitHub to start ${staging.deployedSha.slice(0, 7)}…`).waitFor();
          await page.screenshot({ path: `${out}/${engine}-1440-awaited-${workflow}.png` });
          const { id } = h.fake.runs.findLast((r) => r.repository === hosted);
          assert.deepEqual(h.fake.dispatchRequests.at(-1), { repository: hosted, workflow, ref: "main", inputs: { sha: staging.deployedSha } });
          await deployment.locator(`.pick-list a[href$="run=${id}"]`).waitFor({ timeout: 25_000 });
          assert.equal(await deployment.getByRole("button", { name }).count(), 0, `${engine}: ${name} is not offered while its run is going`);
          await page.screenshot({ path: `${out}/${engine}-1440-running-${workflow}.png` });
          // Production's fails, so it is offered again as staging is.
          h.fake.completeRun(id, conclusion);
          await deployment.getByRole("button", { name }).and(page.locator(":enabled")).waitFor({ timeout: 25_000 });
        }
        console.log(`${engine}: a repository is added, a release is cut from the page and its run is followed, and a failed tag-last version is started again`);
      }
      {
        // A page in the background gives up its event stream, so tabs behind the front one hold no connection
        // (a browser allows a site six over HTTP/1.1), and takes one again when it is shown.
        let streams = 0;
        const isStream = request => new URL(request.url()).pathname === "/api/events";
        const count = request => void (isStream(request) && streams++);
        page.on("request", count);
        // Navigation can finish before the initial EventSource request reaches Playwright.
        await Promise.all([page.waitForRequest(isStream), page.goto(origin + "/")]);
        assert.equal(streams, 1, `${engine}: opening the page starts one stream`);
        const reopened = page.waitForRequest(isStream, { timeout: 1_000 });
        await page.evaluate(() => {
          for (const hidden of [true, false]) {
            Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });
        await reopened;
        assert.equal(streams, 2, `${engine}: a page shown again opens a new event stream, having closed its old one`);
        page.off("request", count);
      }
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
      await page.locator("#editor .dialog-head button").first().click();
      await page.goto("about:blank");
      await context.clearCookies();
      idp.autoApproveAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
      await page.goto(origin + "/auth/oidc/login");
      await page.locator("#first-view").waitFor({ state: "attached" });
      for (const [width, height] of [[1280, 800], [382, 580]]) {
        await page.setViewportSize({ width, height });
        await page.goto("about:blank");
        await context.clearCookies({ name: "gs_session" });
        await page.goto(origin + "/history?next=https%3A%2F%2Foutside.example%2F&probe=%22%3E%3Cscript%3E");
        await page.locator("#first-view").waitFor({ state: "attached" });
        assert.equal(page.url(), origin + "/history?next=https%3A%2F%2Foutside.example%2F&probe=%22%3E%3Cscript%3E", "SSO must restore the local return target verbatim");
        await page.screenshot({ path: `${out}/${engine}-${width}-sso-restored.png` });
      }
      idp.autoApproveAs = undefined;
      // A fresh browser whose provider session ended: the silent check asks for login, and one interactive sign-in returns to the page.
      idp.signInAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
      await page.goto("about:blank");
      await context.clearCookies();
      await page.goto(origin + "/runs?repository=example-org%2Fapi");
      await page.locator("#first-view").waitFor({ state: "attached" });
      assert.equal(page.url(), origin + "/runs?repository=example-org%2Fapi", "A fresh visit must sign in and return to the requested page");
      await page.screenshot({ path: `${out}/${engine}-sso-fresh-visit.png` });
      idp.signInAs = undefined;
      // The provider session has ended and the person cancels the interactive sign-in.
      await page.goto("about:blank");
      await context.clearCookies({ name: "gs_session" });
      await page.goto(origin + "/history");
      await page.locator('form[action="/login"]').waitFor();
      assert.equal((await context.cookies(origin)).find(cookie => cookie.name === "gs_sso")?.value, "0", "A cancelled sign-in must stop automatic sign-in");
      await page.reload();
      await page.locator('form[action="/login"]').waitFor();
      assert.equal(new URL(page.url()).origin, origin, "Provider denial must not loop back to the provider");
      await page.screenshot({ path: `${out}/${engine}-sso-login-required.png` });
      idp.autoApproveAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
      await page.getByRole("link", { name: "Sign in with Pocket ID" }).click();
      await page.locator("#first-view").waitFor({ state: "attached" });
      await page.goto("about:blank");
      await context.clearCookies({ name: "gs_session" });
      const pending = await context.request.get(origin + "/history", { maxRedirects: 0 });
      const delayedCallback = idp.approve(pending.headers().location, idp.autoApproveAs);
      await context.request.post(origin + "/logout", { maxRedirects: 0 });
      await page.goto(delayedCallback);
      await page.locator('#first-view, form[action="/login"]').first().waitFor({ state: "attached" });
      assert.equal(await page.locator('form[action="/login"]').count(), 1, "Sign-out must invalidate an in-flight SSO callback");
      await page.goto(origin + "/");
      await page.locator('form[action="/login"]').waitFor();
      assert.deepEqual(errors, [], "No browser errors during SSO recovery");
      console.log(`${engine}: a fresh visit signs in through the provider; an active provider restores the page; a cancelled sign-in and explicit logout stay signed out`);
    } catch (error) {
      if (page) {
        await page.screenshot({ path: `${out}/${engine}-failed.png` }).catch(() => {});
        const shows = await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
        error.message += `\n${engine} stopped at ${page.url()}\nshowing: ${shows.replace(/\s+/g, " ").slice(0, 200)}\nlast navigations:\n  ${trail.join("\n  ")}`;
      }
      throw error;
    } finally {
      await browser.close();
    }
  }
} finally {
  server.stop(true);
  await h.cleanup();
  idp.stop();
}
