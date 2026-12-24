import { afterEach, expect, test } from "bun:test";
import { harness, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const preview = (cron: string, timezone: string, headers?: Record<string, string>) =>
  h.call("GET", `/api/cron-preview?${new URLSearchParams({ cron, timezone })}`, undefined, headers);

test("the preview lists the next three runs in the schedule's time zone, skipping a wall time DST removes", async () => {
  // 2026-03-08 02:30 does not exist in New York: clocks jump from 02:00 to 03:00.
  h = await harness({ start: "2026-03-07T12:00:00Z" });
  const res = await preview("30 2 * * *", "America/New_York");
  expect(res.status).toBe(200);
  expect(res.body.next).toEqual(["2026-03-09T06:30:00.000Z", "2026-03-10T06:30:00.000Z", "2026-03-11T06:30:00.000Z"]);

  const berlin = await preview("0 3 * * 1", "Europe/Berlin");
  expect(berlin.body.next).toEqual(["2026-03-09T02:00:00.000Z", "2026-03-16T02:00:00.000Z", "2026-03-23T02:00:00.000Z"]);
});

test("the preview rejects what schedule validation rejects, and requires the operator credential", async () => {
  h = await harness();
  const bad = await preview("61 * * * *", "Mars/Olympus_Mons");
  expect(bad.status).toBe(400);
  expect(bad.body.fields.cron).toContain("Invalid five-field cron expression");
  expect(bad.body.fields.timezone).toContain("IANA time zone");
  expect((await preview("0 3 * * *", "UTC", { authorization: "" })).status).toBe(401);
});
