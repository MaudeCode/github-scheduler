import { expect, spyOn, test } from "bun:test";
import { api } from "../public/lib/api.js";

test("changing selection aborts only that read, leaves writes intact and discards late answers", async () => {
  const old = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const request = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init!.signal!);
    await waiting.promise;
    return Response.json({ id: 1 });
  }, { preconnect: globalThis.fetch.preconnect });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(request);
  try {
    const pending = Promise.all([
      api("GET", "/api/runs/1", undefined, old.signal),
      api("POST", "/api/schedules", {}, old.signal),
      api("GET", "/api/runs/2"),
    ]);
    old.abort();
    waiting.resolve();
    const answers = await pending;
    expect(signals.map(signal => signal.aborted)).toEqual([true, false, false]);
    expect(answers).toEqual([null, { id: 1 }, { id: 1 }]);
  } finally {
    waiting.resolve();
    fetch.mockRestore();
  }
});
