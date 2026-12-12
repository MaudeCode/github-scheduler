import { expect, spyOn, test } from "bun:test";
import { historyPage } from "../public/lib/api.js";

test("attempt updates reuse schedule choices and a deleted schedule is cleared before listing", async () => {
  const requests: string[] = [];
  const response = Object.assign(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({ schedules: [], occurrences: [{ id: 15 }] });
  }, { preconnect: globalThis.fetch.preconnect });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(response);
  try {
    const values = { schedule: "42", outcome: "pending" };
    const update = () => { values.schedule = ""; };
    expect(await historyPage(values, 100, update, [{ resource: "attempts", id: 42 }])).toEqual([{ id: 15 }]);
    expect(requests.splice(0)).toEqual(["/api/occurrences?limit=100&scheduleId=42&outcome=pending"]);
    await historyPage(values, 100, update, [{ resource: "schedules", id: 42 }]);
    expect(requests).toEqual(["/api/schedules", "/api/occurrences?limit=100&outcome=pending"]);
  } finally {
    fetch.mockRestore();
  }
});
