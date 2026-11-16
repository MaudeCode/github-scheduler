// @ts-check
// Talking to the server: API calls, what a page kept from its last visit, and the page lifecycle (first view, live reloads, following GitHub).
import { $, tick } from "../ui/elements.js";
import { notify } from "../ui/notify.js";

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
export async function api(method, path, body) {
  const unavailable = (/** @type {string} */ why) => new Error(`GitHub Scheduler is unavailable (${why}), probably restarting. Try again in a moment.`);
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw unavailable("no connection");
  }
  if (res.status === 401) {
    location.reload();
    throw new Error("Signed out");
  }
  if (!res.ok) {
    // During a rollout the proxy answers with an empty or plain-text body, not the API's JSON.
    const data = await res.json().catch(() => null);
    if (!data && res.status >= 502) throw unavailable(`HTTP ${res.status}`);
    throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { data });
  }
  if (res.status === 204) return {};
  // A job log is the one plain-text answer.
  return res.headers.get("content-type")?.startsWith("text/plain") ? res.text() : res.json();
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
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

/** The build serving this page. An answer kept by another build may have another shape, so it is not used. */
const build = () => String(JSON.parse(document.getElementById("first-view")?.textContent ?? "{}").version);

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

/** Reload the lists whenever the server reports a change, and after every (re)connect to catch up on missed ones. */
function listen() {
  const events = new EventSource("/api/events");
  events.addEventListener("open", () => void refresh());
  events.addEventListener("change", () => void refresh());
  events.addEventListener("error", () => {
    // The browser retries a dropped stream by itself. It gives up on an error response
    // (signed out, or the proxy's 503 during a rollout): refresh() shows why, then listen again.
    if (events.readyState !== EventSource.CLOSED) return;
    void refresh();
    setTimeout(listen, 5_000);
  });
}

/** @type {() => Promise<void>} */
let loadPage;

let refreshing = /** @type {Promise<void> | null} */ (null);

let refreshAgain = false;

let refreshError = "";

/** Reload the page's lists; calls during a reload run once after it. An error stays shown until a later reload succeeds. */
export async function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = loadPage().then(
    () => {
      if (refreshError && $("status").textContent === refreshError) notify("");
      refreshError = "";
    },
    (err) => {
      refreshError = err.message;
      notify(refreshError, true);
    },
  );
  await refreshing;
  refreshing = null;
  if (refreshAgain) {
    refreshAgain = false;
    void refresh();
  }
}

/**
 * Fill in the shared shell and keep the page live with its own load function. Returns the data the
 * page arrived with, so its first paint needs no request.
 * @param {() => Promise<void>} load
 * @returns {any}
 */
export function start(load) {
  loadPage = load;
  const first = JSON.parse(/** @type {HTMLElement} */ ($("first-view")).textContent ?? "{}");
  listen();
  // A suspended home-screen app can return before its event stream reconnects.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void refresh();
  });
  tick();
  return first;
}

/** Runs still queued or in progress are read again this often while the page is visible. */
const FOLLOW_MS = 10_000;

/**
 * A page load that keeps following GitHub: while `read` resolves true, the page reloads every 10 seconds.
 * A failed read keeps the last answer, so a GitHub hiccup only delays the next reload.
 * @param {() => Promise<boolean>} read
 */
export function following(read) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let active = false;
  return async () => {
    clearTimeout(timer);
    try {
      active = await read();
    } finally {
      if (active) timer = setTimeout(() => !document.hidden && void refresh(), FOLLOW_MS);
    }
  };
}
