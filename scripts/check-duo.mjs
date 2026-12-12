import { checkTimerUpdates } from "../test/duo-timers.mjs";
// Drive the same installed bridge as WebKit. Only the system message transport is replaced.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const installed = readFileSync(new URL("../ios/Scheduler/SchedulerRail.js", import.meta.url), "utf8");

async function installRail(page, position = null) {
  await page.addInitScript({ content: `
    window.webkit = { messageHandlers: { schedulerRail: { postMessage(state) {
      if (state.position) window.railPosition = state.position;
      else if (typeof state.refreshing === "boolean") window.refreshing = state.refreshing;
      else window.railState = state;
    } } } };
    ${installed}
    window.schedulerDuo.activate(1, ${JSON.stringify(position)});
  ` });
}

// A failed live read must leave the current detail usable. Only the installed bridge carries
// the recovered position into the replacement tab, which has no previous tab's session storage.
async function checkDuoRecovery(context, origin, h) {
  const schedule = await h.createSchedule({ name: "Duo original" });
  const path = "/?q=Duo&schedule=" + schedule.id;
  const narrow = { width: 382, height: 368 };
  const page = await context.newPage();
  try {
    await installRail(page);
    await page.setViewportSize(narrow);
    await Promise.all([page.waitForResponse("**/api/events?*"), page.goto(origin + path)]);
    const title = page.locator("#detail h2").first();
    assert.equal(await title.textContent(), schedule.name);
    await page.route("**/api/schedules", route => route.fulfill({ status: 503, json: { error: "Duo read interrupted" } }), { times: 1 });
    const changed = "Duo updated";
    const edit = await h.call("PUT", "/api/schedules/" + schedule.id, { ...schedule, name: changed });
    assert.equal(edit.status, 200);
    await page.locator("#status:popover-open", { hasText: "Duo read interrupted" }).waitFor();
    assert.equal(await title.textContent(), schedule.name);
    await page.evaluate(() => window.schedulerDuo.pull());
    assert.equal(await title.textContent(), changed);
    assert.equal(await page.evaluate(() => window.refreshing), false);
    assert.equal(await page.locator("#status:popover-open, #live-status:popover-open").count(), 0);
    await page.locator("#detail").evaluate(pane => pane.scrollTop = 80);
    await page.waitForFunction(() => window.railPosition?.detail === 80);
    const position = await page.evaluate(() => window.railPosition);
    assert.equal(position.url, path);
    await page.close();

    const fresh = await context.newPage();
    try {
      await installRail(fresh, position);
      await fresh.setViewportSize(narrow);
      await fresh.goto(origin + position.url);
      await fresh.waitForFunction(() => window.railState?.back);
      for (const width of [382, 951, 382]) {
        await fresh.setViewportSize({ width, height: narrow.height });
        await fresh.waitForFunction(single => window.railState.back === single, width === 382);
        assert.equal(await fresh.locator("#detail h2").first().textContent(), changed);
        assert.equal(await fresh.locator("#detail").evaluate(pane => pane.scrollTop), 80);
        assert.equal(fresh.url(), origin + path);
        if (width === 951) {
          assert.equal(await fresh.locator("#schedule-list a").count(), 1);
          assert.match(await fresh.locator(".filter-chips").innerText(), /Duo/);
        }
      }
    } finally { await fresh.close(); }
  } finally {
    if (!page.isClosed()) await page.close();
    await h.call("DELETE", "/api/schedules/" + schedule.id);
  }
}

export async function checkDuo(context, origin, sizes, out, engine, h) {
  await checkDuoRecovery(context, origin, h);
  const page = await context.newPage();
  try {
    await installRail(page);
    await page.setViewportSize({ width: 382, height: 580 });
    await page.goto(origin);
    await page.locator("html[data-duo]").waitFor({ state: "attached" });
    await checkTimerUpdates(page);
    const pulls = [];
    const record = request => {
      if (["/api/schedules", "/api/events"].includes(new URL(request.url()).pathname) || request.method() !== "GET") {
        pulls.push(request.method() + " " + new URL(request.url()).pathname);
      }
    };
    const drag = (pane, dx = 0, dy = 100) => page.locator(pane).evaluate((node, [x, y]) => {
      const touch = (name, touches, changedTouches) => node.dispatchEvent(Object.assign(
        new Event(name, { bubbles: true }), { touches, changedTouches }));
      touch("touchstart", [{ clientX: 0, clientY: 0 }], []);
      touch("touchend", [], [{ clientX: x, clientY: y }]);
      return window.refreshing === true;
    }, [dx, dy]);
    const command = (action, path) => page.evaluate(([a, p]) => window.schedulerRail(a, p, window.railState.context), [action, path]);
    await command("openAction", "filter");
    await page.waitForFunction(() => window.railState.filters || document.querySelector(".popover-panel:popover-open"));
    const sheet = await page.evaluate(() => window.railState.filters);
    assert.ok(sheet, "the rail opens system filter controls");
    assert.equal(await drag(".list-pane"), false, "a native sheet owns its gestures");
    assert.equal(await page.locator(".popover-panel:popover-open").count(), 0);
    assert(sheet.fields.find(f => f.key === "state").options.some(o => o.value === "paused"));
    const change = (key, value, revision) => page.evaluate(([id, field, text, sequence]) =>
      window.schedulerRail("setFilter", field, id, text, sequence), [sheet.id, key, value, revision]);
    await change("state", "paused", 1);
    await page.waitForFunction(() => new URL(location.href).searchParams.get("state") === "paused");
    assert.match(await page.locator("#schedule-list").innerText(), /Site link check/);
    await page.getByTitle("Remove the state filter").click();
    await page.waitForFunction(() => window.railState.filters.fields.find(f => f.key === "state").value === "");
    await change("q", "API", 2);
    await page.evaluate(id => window.schedulerRail("closeFilters", "", id), sheet.id);
    await page.waitForFunction(() => !window.railState.filters && window.railState.actions.some(a => a.path === "filter" && a.badge === 1));
    await change("q", "late edit", 3);
    assert.equal(new URL(page.url()).searchParams.get("q"), "API");
    const row = page.locator("#schedule-list a").first();
    const href = await row.getAttribute("href");
    const stale = await page.evaluate(() => window.railState.context);
    await row.click();
    await page.waitForFunction(() => window.railState.back);
    await page.evaluate(ctx => window.schedulerRail("openAction", "add", ctx), stale);
    assert.equal(await page.locator("dialog[open]").count(), 0);
    page.on("request", record);
    assert.equal(await drag("#detail", 120), false, "sideways movement");
    assert.equal(await drag("#detail", 0, 5), false, "tap");
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await page.locator(".detail-title h2").first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get("schedule"), new URL(href, origin).searchParams.get("schedule"));
      assert.equal(await page.locator(".side").isVisible(), false);
      assert.equal(await page.locator(".list-pane").isVisible(), width >= 701);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.waitForFunction(() => document.getAnimations().every(a => a.effect?.getComputedTiming().iterations === Infinity));
      if (width === 382 || width === 951) {
        const before = page.url();
        const pane = width === 382 ? "#detail" : ".list-pane";
        await page.locator(pane).evaluate(node => node.scrollTop = 0);
        // Either detail request can be the last to finish. The spinner must cover both.
        const [slow, fast] = width === 382 ? ["occurrences", "cron-preview"] : ["cron-preview", "occurrences"];
        const release = Promise.withResolvers();
        const path = "**/api/" + slow + "?*";
        await page.route(path, async route => { await release.promise; await route.continue(); }, { times: 1 });
        try {
          const waiting = page.waitForRequest(path);
          const answered = page.waitForResponse("**/api/" + fast + "?*");
          assert.equal(await drag(pane), true);
          const [, response] = await Promise.all([waiting, answered]);
          await response.finished();
          assert.equal(await page.evaluate(() => window.refreshing), true, "still refreshing while waiting for " + slow);
        } finally {
          release.resolve();
        }
        await page.waitForFunction(() => window.refreshing === false);
        assert.deepEqual(pulls.splice(0), ["GET /api/schedules"], "one current read, no writes or new stream");
        assert.equal(page.url(), before);
        assert.equal(await page.locator(".filter-chips .chip").count(), 1);
      }
      await page.screenshot({ path: `${out}/${engine}-duo-${width}.png` });
    }
    page.off("request", record);
    await page.setViewportSize({ width: 382, height: 580 });
    await page.waitForFunction(() => window.railState.back);
    await command("back", "");
    await row.waitFor();
    assert.equal(await page.locator(".filter-chips .chip").count(), 1);
    await command("openAction", "add");
    await page.locator("#editor[open]").waitFor();
    await page.waitForFunction(() => window.railState.modal);
    await command("back", "");
    await page.locator("#editor").waitFor({ state: "hidden" });
    await command("navigate", "/runs");
    await page.locator("#run-list a").first().click();
    await page.waitForFunction(() => window.railState.actions.some(a => a.path === "github"));
    const runLocation = page.url();
    const destination = await page.locator(".detail-bar [data-rail-tool=github]").getAttribute("href");
    await page.evaluate(() => document.addEventListener("click", e => { e.preventDefault(); window.railOpened = e.target.closest("a")?.href; }, { once: true }));
    await command("openAction", "github");
    assert.equal(await page.evaluate(() => window.railOpened), destination);
    await command("navigate", "/");
    await page.waitForFunction(() => window.railState?.tab === "/" && window.railState.actions.some(a => a.path === "filter" && a.badge === 1));
    assert.equal(await page.locator(".filter-chips .chip").count(), 1);
    await command("navigate", "/runs");
    await page.waitForURL(runLocation);
    await page.locator(".detail-title h2").first().waitFor();
    // The installed bridge can restore an active detail independently of pagehide or session storage.
    await page.setViewportSize({ width: 382, height: 368 });
    await page.locator("#detail .job").first().waitFor();
    await page.locator("#detail").evaluate(el => el.scrollTop = 80);
    await page.waitForFunction(() => window.railPosition?.detail === 80);
    assert.equal(await drag("#detail"), false, "a scrolled detail keeps the gesture");
    const position = await page.evaluate(() => window.railPosition);
    assert.equal(origin + position.url, runLocation);
    await page.goto("about:blank");
    await page.goto(runLocation);
    await page.locator("#detail .job").first().waitFor();
    await page.evaluate(saved => {
      document.querySelector("#detail").scrollTop = 0;
      window.schedulerDuo.activate(2, { ...saved, scroll: 72 });
    }, position);
    await page.waitForFunction(() => document.querySelector("#detail").scrollTop === 80);
    assert.equal(page.url(), runLocation);
    await command("back", "");
    await page.locator(".list-pane").waitFor();
    assert.equal(await page.locator(".list-pane").evaluate(el => el.scrollTop), 72, "Back restores the hidden list after recovery");
    // The shipped 1.8 rail and an unrecognized wrapper both retain reachable web filters.
    for (const version of [1, 0]) {
      const fallback = await context.newPage();
      try {
        await fallback.addInitScript(v => { window.schedulerDuo = { version: v, publish(state) { window.oldRail = state; } }; }, version);
        await fallback.goto(origin);
        if (version === 1) {
          await fallback.waitForFunction(() => window.oldRail?.actions.some(a => a.path === "filter"));
          await fallback.evaluate(() => window.schedulerRail("openAction", "filter", window.oldRail.context));
        } else {
          await fallback.getByRole("button", { name: "Filter schedules" }).click();
          assert(await fallback.locator(".side nav").isVisible());
        }
        await fallback.locator(".popover-panel:popover-open input[type=search]").waitFor();
      } finally { await fallback.close(); }
    }
    // The filtered history can hide the new attempt. Its review count still covers all schedules.
    const connected = page.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
    await page.goto(origin + "/history?outcome=ok");
    await connected;
    const reviewCount = async count => {
      await page.waitForFunction(n => window.railState?.tabs.find(t => t.path === "/history")?.badge === n, count);
      assert.equal(await page.locator(".page-head .waiting").textContent(), `${count} to review`);
      assert.equal(await page.locator(".nav-count").getAttribute("title"), `${count} waiting for review`);
      assert.equal(new URL(page.url()).searchParams.get("outcome"), "ok");
    };
    const temporary = await h.createSchedule({ name: "Review badge" });
    try {
      await reviewCount(1);
      h.fake.faults.dispatch.push({ kind: "status", status: 500 });
      const result = await h.call("POST", `/api/schedules/${temporary.id}/trigger`);
      await reviewCount(2);
      await h.call("POST", `/api/attempts/${result.body.occurrence.latestAttempt.id}/resolve`, { outcome: "not_dispatched" });
      await reviewCount(1);
    } finally {
      await h.call("DELETE", `/api/schedules/${temporary.id}`);
    }
    console.log(`${engine}: Duo filters, contextual actions, fold and Back`);
  } finally { await page.close(); }
}
