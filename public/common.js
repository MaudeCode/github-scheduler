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
  if (res.status === 204) return {};
  // A job log is the one plain-text answer.
  return res.headers.get("content-type")?.startsWith("text/plain") ? res.text() : res.json();
}

/** @param {string} message @param {boolean} [error] */
/** @type {ReturnType<typeof setTimeout> | undefined} */
let notifyTimer;
/** Show a line at the top of the page. Errors stay until replaced; confirmations fade after a few seconds. @param {string} message @param {boolean} [error] */
export function notify(message, error = false) {
  const el = $("status");
  el.textContent = message;
  el.className = error ? "error" : "";
  clearTimeout(notifyTimer);
  if (message && !error) notifyTimer = setTimeout(() => el.textContent === message && notify(""), 6_000);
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

const DATE_TIME = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const DATE_TIME_YEAR = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** A moment in the browser's zone: "Nov 4, 03:55 PM", with the year once it differs from this one. @param {string | null} iso */
export const when = (iso) => (iso ? (new Date(iso).getFullYear() === new Date().getFullYear() ? DATE_TIME : DATE_TIME_YEAR).format(new Date(iso)) : "—");

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "long" });
/** How far `iso` is from now: "in 6 hours", "2 minutes ago", "yesterday". @param {string | null} iso */
export function relative(iso) {
  if (!iso) return "—";
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  /** @type {[Intl.RelativeTimeFormatUnit, number][]} */
  const units = [["year", 31_536_000], ["month", 2_592_000], ["week", 604_800], ["day", 86_400], ["hour", 3600], ["minute", 60]];
  for (const [unit, size] of units) if (Math.abs(seconds) >= size) return RELATIVE.format(Math.trunc(seconds / size), unit);
  return seconds <= 0 ? "just now" : "in under a minute";
}

/** An element showing how far `iso` is from now, kept current by `tick()`. @param {string} iso @param {string} [className] */
export function relativeEl(iso, className) {
  const node = el("span", relative(iso), className);
  node.dataset.rel = iso;
  return node;
}

/** Re-render every relative time on the page once a minute, so "in 10 minutes" does not go stale between changes. */
export function tick() {
  setInterval(() => {
    for (const node of document.querySelectorAll("[data-rel]")) node.textContent = relative(/** @type {HTMLElement} */ (node).dataset.rel ?? null);
  }, 60_000);
}

/** A moment as a table cell: relative first, absolute under it. @param {string | null} iso @param {string} [absolute] what to show under the relative time, defaulting to the browser-zone time */
export function moment(iso, absolute) {
  const wrap = el("div", undefined, "when");
  if (!iso) return wrap.append("—"), wrap;
  const rel = el("strong");
  rel.append(relativeEl(iso));
  wrap.append(rel, el("span", absolute ?? when(iso), "sub"));
  wrap.title = new Date(iso).toLocaleString();
  return wrap;
}

// The Repeat builder in the schedule editor writes one of these cron shapes; anything else is a custom expression.
export const CRON_SHAPES = /** @type {const} */ ({
  hourly: /^(\d{1,2}) \* \* \* \*$/,
  daily: /^(\d{1,2}) (\d{1,2}) \* \* \*$/,
  weekly: /^(\d{1,2}) (\d{1,2}) \* \* ([0-6])$/,
  monthly: /^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/,
});
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
/** The builder shapes in words: "Daily at 03:00". Anything else is null. @param {string} cron */
export function describeCron(cron) {
  for (const [name, shape] of Object.entries(CRON_SHAPES)) {
    const m = cron.trim().match(shape);
    if (!m) continue;
    const [minute = 0, hour = 0, day = 0] = m.slice(1).map(Number);
    if (minute > 59 || (name !== "hourly" && hour > 23) || (name === "monthly" && (day < 1 || day > 28))) continue;
    const at = `${pad(hour)}:${pad(minute)}`;
    if (name === "hourly") return `Hourly at :${pad(minute)}`;
    if (name === "daily") return `Daily at ${at}`;
    if (name === "weekly") return `${WEEKDAYS[day]}s at ${at}`;
    const ordinal = day === 1 ? "1st" : day === 2 ? "2nd" : day === 3 ? "3rd" : day === 21 ? "21st" : day === 22 ? "22nd" : day === 23 ? "23rd" : `${day}th`;
    return `Monthly on the ${ordinal} at ${at}`;
  }
  return null;
}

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
  for (const cancel of dialog.querySelectorAll("[data-cancel]")) cancel.addEventListener("click", () => dialog.close());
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
  const table = row.closest("table");
  td.dataset.label = table?.tHead?.rows[0]?.cells[td.cellIndex]?.textContent ?? "";
  td.append(...content);
  return td;
}

/** The buttons of a row, grouped so they stay together. @param {HTMLTableRowElement} row @param {...HTMLElement} buttons */
export function rowActions(row, ...buttons) {
  const td = cell(row, Object.assign(el("div", undefined, "row-action-group"), { role: "group" }));
  td.className = "row-actions";
  td.firstElementChild?.append(...buttons);
  return td;
}

/**
 * One dispatch on a timeline: a dot in its tone, when, which schedule, the dispatch state, the run and its result,
 * and the review actions an unresolved attempt needs. `compact` leaves out the schedule name (the pane already says it).
 * @param {any} o an occurrence view @param {{ compact?: boolean }} [options]
 */
export function dispatchItem(o, { compact = false } = {}) {
  const a = o.latestAttempt;
  const li = el("li");
  const t = el("span", undefined, "t");
  t.append(el("strong", TIME.format(new Date(o.scheduledAt))), o.trigger === "manual" ? "Manual" : "Scheduled");
  t.title = when(o.scheduledAt);
  const what = el("span", undefined, "what");
  what.append(badge(o.summary));
  if (a?.dispatch.error) what.append(el("span", a.dispatch.error, "sub"));
  if (o.retryAt) what.append(el("span", `Retry after ${when(o.retryAt)}`, "sub"));
  if (o.attempts.length > 1) what.append(el("span", `${o.attempts.length} attempts`, "sub"));
  const run = el("span", undefined, "run");
  if (a?.run || !compact) run.append(runLink(a?.run ?? null, a?.request.repository));
  const result = el("span", undefined, "result");
  if (a?.workflow) result.append(badge(a.workflow));
  const actions = el("span", undefined, "row-action-group");
  if (a && (a.needsReview || (a.dispatch.state === "accepted" && !a.run))) {
    actions.append(
      button("Check GitHub", "refresh-cw", async () => {
        const { occurrence } = await api("POST", `/api/attempts/${a.id}/reconcile`);
        notify(occurrence.latestAttempt.run ? `Linked run #${occurrence.latestAttempt.run.id}` : "No unique matching run found", !occurrence.latestAttempt.run);
        await refresh();
      }),
    );
  }
  if (a?.needsReview) {
    actions.append(
      button("Link run…", "link", async () => {
        const value = prompt("GitHub run ID created by this dispatch");
        if (!value) return;
        await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "dispatched", runId: Number(value) });
        await refresh();
      }),
      button("Mark not dispatched", "ban", async () => {
        if (!confirm("Confirm GitHub has no run for this dispatch. It will not be retried automatically.")) return;
        await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "not_dispatched" });
        await refresh();
      }),
    );
  }
  const dot = el("span", undefined, `dot tone-${o.summary.tone}`);
  if (compact) {
    const who = el("span", undefined, "who");
    who.append(what, result.childElementCount ? result : "");
    const rel = el("strong");
    rel.append(relativeEl(o.scheduledAt));
    t.replaceChildren(rel, `${DATE_TIME.format(new Date(o.scheduledAt))} · ${o.trigger === "manual" ? "Manual" : "Scheduled"}`);
    const tail = el("span", undefined, "tail");
    tail.append(run, actions);
    li.append(dot, who, t, tail);
  } else {
    const who = el("span", undefined, "who");
    const name = el("a", o.scheduleName, "name");
    name.href = `/?schedule=${o.scheduleId}`;
    who.append(name);
    li.append(t, dot, who, what, run, result, actions);
  }
  return li;
}

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
/** "Today", "Yesterday" or the date, for grouping a timeline by day. @param {string} iso */
export function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const days = Math.round((Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) / 86_400_000);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : `${DAY.format(d)}${d.getFullYear() === today.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
}

/** "3 schedules" beside a page heading. @param {string} id @param {number} n */
export const showCount = (id, n) => (($(id).textContent = n ? String(n) : ""), undefined);

/** The run in the site's own run view. @param {string} repository @param {number} id */
export const runHref = (repository, id) => `/runs?${new URLSearchParams({ repository, run: String(id) })}`;

/** @param {{id: number} | null} run @param {string} [repository] */
export function runLink(run, repository) {
  if (!run) return "—";
  if (!repository) return `#${run.id}`;
  const a = el("a", `#${run.id}`);
  a.href = runHref(repository, run.id);
  return a;
}

/** What a page kept from its last visit, so the next one paints at once. Null when there is none, or the browser keeps nothing. @param {string} key @returns {any} */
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

const shown = new WeakMap();
/**
 * Fill `node` from `data`, unless it already shows exactly that. A poll with nothing new then leaves focus,
 * hover, scroll and any open form alone.
 * @param {Element} node @param {unknown} data @param {() => (Node | string)[]} build
 */
export function show(node, data, build) {
  const signature = JSON.stringify(data);
  if (shown.get(node) === signature) return;
  shown.set(node, signature);
  node.replaceChildren(...build());
}

/** Change the page inside a view transition where the browser has them and motion is welcome. @param {() => void} update */
export function transition(update) {
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
  // A resize or a second transition aborts the animation, not the update; that is not an error.
  const { ready, finished } = document.startViewTransition(update);
  ready.catch(() => {});
  finished.catch(() => {});
}

/** A placeholder bar where text will be. @param {string} [size] w1 (short) to w3 (long) */
export const bone = (size = "w2") => Object.assign(el("span", undefined, `bone ${size}`), { ariaHidden: "true" });

/** Placeholder items for a `.pick-list` or `.rows` list still loading, shaped like the real ones. @param {number} n */
export function skeletonItems(n) {
  return Array.from({ length: n }, (_, i) => {
    const li = el("li", undefined, "skeleton");
    li.ariaHidden = "true";
    li.append(el("span", undefined, "dot bone"), bone(i % 2 ? "w2 name" : "w3 name"), bone("w1 sub"), bone("w1 next"));
    return li;
  });
}

const REPOSITORIES = "repositories";
/**
 * Fill a repository `select`, organizations as groups, and call `pick` with the one the URL's `?repository=` names,
 * else the one last chosen on this page, else the first. The list kept from the last visit is used at once, so
 * `pick` runs before this returns; the list is then read again, and `pick` runs again only if the choice changed.
 * @param {HTMLSelectElement} select @param {string} key where the page keeps its choice @param {(repository: string) => void} pick
 */
export async function loadRepositoryChoice(select, key, pick) {
  /** @type {string | null} */
  let picked = null;
  const fill = (/** @type {string[]} */ listed) => {
    if (!listed.length) select.replaceChildren(new Option("No repositories", ""));
    else {
      select.replaceChildren(
        ...groupRepositories(listed).map(({ owner, repositories }) => {
          const group = document.createElement("optgroup");
          group.label = owner;
          group.append(...repositories.map((r) => new Option(repositoryName(r), r)));
          return group;
        }),
      );
    }
    const wanted = [picked ?? "", new URLSearchParams(location.search).get("repository") ?? "", recall(key) ?? ""].find((w) => w && listed.some((r) => sameName(r, w)));
    const choice = listed.find((r) => sameName(r, wanted ?? "")) ?? listed[0] ?? "";
    select.value = choice;
    if (choice !== picked) pick((picked = choice));
  };
  const kept = recall(REPOSITORIES);
  if (Array.isArray(kept) && kept.length) fill(kept);
  const meta = await api("GET", "/api/meta");
  if (meta.repositoriesError) throw new Error(meta.repositoriesError);
  keep(REPOSITORIES, meta.repositories);
  fill(meta.repositories);
}

/** A dot in a badge's tone, with its label for screen readers. @param {{label: string, tone: string}} b */
export function toneDot(b) {
  const d = el("span", undefined, `dot tone-${b.tone}`);
  d.title = b.label;
  return [d, el("span", b.label, "sr-only")];
}

/** One run in a `.pick-list`, opening the run view: workflow, title and event, start time and branch or tag. @param {any} r @param {string} repository @param {boolean} [current] */
export function runItem(r, repository, current = false) {
  const a = el("a");
  a.href = runHref(repository, r.id);
  if (current) a.setAttribute("aria-current", "true");
  const next = el("span", undefined, "next");
  const at = el("strong");
  at.append(relativeEl(r.createdAt));
  next.append(at, r.branch ?? "");
  a.append(...toneDot(r.badge), el("span", r.workflow ?? `Run ${r.id}`, "name"), el("span", `${r.title ?? ""} · ${r.event}`, "sub"), next);
  a.title = r.badge.label;
  const li = el("li");
  li.append(a);
  return li;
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

/** A link styled as a button that leaves for GitHub. @param {string} href @param {string} label */
export function githubLink(href, label = "Open on GitHub") {
  const a = el("a", undefined, "button quiet");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.innerHTML = `<svg aria-hidden="true"><use href="/icons.svg#external-link"></use></svg>`;
  a.append(label);
  return a;
}

/** A text button with an icon. @param {string} label @param {string} icon @param {() => Promise<void>} action @param {string} [className] */
export function textButton(label, icon, action, className = "") {
  const b = button(label, icon, action, className);
  b.classList.remove("icon");
  b.append(label);
  return b;
}

/** A titled section of a detail pane, with an optional link or action beside the title, then its content. @param {string} title @param {HTMLElement} [aside] @param {...(Node | string)} content */
export function block(title, aside, ...content) {
  const wrap = el("section", undefined, "block");
  const head = el("div", undefined, "block-head");
  head.append(el("h3", title));
  if (aside) head.append(aside);
  wrap.append(head, ...content);
  return wrap;
}

/** A `dl.facts` and a function adding one term to it. */
export function factList() {
  const facts = el("dl", undefined, "facts");
  /** @param {string} term @param {(Node | string)[]} value @param {string} [className] */
  const fact = (term, value, className = "") => {
    const d = el("div", undefined, className);
    const dd = el("dd");
    dd.append(...value);
    d.append(el("dt", term), dd);
    facts.append(d);
  };
  return { facts, fact };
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

export function checkbox() {
  const box = el("input");
  box.type = "checkbox";
  box.setAttribute("data-1p-ignore", "");
  return box;
}

/** One organization: a checkbox and a count for all of it, then a checkbox per repository. @param {ReturnType<typeof groupRepositories>[number]} group @param {string[]} chosen @param {string[] | null} installed */
function repositoryGroup({ owner, repositories }, chosen, installed) {
  const boxes = repositories.map((r) => {
    const box = checkbox();
    box.name = "repositories";
    box.value = r;
    box.checked = chosen.some((c) => sameName(c, r));
    const label = el("label", undefined, "check");
    label.append(box, installed && !installed.some((i) => sameName(i, r)) ? `${repositoryName(r)} (not installed)` : repositoryName(r));
    return { box, label };
  });
  const all = checkbox();
  all.setAttribute("aria-label", `All repositories in ${owner}`);
  const tally = el("span", undefined, "tally");
  const sync = () => {
    const checked = boxes.filter(({ box }) => box.checked).length;
    all.checked = checked === boxes.length;
    all.indeterminate = checked > 0 && checked < boxes.length;
    tally.textContent = `${checked} of ${boxes.length}`;
  };
  sync();
  const summary = el("summary");
  summary.append(all, owner, tally);
  const details = el("details");
  details.append(summary, ...boxes.map(({ label }) => label));
  details.addEventListener("change", (e) => {
    if (e.target === all) for (const { box } of boxes) box.checked = all.checked;
    sync();
  });
  return details;
}

/** Show the repositories whose short name matches and open the groups holding one. An empty query shows them all, with only the groups holding a selection open. @param {HTMLElement} list @param {string} query */
function filterRepositories(list, query) {
  const q = query.trim().toLowerCase();
  let found = false;
  for (const group of list.querySelectorAll("details")) {
    const boxes = /** @type {HTMLInputElement[]} */ ([...group.querySelectorAll("input[name=repositories]")]);
    let matches = false;
    for (const box of boxes) {
      const match = repositoryName(box.value).toLowerCase().includes(q);
      /** @type {HTMLElement} */ (box.parentElement).hidden = !match;
      matches ||= match;
    }
    group.hidden = !matches;
    group.open = q ? matches : boxes.some((b) => b.checked) || list.querySelectorAll("details").length === 1;
    found ||= matches;
  }
  /** @type {HTMLElement} */ (list.querySelector(".none")).hidden = found;
}

/**
 * A `.repository-list`: a filter box, then `options` as `repositories` checkboxes under their organizations, `chosen` ones checked.
 * @param {HTMLElement} list @param {string[]} options @param {string[]} chosen @param {string[] | null} [installed] marks options outside it as not installed
 */
export function repositoryPicker(list, options, chosen, installed = null) {
  if (!options.length) return list.replaceChildren(el("p", "No repositories to choose from", "field-hint"));
  const filter = el("input");
  filter.type = "search";
  filter.placeholder = "Filter repositories";
  filter.autocomplete = "off";
  filter.setAttribute("aria-label", "Filter repositories");
  filter.setAttribute("data-1p-ignore", "");
  filter.addEventListener("input", () => filterRepositories(list, filter.value));
  filter.addEventListener("keydown", (e) => {
    // Enter would submit the form around it. Escape clears the filter without closing the dialog.
    if (e.key === "Enter") e.preventDefault();
    if (e.key === "Escape" && filter.value) {
      e.preventDefault();
      filter.value = "";
      filterRepositories(list, "");
    }
  });
  list.replaceChildren(filter, ...groupRepositories(options).map((g) => repositoryGroup(g, chosen, installed)), el("p", "No matches", "field-hint none"));
  filterRepositories(list, "");
}
