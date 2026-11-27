// Drive the same installed bridge as WebKit. Only the system message transport is replaced.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export async function checkDuo(context, origin, sizes, out, engine) {
  const page = await context.newPage();
  try {
    const installed = readFileSync(new URL("../ios/Scheduler/SchedulerRail.js", import.meta.url), "utf8");
    await page.addInitScript({ content: `
      window.webkit = { messageHandlers: { schedulerRail: { postMessage(state) { window.railState = state; } } } };
      ${installed}
    ` });
    await page.setViewportSize({ width: 382, height: 580 });
    await page.goto(origin);
    await page.locator("html[data-duo]").waitFor({ state: "attached" });
    const command = (action, path) => page.evaluate(([a, p]) => window.schedulerRail(a, p, window.railState.context), [action, path]);
    await command("openAction", "filter");
    const search = page.locator(".popover-panel:popover-open input[type=search]");
    await search.fill("API");
    await page.getByRole("button", { name: "Close filters" }).click();
    await page.waitForFunction(() => window.railState.actions.some(a => a.path === "filter" && a.badge === 1));
    const row = page.locator("#schedule-list a").first();
    const href = await row.getAttribute("href");
    const stale = await page.evaluate(() => window.railState.context);
    await row.click();
    await page.waitForFunction(() => window.railState.back);
    await page.evaluate(ctx => window.schedulerRail("openAction", "add", ctx), stale);
    assert.equal(await page.locator("dialog[open]").count(), 0);
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await page.locator(".detail-title h2").first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get("schedule"), new URL(href, origin).searchParams.get("schedule"));
      assert.equal(await page.locator(".side").isVisible(), false);
      assert.equal(await page.locator(".list-pane").isVisible(), width >= 701);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.waitForFunction(() => document.getAnimations().every(a => a.effect?.getComputedTiming().iterations === Infinity));
      await page.screenshot({ path: `${out}/${engine}-duo-${width}.png` });
    }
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
    // On this first release an unrecognized shell uses all of the normal browser controls.
    const fallback = await context.newPage();
    try {
      await fallback.addInitScript(() => { window.schedulerDuo = { version: 0 }; });
      await fallback.goto(origin);
      await fallback.getByRole("button", { name: "Filter schedules" }).click();
      await fallback.locator(".popover-panel:popover-open input[type=search]").waitFor();
      assert(await fallback.locator(".side nav").isVisible());
    } finally { await fallback.close(); }
    console.log(`${engine}: Duo filters, contextual actions, fold and Back`);
  } finally { await page.close(); }
}
