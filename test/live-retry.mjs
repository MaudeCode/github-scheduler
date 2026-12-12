import assert from "node:assert/strict";

/** Interrupt a real connection and hold the automatic reconnect until Retry. The Retry action must keep that document alive.
 * @param {import("playwright-core").BrowserContext} context @param {string} origin @param {() => void} disconnect */
export async function checkLiveRetry(context, origin, disconnect) {
  const tab = await context.newPage();
  try {
    const connected = () => tab.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
    await Promise.all([connected(), tab.goto(origin)]);
    await tab.locator("#new-schedule").evaluate(node => node.dataset.kept = "1");
    let allow = false;
    await tab.route("**/api/events*", route => { if (allow) return route.continue(); });
    disconnect();
    await tab.locator("#live-status", { hasText: "Reconnecting" }).waitFor({ state: "attached" });
    await tab.locator("#new-schedule").click();
    await tab.locator("#f-name").fill("Unsubmitted schedule");
    assert.equal(await tab.locator("#live-status:popover-open").isVisible(), true, "connection feedback remains available over the editor");
    allow = true;
    const writes = /** @type {string[]} */ ([]);
    tab.on("request", request => { if (request.method() !== "GET") writes.push(request.method()); });
    const retry = tab.getByRole("button", { name: "Retry live updates" });
    await Promise.all([connected(), retry.click()]);
    await retry.waitFor({ state: "detached" });
    assert.equal(await tab.locator("#new-schedule").getAttribute("data-kept"), "1");
    assert.equal(await tab.locator("#editor[open] #f-name").inputValue(), "Unsubmitted schedule");
    assert.deepEqual(writes, []);
  } finally {
    await tab.close();
  }
}
