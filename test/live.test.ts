import { afterEach, describe, expect, test } from "bun:test";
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

/** The data a page arrives with; a stored name that closed the script element would leave "<" in it. */
function firstView(html: string) {
  const embedded = html.match(/<script id="first-view" type="application\/json">(.*?)<\/script>/s)?.[1];
  expect(embedded).toBeString();
  expect(embedded).not.toContain("<");
  return JSON.parse(embedded!);
}
const names = (list: { name: string }[]) => list.map((x) => x.name);

test("/history arrives with schedules and runs embedded, with stored text unable to break out of the script element", async () => {
  h = harness();
  const s = await h.createSchedule({ name: "</script><img src=x onerror=alert(1)>$`" });
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/history");
  expect(page.status).toBe(200);
  const first = firstView(page.text);
  expect(names(first.schedules)).toEqual([s.name]);
  expect(first.occurrences).toHaveLength(1);
  expect(first.session.label).toBe("Signed in with the operator token");
});

test("/ arrives with schedules embedded and has no history", async () => {
  h = harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/");
  const first = firstView(page.text);
  expect(names(first.schedules)).toEqual([s.name]);
  expect(first.occurrences).toBeUndefined();
  expect(page.text).not.toContain('id="history"');
});

describe("the /history filter", () => {
  async function twoSchedules() {
    h = harness();
    const a = await h.createSchedule({ name: "A" });
    const b = await h.createSchedule({ name: "B" });
    for (const s of [a, b]) await h.call("POST", `/api/schedules/${s.id}/trigger`);
    return { a, b };
  }

  test("a schedule ID in the URL selects it, and its history is the first paint", async () => {
    const { a } = await twoSchedules();
    const first = firstView((await h.call("GET", `/history?schedule=${a.id}`)).text);
    expect(first.filter).toBe(a.id);
    expect(first.occurrences.map((o: { scheduleName: string }) => o.scheduleName)).toEqual(["A"]);
    expect(names(first.schedules)).toEqual(["A", "B"]);
  });

  test.each(["", "?schedule=", "?schedule=999", "?schedule=abc", "?schedule=-1"])("%p shows all history", async (query) => {
    await twoSchedules();
    const first = firstView((await h.call("GET", `/history${query}`)).text);
    expect(first.filter).toBeNull();
    expect(first.occurrences).toHaveLength(2);
  });
});

test("every page has the same header, marking itself as the current page", async () => {
  h = harness();
  const header = async (path: string) => (await h.call("GET", path)).text.match(/<header.*?<\/header>/s)?.[0] ?? "";
  const schedules = await header("/");
  const history = await header("/history");
  expect(schedules).toContain('<a href="/" aria-current="page">Schedules</a><a href="/history">History</a>');
  expect(history).toContain('<a href="/">Schedules</a><a href="/history" aria-current="page">History</a>');
  expect(history.replace(' aria-current="page"', "")).toBe(schedules.replace(' aria-current="page"', ""));
  expect(schedules).toContain('action="/logout"');
});

test.each(["/", "/history"])("the icons %s references are in a sprite served as SVG", async (path) => {
  h = harness();
  const icons = [...(await h.call("GET", path)).text.matchAll(/\/icons\.svg#([\w-]+)/g)].map((m) => m[1]);
  expect(icons.length).toBeGreaterThan(0);
  const sprite = await h.call("GET", "/icons.svg");
  expect(sprite.headers.get("content-type")).toBe("image/svg+xml");
  for (const icon of icons) expect(sprite.text).toContain(`<symbol id="${icon}"`);
});

test.each(["/", "/history"])("the scripts %s loads are served, including what they import", async (path) => {
  h = harness();
  const [, entry] = (await h.call("GET", path)).text.match(/<script type="module" src="([^"]+)"/) ?? [];
  const script = await h.call("GET", entry ?? "/missing");
  expect(script.status).toBe(200);
  const imported = await h.call("GET", script.text.match(/from "\.(\/[^"]+)"/)?.[1] ?? "/missing");
  expect(imported.status).toBe(200);
  expect(imported.headers.get("content-type")).toBe("text/javascript");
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
