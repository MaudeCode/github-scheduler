import { expect, test } from "bun:test";
import { keep } from "../public/lib/api.js";

test("equivalent snapshots skip storage writes and a failed write can be retried", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const writes: string[] = [];
  let stored = '{"tag":"v1.0.0"}';
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => stored,
      setItem(_key: string, value: string) {
        writes.push(value);
        if (writes.length === 1) throw new Error("storage full");
        stored = value;
      },
    },
  });
  try {
    keep("release", { tag: "v1.0.0" });
    expect(writes).toEqual([]);
    for (let i = 0; i < 3; i++) keep("release", { tag: "v1.0.1" });
    expect(writes).toEqual(['{"tag":"v1.0.1"}', '{"tag":"v1.0.1"}']);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
