import { afterEach, expect, test } from "bun:test";
import { MINUTE, OPERATOR_TOKEN, harness, type Harness } from "./harness";

let h: Harness;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | undefined;
afterEach(async () => {
  await reader?.cancel();
  reader = pending = undefined;
  h?.cleanup();
});

const decoder = new TextDecoder();
/** The next chunk on the stream, or "timeout" when nothing arrives in time (the read stays pending for the next call). */
async function next(): Promise<string> {
  pending ??= reader!.read();
  const chunk = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
  if (!chunk) return "timeout";
  pending = undefined;
  return decoder.decode(chunk.value);
}

test("the page arrives with schedules and history embedded, with stored text unable to break out of the script element", async () => {
  h = harness();
  const s = await h.createSchedule({ name: "</script><img src=x onerror=alert(1)>" });
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/");
  const embedded = page.text.match(/<script id="first-view" type="application\/json">(.*?)<\/script>/s)![1]!;
  expect(embedded).not.toContain("<");
  const first = JSON.parse(embedded);
  expect(first.schedules.map((x: { name: string }) => x.name)).toEqual([s.name]);
  expect(first.occurrences).toHaveLength(1);
  expect(first.session.label).toBe("Signed in with the operator token");
});

test("an open event stream is told about API writes and scheduler ticks that change something, and nothing else", async () => {
  h = harness({ start: "2026-11-02T12:00:30Z" });
  const res = await h.app.fetch(new Request("http://scheduler.test/api/events", { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  reader = res.body!.getReader();
  expect(await next()).toBe("retry: 3000\n\n");

  await h.createSchedule({ cron: "* * * * *" });
  expect(await next()).toStartWith("event: change\n");

  await h.tick(); // nothing is due yet
  await h.call("GET", "/api/schedules");
  expect(await next()).toBe("timeout");

  h.clock.advance(MINUTE);
  await h.tick(); // the minute's occurrence is dispatched
  expect(await next()).toStartWith("event: change\n");
});

test("the event stream requires the operator credential", async () => {
  h = harness();
  expect((await h.app.fetch(new Request("http://scheduler.test/api/events"))).status).toBe(401);
});
