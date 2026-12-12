import { expect, spyOn, test } from "bun:test";
import { api } from "../public/lib/api.js";

test("transient run reads allow stale data, removal and refused access do not", async () => {
  const fetch = spyOn(globalThis, "fetch");
  try {
    for (const [status, body, retryable] of [
      [503, {}, true], [502, { retryable: false }, false], [403, {}, false], [404, {}, false], [429, {}, true],
    ] as const) {
      fetch.mockResolvedValueOnce(Response.json({ error: "unavailable", ...body }, { status }));
      await expect(api("GET", "/api/runs/42?repository=example%2Fweb")).rejects.toMatchObject({ retryable });
    }
  } finally {
    fetch.mockRestore();
  }
});
