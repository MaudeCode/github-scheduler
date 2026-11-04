// @ts-check
// What every signed-in page shares. Renders server projections from /api; validation, timing and status decisions live on the server.

/** @param {string} id */
export const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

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
  return res.status === 204 ? {} : res.json();
}

/** @param {string} message @param {boolean} [error] */
export function notify(message, error = false) {
  const el = $("status");
  el.textContent = message;
  el.className = error ? "error" : "";
}

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {string} [text] @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** @param {{label: string, tone: string}} badge */
export const badge = (badge) => el("span", badge.label, `badge tone-${badge.tone}`);

/** @param {string | null} iso */
export const when = (iso) => (iso ? new Date(iso).toLocaleString() : "—");

/** GitHub spells owners and repositories case-insensitively. @param {string} a @param {string} b */
export const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The `owner` of `owner/name`. @param {string} repository */
export const repositoryOwner = (repository) => repository.slice(0, repository.indexOf("/"));

/** The part of `owner/name` a picker shows under its organization. @param {string} repository */
export const repositoryName = (repository) => repository.slice(repository.indexOf("/") + 1);

const byName = new Intl.Collator("en", { sensitivity: "accent" }).compare;

/**
 * Sort `owner/name` strings under their owners, keeping the full names. Owners differing only in case share one group.
 * @param {string[]} list
 * @returns {{ owner: string, repositories: string[] }[]}
 */
export function groupRepositories(list) {
  /** @type {Map<string, { owner: string, repositories: string[] }>} */
  const groups = new Map();
  for (const repository of list) {
    const owner = repositoryOwner(repository);
    const group = groups.get(owner.toLowerCase()) ?? { owner, repositories: [] };
    group.repositories.push(repository);
    groups.set(owner.toLowerCase(), group);
  }
  for (const group of groups.values()) group.repositories.sort(byName);
  return [...groups.values()].sort((a, b) => byName(a.owner, b.owner));
}

/** An icon-only button. @param {string} label its accessible name and tooltip @param {string} icon a symbol in icons.svg @param {() => Promise<void>} action @param {string} [className] */
export function button(label, icon, action, className = "") {
  const b = el("button", undefined, `icon ${className}`);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.innerHTML = `<svg aria-hidden="true"><use href="/icons.svg#${icon}"></use></svg>`;
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      await action();
    } catch (err) {
      notify(/** @type {Error} */ (err).message, true);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

/**
 * A form in a `<dialog>`, with a `data-cancel` button and an `e-<field>` element per field the API can report.
 * `submit` closes the dialog once done; an error it throws shows on its field, or on the page when it names none.
 * @param {string} id the dialog @param {string[]} fields @param {(form: HTMLFormElement) => Promise<void>} submit
 */
export function formDialog(id, fields, submit) {
  const dialog = /** @type {HTMLDialogElement} */ ($(id));
  const form = /** @type {HTMLFormElement} */ (dialog.querySelector("form"));
  const clearErrors = () => {
    for (const f of fields) $(`e-${f}`).textContent = "";
  };
  dialog.querySelector("[data-cancel]")?.addEventListener("click", () => dialog.close());
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearErrors();
    try {
      await submit(form);
    } catch (err) {
      const errors = /** @type {any} */ (err).data?.fields;
      if (errors) for (const [f, message] of Object.entries(errors)) $(`e-${f}`).textContent = String(message);
      else notify(/** @type {Error} */ (err).message, true);
    }
  });
  return {
    /** Open it empty, or filled in by `fill`. @param {(form: HTMLFormElement) => void} [fill] */
    open(fill) {
      form.reset();
      clearErrors();
      fill?.(form);
      dialog.showModal();
    },
    close: () => dialog.close(),
  };
}

/** @param {HTMLTableRowElement} row @param {...(Node | string)} content */
export function cell(row, ...content) {
  const td = row.insertCell();
  td.append(...content);
  return td;
}

/** @param {{id: number, url: string | null} | null} run */
export function runLink(run) {
  if (!run) return "—";
  if (!run.url || !/^https?:\/\//.test(run.url)) return `#${run.id}`;
  const a = el("a", `#${run.id}`);
  a.href = run.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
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
  $("signed-in-as").textContent = first.session.label;
  // Release builds link to their release notes; a dev build has none.
  const release = /^\d+\.\d+\.\d+$/.test(first.version) ? `https://github.com/MaudeCode/github-scheduler/releases/tag/v${first.version}` : null;
  $("version").replaceChildren(release ? Object.assign(document.createElement("a"), { href: release, textContent: `v${first.version}` }) : `v${first.version}`);
  listen();
  return first;
}
