import assert from "node:assert/strict";

/** @param {import("playwright-core").Page} page */
export async function checkTimerUpdates(page) {
  // Count actual document-wide control scans during a timer tick, before bridge deduplication.
  const scans = await page.evaluate(async () => {
    const clock = document.createElement("span");
    clock.dataset.since = new Date().toISOString();
    document.body.append(clock);
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    const original = document.querySelectorAll;
    let count = 0;
    try {
      document.querySelectorAll = function (/** @type {string} */ selector) {
        if (selector === "[data-rail-tool]") count++;
        return original.call(this, selector);
      };
      clock.textContent = "1s";
      await Promise.resolve();
      clock.textContent = "2s";
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return count;
    } finally {
      document.querySelectorAll = original;
      clock.remove();
    }
  });
  assert.equal(scans, 0, "duration updates do not rescan native controls");
}
