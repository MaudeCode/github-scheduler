import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the installed rail sends only the latest state once a document is activated", () => {
  const messages: unknown[] = [];
  const window = { webkit: { messageHandlers: { schedulerRail: { postMessage: (message: unknown) => messages.push(message) } } } };
  const script = readFileSync(new URL("../ios/Scheduler/SchedulerRail.js", import.meta.url), "utf8");
  const bridge = new Function("window", script + "\nreturn window.schedulerDuo;")(window);
  bridge.publish({ tab: "/" });
  bridge.publish({ tab: "/history" });
  expect(messages).toEqual([]);
  expect(bridge.activate(4)).toBe(true);
  expect(bridge.activate(3)).toBe(false);
  bridge.publish({ tab: "/runs" });
  expect(messages).toEqual([{ tab: "/history", generation: 4 }, { tab: "/runs", generation: 4 }]);
});
