import { expect, test } from "bun:test";
import { relative } from "../public/lib/format.js";

test("a moment that has happened never reads as still to come, even when this clock runs behind the server's", () => {
  const from = (ms: number) => new Date(Date.now() + ms).toISOString();
  // A token used 20 seconds "from now", by a browser whose clock is behind.
  expect(relative(from(20_000))).toBe("just now");
  expect(relative(from(5 * 60_000))).toBe("just now");
  expect(relative(from(-5 * 60_000))).toBe("5 minutes ago");
  // A next run is expected ahead, and says so.
  expect(relative(from(20_000), true)).toBe("in under a minute");
  expect(relative(from(5 * 60_000 + 1000), true)).toBe("in 5 minutes");
});
