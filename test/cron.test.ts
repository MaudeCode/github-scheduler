import { expect, test } from "bun:test";
import { occurrences, parseCron } from "../src/cron";

const between = (cron: string, tz: string, after: string, until: string) =>
  [...occurrences(parseCron(cron), tz, Date.parse(after), Date.parse(until))].map((t) => new Date(t).toISOString());

test.each([
  {
    name: "converts local wall-clock times to UTC across a DST change",
    cron: "0 9 * * *",
    tz: "Europe/Berlin",
    after: "2026-03-27T00:00:00Z",
    until: "2026-03-31T00:00:00Z",
    expected: ["2026-03-27T08:00:00.000Z", "2026-03-28T08:00:00.000Z", "2026-03-29T07:00:00.000Z", "2026-03-30T07:00:00.000Z"],
  },
  {
    name: "skips a spring-forward slot that does not exist",
    cron: "30 2 * * *",
    tz: "America/New_York",
    after: "2026-03-07T00:00:00Z",
    until: "2026-03-10T00:00:00Z",
    expected: ["2026-03-07T07:30:00.000Z", "2026-03-09T06:30:00.000Z"],
  },
  {
    name: "runs a repeated autumn slot once, at its first instant",
    cron: "*/30 1 * * *",
    tz: "America/New_York",
    after: "2026-11-01T00:00:00Z",
    until: "2026-11-01T12:00:00Z",
    expected: ["2026-11-01T05:00:00.000Z", "2026-11-01T05:30:00.000Z"],
  },
])("$name", ({ cron, tz, after, until, expected }) => {
  expect(between(cron, tz, after, until)).toEqual([...expected]);
});
