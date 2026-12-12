import { expect, test } from "bun:test";
import { tick } from "../public/ui/elements.js";

test("duration ticks stop on idle or hidden pages and resume with the current time", () => {
  const timers = new Map<number, () => void>();
  const duration = { dataset: { since: new Date(Date.now() - 75_000).toISOString() }, textContent: "", isConnected: true };
  const page = Object.assign(new EventTarget(), {
    hidden: false, body: {},
    querySelectorAll: (selector: string) => selector === "[data-since]" && duration.isConnected ? [duration] : [],
  });
  const overrides = {
    document: page,
    window: new EventTarget(),
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(f: () => void, ms: number) { timers.set(ms, f); return ms; },
    clearInterval(ms: number) { timers.delete(ms); },
  };
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(overrides)) Object.defineProperty(globalThis, key, { configurable: true, value });
    tick();
    timers.get(1000)!();
    expect(duration.textContent).toContain("1m");
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(timers.size).toBe(0);
    duration.dataset.since = new Date(Date.now() - 185_000).toISOString();
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(duration.textContent).toContain("3m");
    duration.isConnected = false;
    timers.get(1000)!();
    expect(timers.has(1000)).toBe(false);
    expect(timers.has(60_000)).toBe(true);
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
