import assert from "node:assert/strict";
import { deliver } from "./harness";

const RUNS = "example-org/api";
const RELEASES = "acme-labs/cli";
/** Numbers the changes across every call. The server embeds its last answer in the next page, so a repeated one would show before it is read. */
let changes = 0;

/**
 * Someone comes back to an open tab after GitHub delivered something. The page reads once when that read is as new as
 * the event stream it reopened, and again when it is not.
 * @param {import("playwright-core").BrowserContext} signedIn @param {string} origin
 * @param {import("./harness").Harness} h @param {Record<string, unknown> & { id: number }} schedule One with a dispatch, for the pages that name it. */
export async function checkReturnReads(signedIn, origin, h, schedule) {
  // Pages of one context share its clock, and this one's is stopped.
  const context = await /** @type {import("playwright-core").Browser} */ (signedIn.browser()).newContext({ storageState: await signedIn.storageState() });
  const delivery = (/** @type {string} */ repository, /** @type {number} */ run) =>
    deliver(h, h.app.store.getWebhook()?.secret ?? "", "workflow_run", { repository: { full_name: repository }, workflow_run: { id: run } });
  const rename = (/** @type {number} */ n) => h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: `Return ${n}` });
  const named = (/** @type {import("playwright-core").Page} */ tab, /** @type {number} */ n) => tab.locator("main").getByText(`Return ${n}`, { exact: true }).first();
  const added = /** @type {any[]} */ ([]);
  /** For each page: the read that counts, a change it shows, and where that change shows. `loads` pages also read on opening. */
  const history = { path: "/history", read: "/api/occurrences", loads: false, change: rename, shown: named };
  const runs = {
    path: `/runs?repository=${RUNS}`, read: "/api/runs", loads: true,
    change(/** @type {number} */ n) {
      const run = h.fake.addRun({ repository: RUNS, workflow: "ci.yml", event: "push", ref: `return-${n}`, status: "completed", conclusion: "success", createdAt: Date.now() });
      added.push(run);
      return delivery(RUNS, run.id);
    },
    shown: (/** @type {import("playwright-core").Page} */ tab, /** @type {number} */ n) => tab.locator("#run-list a", { hasText: `return-${n}` }),
  };
  const views = [
    history,
    { path: "/", read: "/api/schedules", loads: false, change: rename, shown: named },
    runs,
    { ...runs, path: `${runs.path}&run=1` }, // a chosen run that is gone: its 404 is an answer, not a failed read
    { ...runs, path: "/runs", partial: { repository: null, runs: [], unavailable: [RUNS] } }, // a list GitHub answered only in part
    {
      path: `/releases?repository=${RELEASES}`, read: `/api/releases?repository=${encodeURIComponent(RELEASES)}`, loads: true,
      change: (/** @type {number} */ n) => h.call("PUT", `/api/release-repositories?repository=${RELEASES}`, { patchAfterDays: 30 + n }),
      shown: (/** @type {import("playwright-core").Page} */ tab, /** @type {number} */ n) => tab.locator(`#release-list .mark[title="Automatic patch after ${30 + n} days"]`),
    },
  ];

  /** Open a page, then hide it. The page's clock stands still, so none of its polls adds a read.
   * @param {(typeof views)[number]} view @param {(open: Opened) => Promise<void>} check */
  async function returning(view, check) {
    // An earlier check's delivery is told of once its repository goes quiet, which would count as a change here.
    await h.app.drain();
    const tab = await context.newPage();
    try {
      const now = Date.now();
      await tab.clock.install({ time: new Date(now) });
      await tab.clock.pauseAt(new Date(now + 1_000));
      const isRead = (/** @type {string} */ url) => url === origin + view.read || url.startsWith(`${origin}${view.read}${view.read.includes("?") ? "&" : "?"}`);
      const connected = () => tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/events");
      const visible = (/** @type {boolean} */ shown) => tab.evaluate((hidden) => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
        document.dispatchEvent(new Event("visibilitychange"));
      }, !shown);
      await Promise.all([connected(), view.loads && tab.waitForResponse((r) => isRead(r.url())), tab.goto(origin + view.path)]);
      await visible(false);
      const reads = /** @type {string[]} */ ([]);
      tab.on("request", (request) => void (isRead(request.url()) && reads.push(request.url())));
      await check({ tab, reads, isRead, connected, show: () => visible(true) });
    } finally {
      await tab.close();
    }
  }
  /** @typedef {{ tab: import("playwright-core").Page, reads: string[], isRead(url: string): boolean, connected(): Promise<unknown>, show(): Promise<void> }} Opened */

  /** Keep the page's event stream from connecting until the returned function is called. @param {import("playwright-core").Page} tab */
  async function holdStream(tab) {
    const gate = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    await tab.route("**/api/events*", async (route) => {
      await gate.promise;
      await route.continue().catch(() => {});
    });
    return gate.resolve;
  }

  try {
    for (const view of views) {
      // The stream connects while the returning read is on its way, which is the usual order.
      await returning(view, async ({ tab, reads, isRead, connected, show }) => {
        const first = ++changes;
        await view.change(first);
        await delivery("acme-labs/docs", 1); // on none of these pages
        const stream = connected();
        await tab.route((url) => isRead(url.href), async (route) => {
          await stream;
          await route.continue();
        }, { times: 1 });
        await show();
        await view.shown(tab, first).waitFor();
        const later = ++changes;
        await view.change(later);
        await view.shown(tab, later).waitFor();
        assert.equal(reads.length, 2, `${view.path}: one read on return, and one for a later change`);
      });

      // An answer that failed is not what the stream's revision promises, whether or not the page reports it as its own failure.
      await returning(view, async ({ tab, isRead, show }) => {
        const connect = await holdStream(tab);
        await tab.route((url) => isRead(url.href), async (route) => {
          // The server's own answer, headers included, with less in it.
          if ("partial" in view) await route.fulfill({ response: await route.fetch(), json: view.partial });
          else await route.fulfill({ status: 503, json: { error: "Read interrupted" } });
        }, { times: 1 });
        const change = ++changes;
        await view.change(change);
        const failed = tab.waitForResponse((r) => isRead(r.url()));
        await show();
        await failed;
        connect();
        await view.shown(tab, change).waitFor();
      });
    }

    // A delivery about another repository than the chosen one, in time for the read on return. The server tells of it only afterwards.
    await returning(/** @type {(typeof views)[number]} */ (views.at(-1)), async ({ tab, show }) => {
      const row = (/** @type {string} */ status) => tab.locator("#release-list a", { hasText: "mobile" }).filter({ hasText: status });
      await row("Failure").waitFor();
      added.push(h.fake.addRun({ repository: "example-org/mobile", workflow: "release.yml", event: "push", ref: "v0.8.0", status: "completed", conclusion: "success", createdAt: Date.now() }));
      await delivery("example-org/mobile", 1);
      await show();
      await row("Success").waitFor();
    });

    await returning(history, async ({ tab, reads, connected, show }) => {
      const connect = await holdStream(tab);
      const first = ++changes;
      await history.change(first);
      await show();
      await history.shown(tab, first).waitFor();
      const stream = connected();
      connect();
      await stream;
      const later = ++changes;
      await history.change(later);
      await history.shown(tab, later).waitFor();
      assert.equal(reads.length, 2, "a returning read that ended before the stream connected still counts");
    });

    await returning(history, async ({ tab, show }) => {
      const connect = await holdStream(tab);
      const first = ++changes;
      await history.change(first);
      await show();
      await history.shown(tab, first).waitFor();
      const later = ++changes;
      await history.change(later);
      connect();
      await history.shown(tab, later).waitFor(); // changed between the read and the stream
    });

    await returning(history, async ({ tab, reads, show }) => {
      const connect = await holdStream(tab);
      h.restart();
      const first = ++changes;
      await history.change(first);
      await show();
      await history.shown(tab, first).waitFor();
      assert.equal(reads.length, 1, "a restarted server's page is read on return");
      // The next server counts its revisions from zero again, so a lower one is not an older one.
      h.restart();
      const later = ++changes;
      await history.change(later);
      connect();
      await history.shown(tab, later).waitFor();
    });

    // A schedule's dispatches load beside the list, and may fail after the list has been read and the stream has connected.
    await returning({ ...history, path: `/?schedule=${schedule.id}` }, async ({ tab, reads, isRead, connected, show }) => {
      const change = ++changes;
      await rename(change);
      const stream = connected();
      await tab.route((url) => isRead(url.href), async (route) => {
        await stream;
        await named(tab, change).waitFor();
        await route.fulfill({ status: 503, json: { error: "Read interrupted" } });
      }, { times: 1 });
      const failed = tab.waitForResponse((r) => isRead(r.url()) && r.status() === 503);
      const recovered = tab.waitForResponse((r) => isRead(r.url()) && r.ok());
      await show();
      await failed;
      await recovered;
      assert.equal(reads.length, 2);
    });
  } finally {
    await context.close();
    for (const run of added) h.fake.runs.splice(h.fake.runs.indexOf(run), 1);
    await delivery(RUNS, 1);
    await delivery("example-org/mobile", 1);
    await delivery("example-org/web", 1); // the demo's last delivery, which the Webhook page names
    await h.call("PUT", `/api/release-repositories?repository=${RELEASES}`, { patchAfterDays: null });
    await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);
    // The server reads what these deliveries marked a moment later, then tells every page. The next check opens its own after that.
    for (const end = Date.now() + 10_000; h.app.store.markedAnswers(h.app.source).length && Date.now() < end; ) await Bun.sleep(50);
  }
}
