// @ts-check
// Talking to the server: API calls, what a page kept from its last visit, and the page lifecycle (first view, live reloads, following GitHub).
import { $, tick } from "../ui/elements.js";
import { startRail } from "./duo.js";
import { notify } from "../ui/notify.js";

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @param {AbortSignal} [obsolete] Only GET requests can be superseded.
 */
export async function api(method, path, body, obsolete) {
  const lifetime = departure.signal;
  const signal = method === "GET" && obsolete ? AbortSignal.any([lifetime, obsolete]) : lifetime;
  const read = method === "GET" ? reading : null;
  try {
    const result = await request(method, path, body, signal, read);
    return signal.aborted ? cancelled() : result;
  } catch (err) {
    if (signal.aborted) return cancelled();
    // Pages show some failures in place, so the load that asked may still succeed.
    if (/** @type {any} */ (err).retryable !== false) read?.revisions.push("");
    throw err;
  }

  // A restored page starts its own refresh. Superseded reads in this document must release their slot.
  function cancelled() {
    return lifetime.aborted ? new Promise(() => {}) : null;
  }
}

/** @param {string} method @param {string} path @param {unknown} body @param {AbortSignal} signal @param {FullRead | null} read */
async function request(method, path, body, signal, read) {
  const answered = () => read?.revisions.push(res.headers.get("X-Scheduler-Revision") ?? "");
  const unavailable = (/** @type {string} */ why) => Object.assign(new Error(`Pipeline is unavailable (${why}), probably restarting. Try again in a moment.`), { retryable: method === "GET" });
  /** @type {Response} */
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch {
    throw unavailable("no connection");
  }
  if (signal.aborted) return null;
  if (res.status === 401) {
    location.reload();
    throw new Error("Signed out");
  }
  if (!res.ok) {
    // During a rollout the proxy answers with an empty or plain-text body, not the API's JSON.
    const data = await res.json().catch(() => null);
    if (!data && res.status >= 502) throw unavailable(`HTTP ${res.status}`);
    const retryable = method === "GET" && data?.retryable !== false && (res.status >= 500 || res.status === 408 || res.status === 429);
    // A refusal that would only be repeated, such as a run that is gone, is an answer.
    if (!retryable) answered();
    throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { data, retryable });
  }
  answered();
  if (res.status === 204) return {};
  // A job log is the one plain-text answer.
  if (res.headers.get("content-type")?.startsWith("text/plain")) return res.text();
  const result = await res.json();
  // GitHub did not answer for some repositories, so the list may be missing what changed.
  if (result.unavailable?.length) read?.revisions.push("");
  return result;
}

/** Reads for one selection share a lifetime, independently of writes and other panes. */
export function readGroup() {
  let controller = new AbortController();
  return {
    get: (/** @type {string} */ path) => api("GET", path, undefined, controller.signal),
    cancel() {
      controller.abort();
      controller = new AbortController();
    },
  };
}

/**
 * Read dispatch history after resolving any changes to the schedule choices.
 * @param {Record<string, string>} values Mutable filter values, including a schedule that may have disappeared.
 * @param {number} limit
 * @param {(rows: any[]) => void} choices
 * @param {Change[]} [changes]
 * @param {ReturnType<typeof readGroup>} [reads]
 */
export async function historyPage(values, limit, choices, changes, reads = readGroup()) {
  if (!changes || changes.some((c) => c.resource === "schedules")) {
    const { schedules } = await api("GET", "/api/schedules");
    choices(schedules);
  }
  const { schedule, repository, outcome } = values;
  const query = new URLSearchParams({ limit: String(limit), ...(schedule && { scheduleId: schedule }), ...(repository && { repository }), ...(outcome && { outcome }) });
  const result = await reads.get(`/api/occurrences?${query}`);
  if (!result) return null;
  return schedule === values.schedule && repository === values.repository && outcome === values.outcome ? result.occurrences : null;
}

/** Start the chosen detail alongside the list, then follow the selection the new list actually kept.
 * @param {string | null} initial @param {(id: string, replacement: boolean) => Promise<void>} read */
export function selectedRead(initial, read) {
  const pending = initial ? read(initial, false) : null;
  return (/** @type {string | null} */ current) => current === initial ? pending : current ? read(current, true) : null;
}

/** A choice this browser made earlier, such as the repository a page was on. Null when there is none, or the browser keeps nothing. @param {string} key @returns {any} */
export function recall(key) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/** @param {string} key @param {unknown} value */
export function keep(key, value) {
  try {
    const encoded = JSON.stringify(value);
    if (localStorage.getItem(key) !== encoded) localStorage.setItem(key, encoded);
  } catch {}
}

/** The build serving this page. An answer kept by another build may have another shape, so it is not used. */
let embedded;
const firstView = () => (embedded ??= JSON.parse(document.getElementById("first-view")?.textContent ?? "{}"));
const build = () => String(firstView().version);

/**
 * An answer from the server that a page kept on its last visit, so the next one paints at once. Null when there
 * is none, or when another build of the app kept it.
 * @param {string} key @returns {any}
 */
export function recallAnswer(key) {
  const kept = recall(key);
  return kept?.build === build() ? kept.answer : null;
}

/** @param {string} key @param {unknown} answer */
export const keepAnswer = (key, answer) => keep(key, { build: build(), answer });

/**
 * The copy of an answer whose GitHub read started later; one without `checkedAt` is the oldest.
 * @param {any} kept @param {any} embedded The one to take when neither is newer.
 */
export const newer = (kept, embedded) => (!embedded || (kept?.checkedAt ?? "") > (embedded.checkedAt ?? "") ? kept : embedded);

/**
 * Paint a page from what it kept. If that no longer fits (the same build, but what it describes has changed
 * shape or gone), the kept answer is dropped and the page painted without it, rather than left broken.
 * @param {() => void} paint @param {() => void} forget
 */
export function paintKept(paint, forget) {
  try {
    paint();
  } catch {
    forget();
    paint();
  }
}

/** @typedef {{ resource: string, repository?: string, id?: number, seen?: string }} Change `seen` is a revision: an answer at least that new shows the change already. */
let revision = "";
let pageName = "";

/**
 * The newest full read, and it again while it is in flight. Its revisions are those its requests arrived at, "" for one that failed and may yet succeed.
 * @typedef {{ revisions: string[] }} FullRead
 */
let full = /** @type {FullRead | null} */ (null);
let reading = /** @type {FullRead | null} */ (null);

/** Whether everything a full read got is at least as new as `wanted`. Revisions count the changes to one database, so those of two cannot be compared.
 * @param {FullRead | null} read @param {string} wanted */
function asNewAs(read, wanted) {
  const [database, count] = wanted.split(":");
  return Boolean(read?.revisions.length) && read?.revisions.every((r) => r.startsWith(`${database}:`) && Number(r.split(":")[1]) >= Number(count));
}

/** @param {Change} change */
function relevant({ resource, repository }) {
  if (resource === "attempts" || resource === "schedules") return pageName === "schedules" || pageName === "history";
  if (resource === "release") return pageName === "releases";
  if (resource === "runs" || resource === "run") {
    const selected = new URLSearchParams(location.search).get("repository");
    return pageName === "runs" && (!selected || !repository || selected.toLowerCase() === repository.toLowerCase());
  }
  return pageName === resource;
}

/** @type {((count: number) => void) | undefined} */
let onReview;

/** Keep the shared sidebar, the Duo rail that reads it and the History shortcut in step.
 * @param {{ reviewCount?: number, reviewTitle?: string }} data */
function updateReview({ reviewCount, reviewTitle }) {
  if (reviewCount === undefined) return;
  const link = document.querySelector('.side nav a[href="/history"]');
  if (!link) return;
  const badge = link.querySelector(".nav-count");
  if (!reviewCount) badge?.remove();
  else if (badge?.textContent !== String(reviewCount)) {
    const node = badge ?? document.createElement("b");
    node.className = "nav-count";
    node.setAttribute("title", reviewTitle ?? "");
    node.textContent = String(reviewCount);
    if (!badge) link.append(node);
  }
  onReview?.(reviewCount);
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let pendingNotice;
let synced = false;
/** Whether the server says webhooks are working. While they are, and the stream is connected, it tells of every change. */
let webhooks = false;
let onTold = () => {};

/** @param {boolean} connected @param {boolean} [working] What the server last said when left out. */
function hearing(connected, working = webhooks) {
  synced = connected;
  webhooks = working;
  onTold();
}

function connection(/** @type {string} */ message) {
  clearTimeout(pendingNotice);
  notify(document.hidden || leaving ? "" : message, false, retryLive);
}

async function retryLive() {
  if (document.hidden || leaving) return;
  if (!synced) {
    events?.close();
    events = null;
    connection("Reconnecting…");
    listen();
  }
  await refresh(undefined, true);
}

function stopListening() {
  events?.close();
  events = null;
  hearing(false);
  connection("");
}

/** The stream opens by saying what changed since `revision`, across a restart too, or not saying when that is too long ago: then everything is read. */
function listen() {
  if (events || document.hidden || leaving) return;
  synced = false;
  if (!document.getElementById("live-status")) pendingNotice = setTimeout(() => connection("Live updates delayed"), 5_000);
  const stream = (events = new EventSource(`/api/events?scoped=1&since=${encodeURIComponent(revision)}`));
  stream.addEventListener("sync", (event) => {
    if (events !== stream) return;
    const sync = JSON.parse(/** @type {MessageEvent} */ (event).data);
    updateReview(sync);
    const current = sync.revision;
    const changes = /** @type {Change[] | undefined} */ (sync.changes?.filter(relevant));
    const known = changes?.length === 0;
    const read = full;
    revision = current;
    hearing(true, sync.webhooks);
    const missed = () => !known && !asNewAs(read, current);
    if (refreshError || missed()) connection("Catching up…");
    else if (!refreshing) connection("");
    // The read on return began before the stream connected, and may turn out to be as new. So may what it left loading in the pane.
    void Promise.resolve(refreshing).then(async () => {
      // A matching revision may have reached the stream while its HTTP read failed. A read that fails after this one is not retried here.
      const failed = refreshError;
      if (!failed && !known) await paneRead?.();
      // A full read that began since then covers this.
      if (events !== stream || full !== read || !(failed || missed())) return;
      connection("Catching up…");
      // What that read failed to get may be none of what changed.
      void refresh(failed || read?.revisions.includes("") ? undefined : changes);
    });
  });
  stream.addEventListener("change", (event) => {
    if (events !== stream) return;
    const data = JSON.parse(/** @type {MessageEvent} */ (event).data);
    updateReview(data);
    hearing(synced, data.webhooks);
    if (!Array.isArray(data.changes) || data.previous !== revision) {
      revision = data.revision;
      void refresh();
      return;
    }
    revision = data.revision;
    const changes = data.changes.filter(relevant);
    if (changes.length) void refresh(changes);
  });
  stream.addEventListener("error", () => {
    // The browser retries a dropped stream by itself. It gives up on an error response
    // (signed out, or the proxy's 503 during a rollout): refresh() shows why, then listen again.
    if (events !== stream) return;
    hearing(false);
    connection("Reconnecting…");
    if (stream.readyState !== EventSource.CLOSED) return;
    if (events === stream) events = null;
    void refresh();
    setTimeout(listen, 5_000);
  });
}

/**
 * The page's one event stream. Only a visible page holds it: a browser allows a site a handful of connections
 * over HTTP/1.1, so a stream kept by every background tab would leave none for the tab in front.
 * @type {EventSource | null}
 */
let events = null;

/**
 * Leaving the page ends its requests in flight here, before the browser cuts them off and reports each as a
 * failure. `leaving` tells such an ending from a fault.
 */
let leaving = false;
let departure = new AbortController();
addEventListener("pagehide", () => {
  leaving = true;
  stopListening();
  departure.abort();
  // Fetches cut off on departure deliberately never resolve. A restored page needs a new refresh slot.
  refreshing = null;
  reading = full = null;
  resuming = null;
  refreshAgain = freshAgain = false;
  queued.clear();
});
addEventListener("pageshow", () => {
  leaving = false;
  if (departure.signal.aborted) departure = new AbortController();
});

/** @type {(changes?: Change[], fresh?: boolean) => Promise<void>} */
let loadPage;
/** @type {(() => Promise<unknown> | undefined) | undefined} */
let paneRead;

let refreshing = /** @type {Promise<void> | null} */ (null);

/** A full read subsumes queued changes. Otherwise retain every affected resource until the next read. */
let refreshAgain = false;
/** Whether that full read is one a person asked for. */
let freshAgain = false;
/** @type {Map<string, Change>} */
const queued = new Map();

let refreshError = "";

/** Reload the page's lists; calls during a reload run once after it. An error stays shown until a later reload succeeds.
 * @param {Change[]} [changes]
 * @param {boolean} [fresh] A person asked: have the server read GitHub rather than answer with what it saved. */
export async function refresh(changes, fresh = false) {
  if (refreshing) {
    if (fresh) freshAgain = true;
    if (!changes) refreshAgain = true;
    else if (!refreshAgain) for (const change of changes) queued.set(JSON.stringify(change), change);
    return;
  }
  // Someone who came back to the page read this before the server told of it.
  if (!refreshError) changes = changes?.filter((c) => !c.seen || !asNewAs(full, c.seen));
  if (changes && !changes.length) return;
  const generation = departure;
  if (!changes) reading = full = { revisions: [] };
  const pending = loadPage(changes, fresh).then(
    () => {
      if (generation.signal.aborted) return;
      if (refreshError && $("status").textContent === refreshError) notify("");
      refreshError = "";
      if (synced && !refreshAgain && !queued.size) connection("");
    },
    (err) => {
      if (generation.signal.aborted) return;
      refreshError = err.message;
      if (synced) connection("Updates delayed");
      notify(refreshError, true);
    },
  );
  refreshing = pending;
  await pending;
  if (pending !== refreshing) return;
  refreshing = reading = null;
  if (refreshAgain || queued.size) {
    const next = refreshAgain ? undefined : [...queued.values()];
    const asked = freshAgain;
    refreshAgain = freshAgain = false;
    queued.clear();
    void refresh(next, asked);
  }
}

/** A restored page can report both pageshow and visibilitychange while the same read is pending. */
let resuming = /** @type {Promise<void> | null} */ (null);
function resume() {
  if (leaving || document.hidden || resuming) return;
  listen();
  const pending = refresh();
  resuming = pending;
  void pending.finally(() => {
    if (resuming === pending) resuming = null;
  });
}

/**
 * Fill in the shared shell and keep the page live with its own load function. Returns the data the
 * page arrived with, so its first paint needs no request.
 * @param {(changes?: Change[], fresh?: boolean) => Promise<void>} load
 * @param {(count: number) => void} [review]
 * @param {() => Promise<unknown> | undefined} [detailRead] Independent pane work started by the page loader.
 * @returns {any}
 */
export function start(load, review, detailRead) {
  onReview = review;
  review?.(Number(document.querySelector('.side nav a[href="/history"] .nav-count')?.textContent ?? 0));
  loadPage = load;
  paneRead = detailRead;
  startRail(async () => {
    // Join an existing read and its queued full refresh before ending the native indicator.
    const previous = detailRead?.();
    const pending = refreshing;
    await refresh(undefined, true);
    if (pending) {
      await pending;
      await refreshing;
    }
    // Keep the indicator up for new pane work without blocking later live or resume reads.
    const detail = detailRead?.();
    if (detail !== previous) await detail;
  });
  const first = firstView();
  revision = first.revision;
  pageName = first.page;
  // A profile picture that will not load gives way to the person's initials.
  const picture = /** @type {HTMLImageElement | null} */ (document.querySelector(".avatar img"));
  const lost = () => picture?.replaceWith(picture.dataset.initials ?? "");
  if (picture?.complete && !picture.naturalWidth) lost();
  else picture?.addEventListener("error", lost);
  listen();
  // A suspended home-screen app can return before its event stream reconnects.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopListening();
      resuming = null;
    } else resume();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) resume();
  });
  tick();
  return first;
}

/** Runs still queued or in progress are read again this often while the page is visible. */
const FOLLOW_MS = 10_000;

const IDLE_MS = 60_000;
const MAX_IDLE_MS = 4 * IDLE_MS;

/** One timer for active steps and idle discovery. An unrelated event cannot postpone a pending poll. Idle discovery
 * stops while the server tells of every change, unless something on the page could not be read.
 * @param {(changes?: Change[], fresh?: boolean) => Promise<boolean>} read
 * @param {() => boolean} [incomplete] Whether what the last read got is missing something GitHub or the server failed to give.
 */
export function following(read, incomplete = () => false) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let active = false;
  let failed = false;
  let delay = IDLE_MS;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    delay = IDLE_MS;
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  window.addEventListener("pagehide", stop);

  function schedule() {
    if (synced && webhooks && !active && !failed && !incomplete()) return stop();
    if (timer !== undefined || document.hidden || leaving) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (document.hidden || leaving) return;
      if (!active) delay = Math.min(delay * 2, MAX_IDLE_MS);
      void refresh([{ resource: "poll" }]);
    }, active ? FOLLOW_MS : delay);
  }

  onTold = schedule;
  return async (/** @type {Change[] | undefined} */ changes = undefined, fresh = false) => {
    const generation = departure;
    failed = true;
    try {
      const next = await read(changes, fresh);
      if (generation.signal.aborted) return;
      if (next !== active) stop();
      active = next;
      failed = false;
    } finally {
      if (!generation.signal.aborted) schedule();
    }
  };
}
