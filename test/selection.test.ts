import { expect, test } from "bun:test";
import { selectedRead } from "../public/lib/api.js";

test("a replaced selection starts its own read before the old detail finishes", async () => {
  const old = Promise.withResolvers<void>();
  const calls: string[] = [];
  const finish = selectedRead("first", async id => {
    calls.push(id);
    if (id === "first") await old.promise;
  });
  try {
    const next = finish("second");
    expect(calls).toEqual(["first", "second"]);
    await next;
  } finally {
    old.resolve();
  }
});

test("a retained selection reuses its pending read and an empty list fetches nothing", async () => {
  const calls: string[] = [];
  const read = async (id: string) => { calls.push(id); };
  await selectedRead("kept", read)("kept");
  await selectedRead(null, read)(null);
  expect(calls).toEqual(["kept"]);
});
