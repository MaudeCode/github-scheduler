import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

function install() {
  const messages: unknown[] = [];
  const window = { webkit: { messageHandlers: { schedulerRail: { postMessage: (message: unknown) => messages.push(message) } } } };
  const script = readFileSync(new URL("../ios/Scheduler/SchedulerRail.js", import.meta.url), "utf8");
  const bridge = new Function("window", script + "\nreturn window.schedulerDuo;")(window);
  return { bridge, messages };
}

test("the installed rail sends only the latest state once a document is activated", () => {
  const { bridge, messages } = install();
  bridge.publish({ tab: "/" });
  bridge.publish({ tab: "/history" });
  expect(messages).toEqual([]);
  expect(bridge.activate(4)).toBe(true);
  expect(bridge.activate(3)).toBe(false);
  bridge.publish({ tab: "/runs" });
  expect(messages).toEqual([{ tab: "/history", generation: 4 }, { tab: "/runs", generation: 4 }]);
});

test("a new rail document receives the recovery position exactly once, even with late activation", () => {
  const { bridge, messages } = install();
  const position = { url: "/runs?repository=example%2Fweb&run=42", scroll: 75, detail: 300 };
  const received: unknown[] = [];
  bridge.onRestore = (value: unknown) => received.push(value);
  bridge.activate(2, position);
  bridge.activate(2, position);
  bridge.activate(1, { ...position, scroll: 0 });
  expect(received).toEqual([position]);
  bridge.savePosition(position);
  expect(messages).toEqual([{ generation: 2, position }]);
});
