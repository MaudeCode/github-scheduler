// @ts-check
// Renders server projections from /api. Validation, timing and status decisions live on the server.

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const FIELDS = ["name", "repository", "workflow", "ref", "cron", "timezone", "inputs"];

/** @type {any[]} */
let schedules = [];
/** @type {number | null} */
let editingId = null;

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
async function api(method, path, body) {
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
function notify(message, error = false) {
  const el = $("status");
  el.textContent = message;
  el.className = error ? "error" : "";
}

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {string} [text] @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** @typedef {{ value: string, label: string, detail?: string }} ComboOption */

/**
 * Searchable dropdown following the WAI-ARIA 1.2 combobox pattern. The visible input `f-<field>`
 * filters the listbox `l-<field>`; the hidden input `v-<field>` holds the submitted value.
 * Strict mode accepts only listed values; otherwise typed text is the value.
 */
class Combobox {
  /** @param {string} field @param {(value: string) => void} [onChange] */
  constructor(field, onChange) {
    this.field = field;
    this.input = /** @type {HTMLInputElement} */ ($(`f-${field}`));
    this.hidden = /** @type {HTMLInputElement} */ ($(`v-${field}`));
    this.list = $(`l-${field}`);
    this.onChange = onChange;
    /** @type {ComboOption[]} */
    this.options = [];
    /** @type {ComboOption[]} */
    this.shown = [];
    this.strict = true;
    this.active = -1;
    this.input.addEventListener("focus", () => this.open(""));
    this.input.addEventListener("click", () => this.open(""));
    this.input.addEventListener("input", () => {
      if (!this.strict) this.hidden.value = this.input.value;
      this.open(this.input.value);
    });
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.input.addEventListener("blur", () => this.commit());
    // mousedown keeps focus in the input, so blur does not commit before the click selects.
    this.list.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const li = /** @type {HTMLElement} */ (e.target).closest("li[data-index]");
      if (li) this.choose(this.shown[Number(/** @type {HTMLElement} */ (li).dataset.index)]);
    });
  }

  get value() {
    return this.hidden.value;
  }

  set value(value) {
    this.hidden.value = value;
    this.input.value = this.options.find((o) => o.value === value)?.label ?? value;
  }

  /** @param {ComboOption[]} options @param {boolean} strict */
  setOptions(options, strict) {
    this.options = options;
    this.strict = strict;
    this.input.disabled = false;
    this.input.placeholder = strict ? "Search" : "";
  }

  /** Empty and disabled, with `text` as the placeholder. @param {string} text */
  disable(text) {
    this.close();
    this.options = [];
    this.hidden.value = "";
    this.input.value = "";
    this.input.placeholder = text;
    this.input.disabled = true;
  }

  /** @param {string} query */
  open(query) {
    const q = query.trim().toLowerCase();
    // A query equal to the current label shows everything, so reopening is not pre-filtered.
    const current = this.options.find((o) => o.value === this.hidden.value)?.label.toLowerCase();
    this.shown = !q || q === current ? this.options : this.options.filter((o) => `${o.label} ${o.value}`.toLowerCase().includes(q));
    if (!this.options.length) return this.close();
    this.active = Math.max(0, this.shown.findIndex((o) => o.value === this.hidden.value));
    this.render();
    this.list.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
  }

  close() {
    this.list.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  render() {
    if (!this.shown.length) {
      this.list.replaceChildren(el("li", "No matches", "none"));
      this.input.removeAttribute("aria-activedescendant");
      return;
    }
    this.list.replaceChildren(
      ...this.shown.map((o, i) => {
        const li = el("li");
        li.id = `l-${this.field}-${i}`;
        li.setAttribute("role", "option");
        li.dataset.index = String(i);
        li.setAttribute("aria-selected", String(i === this.active));
        li.append(el("span", o.label));
        if (o.detail) li.append(el("span", o.detail, "detail"));
        return li;
      }),
    );
    const active = this.list.children[this.active];
    if (active) {
      this.input.setAttribute("aria-activedescendant", active.id);
      active.scrollIntoView({ block: "nearest" });
    }
  }

  /** @param {KeyboardEvent} e */
  key(e) {
    const isOpen = !this.list.hidden;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen) return this.open("");
      const step = e.key === "ArrowDown" ? 1 : -1;
      this.active = Math.min(Math.max(this.active + step, 0), this.shown.length - 1);
      this.render();
    } else if (e.key === "Enter" && isOpen) {
      e.preventDefault();
      if (this.shown[this.active]) this.choose(this.shown[this.active]);
    } else if (e.key === "Escape" && isOpen) {
      // Close the list without closing the dialog around it.
      e.preventDefault();
      e.stopPropagation();
      this.commit();
    }
  }

  /** @param {ComboOption | undefined} option */
  choose(option) {
    if (!option) return;
    const changed = option.value !== this.hidden.value;
    this.value = option.value;
    this.close();
    if (changed) this.onChange?.(option.value);
  }

  /** Leave the field showing a valid choice: an exact typed match is taken, anything else reverts. */
  commit() {
    this.close();
    if (!this.strict) return;
    const typed = this.input.value.trim().toLowerCase();
    const exact = this.options.find((o) => o.label.toLowerCase() === typed || o.value.toLowerCase() === typed);
    if (exact && exact.value !== this.hidden.value) this.choose(exact);
    else this.value = this.hidden.value;
  }
}

/** Options with `current` kept selectable, marked as no longer listed. @param {ComboOption[]} options @param {string} current */
function keepCurrent(options, current) {
  return current && !options.some((o) => o.value === current) ? [{ value: current, label: current, detail: "not found" }, ...options] : options;
}

const workflowPicker = new Combobox("workflow");
const refPicker = new Combobox("ref");
let repositoryLoad = 0;

/** Fill the workflow and ref pickers for the selected repository, keeping the given values. @param {string} workflow @param {string} ref */
async function loadRepositoryOptions(workflow, ref) {
  const load = ++repositoryLoad;
  const repository = /** @type {HTMLSelectElement} */ ($("f-repository")).value;
  for (const f of ["workflow", "ref"]) $(`e-${f}`).textContent = $(`h-${f}`).textContent = "";
  if (!repository) {
    workflowPicker.disable("Choose a repository first");
    refPicker.disable("Choose a repository first");
    return;
  }
  const query = `?repository=${encodeURIComponent(repository)}`;
  workflowPicker.disable("Loading workflows…");
  refPicker.disable("Loading branches and tags…");
  const [workflows, refs] = await Promise.allSettled([api("GET", `/api/workflows${query}`), api("GET", `/api/refs${query}`)]);
  if (load !== repositoryLoad) return; // The repository changed while loading.

  if (workflows.status === "fulfilled") {
    const { workflows: list, filtered } = workflows.value;
    // A stored schedule may name its workflow by file or by ID; keep whichever it uses.
    const stored = list.find((/** @type {any} */ w) => w.file === workflow || String(w.id) === workflow);
    const options = list.map((/** @type {any} */ w) => ({ value: w === stored ? workflow : w.value, label: `${w.name} (${w.file})` }));
    workflowPicker.setOptions(keepCurrent(options, workflow), true);
    workflowPicker.value = workflow;
    if (!filtered) $("h-workflow").textContent = "Includes workflows without a workflow_dispatch trigger. Grant the GitHub App Contents: read to list only those it can run.";
    if (!list.length) $("e-workflow").textContent = filtered ? "No workflows with a workflow_dispatch trigger" : "No active workflows";
  } else {
    workflowPicker.setOptions(keepCurrent([], workflow), false);
    workflowPicker.value = workflow;
    $("e-workflow").textContent = workflows.reason.message;
  }

  if (refs.status === "fulfilled") {
    const { defaultBranch, branches, tags, available, truncated } = refs.value;
    const options = [
      ...branches.map((/** @type {string} */ b) => ({ value: b, label: b, detail: b === defaultBranch ? "default branch" : "" })),
      ...tags.map((/** @type {string} */ t) => ({ value: t, label: t, detail: "tag" })),
    ];
    const selected = ref || defaultBranch;
    // A truncated or unavailable list cannot be the whole truth, so typed refs stay allowed.
    refPicker.setOptions(available && !truncated ? keepCurrent(options, selected) : options, available && !truncated);
    refPicker.value = selected;
    if (!available) $("h-ref").textContent = "Grant the GitHub App Contents: read to choose from branches and tags.";
    else if (truncated) $("h-ref").textContent = "Showing the first 1,000 branches and tags; others can be typed.";
  } else {
    refPicker.setOptions([], false);
    refPicker.value = ref;
    $("e-ref").textContent = refs.reason.message;
  }
}

const timezonePicker = new Combobox("timezone", () => previewCron());
const BROWSER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
let defaultZone = "UTC";

/** @param {string[]} zones */
function setTimeZones(zones) {
  const browser = zones.includes(BROWSER_ZONE) ? BROWSER_ZONE : null;
  defaultZone = browser ?? "UTC";
  const first = browser ? [{ value: browser, label: browser, detail: "this browser" }] : [];
  if (browser !== "UTC") first.push({ value: "UTC", label: "UTC", detail: "" });
  const rest = zones.filter((z) => z !== browser && z !== "UTC").map((z) => ({ value: z, label: z, detail: "" }));
  timezonePicker.setOptions([...first, ...rest], true);
}

// The Repeat builder writes one of these cron shapes; anything else is a custom expression.
const CRON_SHAPES = /** @type {const} */ ({
  hourly: /^(\d{1,2}) \* \* \* \*$/,
  daily: /^(\d{1,2}) (\d{1,2}) \* \* \*$/,
  weekly: /^(\d{1,2}) (\d{1,2}) \* \* ([0-6])$/,
  monthly: /^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/,
});
const field = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ ($(id));

/** Write the builder's expression into the cron field, and show only the controls the mode uses. */
function syncCron() {
  const mode = field("f-repeat").value;
  for (const part of document.querySelectorAll(".cron-parts [data-modes]")) {
    /** @type {HTMLElement} */ (part).hidden = !(/** @type {HTMLElement} */ (part).dataset.modes ?? "").split(" ").includes(mode);
  }
  const cron = field("f-cron");
  cron.readOnly = mode !== "custom";
  if (mode !== "custom") {
    const [hour, minute] = (field("f-time").value || "03:00").split(":").map(Number);
    const m = mode === "hourly" ? Math.min(Math.max(Number(field("f-minute").value) || 0, 0), 59) : minute;
    cron.value = {
      hourly: `${m} * * * *`,
      daily: `${m} ${hour} * * *`,
      weekly: `${m} ${hour} * * ${field("f-weekday").value}`,
      monthly: `${m} ${hour} ${field("f-monthday").value} * *`,
    }[/** @type {"hourly" | "daily" | "weekly" | "monthly"} */ (mode)];
  }
  previewCron();
}

/** Put an expression into the builder: its matching Repeat mode, or Custom. @param {string} expression */
function showCron(expression) {
  const pad = (/** @type {string} */ n) => n.padStart(2, "0");
  let mode = "custom";
  for (const [name, shape] of Object.entries(CRON_SHAPES)) {
    const m = expression.trim().match(shape);
    if (!m) continue;
    const [minute = 0, hour = 0, day = 0] = m.slice(1).map(Number);
    if (minute > 59 || (name !== "hourly" && hour > 23) || (name === "monthly" && (day < 1 || day > 28))) continue;
    mode = name;
    if (name === "hourly") field("f-minute").value = String(minute);
    else field("f-time").value = `${pad(String(hour))}:${pad(String(minute))}`;
    if (name === "weekly") field("f-weekday").value = String(day);
    if (name === "monthly") field("f-monthday").value = String(day);
    break;
  }
  field("f-repeat").value = mode;
  field("f-cron").value = expression;
  syncCron();
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let previewTimer;
let previewSeq = 0;
/** Show the next runs for the current cron and time zone, after typing settles. */
function previewCron() {
  clearTimeout(previewTimer);
  // Never show runs for an expression or zone that has since changed.
  const seq = ++previewSeq;
  $("cron-next").textContent = "";
  previewTimer = setTimeout(async () => {
    const cron = field("f-cron").value;
    const timeZone = timezonePicker.value;
    $("e-cron").textContent = $("e-timezone").textContent = "";
    if (!cron.trim() || !timeZone) return ($("cron-next").textContent = "");
    try {
      const { next } = await api("GET", `/api/cron-preview?${new URLSearchParams({ cron, timezone: timeZone })}`);
      if (seq !== previewSeq) return;
      const format = new Intl.DateTimeFormat(undefined, { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      $("cron-next").textContent = `Next: ${next.map((/** @type {string} */ t) => format.format(new Date(t))).join(" · ")}`;
    } catch (err) {
      if (seq !== previewSeq) return;
      $("cron-next").textContent = "";
      const fields = /** @type {any} */ (err).data?.fields ?? {};
      $("e-cron").textContent = fields.cron ?? (fields.timezone ? "" : /** @type {Error} */ (err).message);
      $("e-timezone").textContent = fields.timezone ?? "";
    }
  }, 250);
}

/** @param {{label: string, tone: string}} badge */
const badge = (badge) => el("span", badge.label, `badge tone-${badge.tone}`);

/** @param {string | null} iso */
const when = (iso) => (iso ? new Date(iso).toLocaleString() : "—");

/** @param {string} label @param {() => Promise<void>} action @param {string} [className] */
function button(label, action, className) {
  const b = el("button", label, className);
  b.type = "button";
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

/** @param {HTMLTableRowElement} row @param {...(Node | string)} content */
function cell(row, ...content) {
  const td = row.insertCell();
  td.append(...content);
  return td;
}

/** @param {{id: number, url: string | null} | null} run */
function runLink(run) {
  if (!run) return "—";
  if (!run.url || !/^https?:\/\//.test(run.url)) return `#${run.id}`;
  const a = el("a", `#${run.id}`);
  a.href = run.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function renderSchedules() {
  const body = /** @type {HTMLTableSectionElement} */ ($("schedules").querySelector("tbody"));
  body.replaceChildren();
  $("schedules-empty").hidden = schedules.length > 0;
  for (const s of schedules) {
    const row = body.insertRow();
    cell(row, s.name);
    cell(row, s.repository);
    cell(row, `${s.workflow} @ ${s.ref}`);
    cell(row, el("code", s.cron), el("div", s.timezone, "sub keep"));
    cell(row, s.nextRunLocal ?? "—");
    cell(row, badge(s.state));
    const last = s.lastOccurrence;
    cell(row, ...(last ? [badge(last.summary), el("div", when(last.scheduledAt), "sub")] : ["—"]));
    const actions = cell(row);
    actions.className = "row-actions";
    actions.append(
      button("Run now", async () => {
        const { occurrence } = await api("POST", `/api/schedules/${s.id}/trigger`);
        notify(`${s.name}: ${occurrence.summary.label}`, occurrence.summary.tone === "error");
        await refresh();
      }),
      button(s.enabled ? "Pause" : "Resume", async () => {
        await api("POST", `/api/schedules/${s.id}/${s.enabled ? "pause" : "resume"}`);
        await refresh();
      }),
      button("Edit", async () => openEditor(s)),
      button(
        "Delete",
        async () => {
          if (!confirm(`Delete “${s.name}” and its history?`)) return;
          await api("DELETE", `/api/schedules/${s.id}`);
          notify(`Deleted ${s.name}`);
          await refresh();
        },
        "danger",
      ),
    );
  }
  const filter = /** @type {HTMLSelectElement} */ ($("history-filter"));
  const selected = filter.value;
  filter.replaceChildren(new Option("All", ""), ...schedules.map((s) => new Option(s.name, String(s.id))));
  filter.value = schedules.some((s) => String(s.id) === selected) ? selected : "";
}

/** @param {any[]} occurrences */
function renderHistory(occurrences) {
  const body = /** @type {HTMLTableSectionElement} */ ($("history").querySelector("tbody"));
  body.replaceChildren();
  $("history-empty").hidden = occurrences.length > 0;
  for (const o of occurrences) {
    const a = o.latestAttempt;
    const row = body.insertRow();
    cell(row, when(o.scheduledAt));
    cell(row, o.scheduleName);
    cell(row, o.trigger === "manual" ? "Manual" : "Scheduled");
    const dispatch = cell(row, badge(o.summary));
    if (a?.dispatch.error) dispatch.append(el("div", a.dispatch.error, "sub"));
    if (o.retryAt) dispatch.append(el("div", `Retry after ${when(o.retryAt)}`, "sub"));
    if (o.attempts.length > 1) dispatch.append(el("div", `${o.attempts.length} attempts`, "sub"));
    cell(row, runLink(a?.run ?? null));
    cell(row, a?.workflow ? badge(a.workflow) : "—");
    const actions = cell(row);
    actions.className = "row-actions";
    if (a && (a.needsReview || (a.dispatch.state === "accepted" && !a.run))) {
      actions.append(
        button("Check GitHub", async () => {
          const { occurrence } = await api("POST", `/api/attempts/${a.id}/reconcile`);
          notify(occurrence.latestAttempt.run ? `Linked run #${occurrence.latestAttempt.run.id}` : "No unique matching run found", !occurrence.latestAttempt.run);
          await refresh();
        }),
      );
    }
    if (a?.needsReview) {
      actions.append(
        button("Link run…", async () => {
          const value = prompt("GitHub run ID created by this dispatch");
          if (!value) return;
          await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "dispatched", runId: Number(value) });
          await refresh();
        }),
        button("Mark not dispatched", async () => {
          if (!confirm("Confirm GitHub has no run for this dispatch. It will not be retried automatically.")) return;
          await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "not_dispatched" });
          await refresh();
        }),
      );
    }
  }
}

async function load() {
  const filter = /** @type {HTMLSelectElement} */ ($("history-filter")).value;
  const [list, history] = await Promise.all([
    api("GET", "/api/schedules"),
    api("GET", `/api/occurrences?limit=100${filter ? `&scheduleId=${filter}` : ""}`),
  ]);
  schedules = list.schedules;
  renderSchedules();
  renderHistory(history.occurrences);
}

/** @param {any} [s] */
function openEditor(s) {
  editingId = s?.id ?? null;
  $("editor-heading").textContent = s ? `Edit ${s.name}` : "New schedule";
  const form = /** @type {HTMLFormElement} */ ($("schedule-form"));
  form.reset();
  for (const f of FIELDS) $(`e-${f}`).textContent = "";
  if (s) {
    for (const f of FIELDS) {
      const input = /** @type {HTMLInputElement} */ (form.elements.namedItem(f));
      input.value = f === "inputs" ? JSON.stringify(s.inputs, null, 2) : s[f];
    }
  }
  timezonePicker.value = s?.timezone ?? defaultZone;
  showCron(s?.cron ?? "0 3 * * *");
  /** @type {HTMLDialogElement} */ ($("editor")).showModal();
  void loadRepositoryOptions(s?.workflow ?? "", s?.ref ?? "");
}

async function save(/** @type {SubmitEvent} */ event) {
  event.preventDefault();
  workflowPicker.commit();
  refPicker.commit();
  timezonePicker.commit();
  const form = /** @type {HTMLFormElement} */ (event.target);
  const data = Object.fromEntries(new FormData(form));
  for (const f of FIELDS) $(`e-${f}`).textContent = "";
  let inputs;
  try {
    inputs = JSON.parse(String(data.inputs || "{}"));
  } catch {
    $("e-inputs").textContent = "Inputs must be valid JSON";
    return;
  }
  try {
    const body = { ...data, inputs };
    const { schedule } = editingId === null ? await api("POST", "/api/schedules", body) : await api("PUT", `/api/schedules/${editingId}`, body);
    /** @type {HTMLDialogElement} */ ($("editor")).close();
    notify(`Saved ${schedule.name}`);
    await refresh();
  } catch (err) {
    const fields = /** @type {any} */ (err).data?.fields;
    if (fields) for (const [f, message] of Object.entries(fields)) $(`e-${f}`).textContent = String(message);
    else notify(/** @type {Error} */ (err).message, true);
  }
}

/** The page arrives with its data embedded, so the first paint already shows schedules and history. */
function init() {
  const first = JSON.parse(/** @type {HTMLElement} */ ($("first-view")).textContent ?? "{}");
  $("signed-in-as").textContent = first.session.label;
  // Release builds link to their release notes; a dev build has none.
  const release = /^\d+\.\d+\.\d+$/.test(first.version) ? `https://github.com/MaudeCode/github-scheduler/releases/tag/v${first.version}` : null;
  $("version").replaceChildren(release ? Object.assign(document.createElement("a"), { href: release, textContent: `v${first.version}` }) : `v${first.version}`);
  schedules = first.schedules;
  renderSchedules();
  renderHistory(first.occurrences);
  for (const id of ["f-repeat", "f-weekday", "f-monthday", "f-time", "f-minute"]) $(id).addEventListener("input", syncCron);
  $("f-cron").addEventListener("input", previewCron);
  $("f-repository").addEventListener("change", () => void loadRepositoryOptions("", ""));
  $("new-schedule").addEventListener("click", () => openEditor());
  $("cancel-edit").addEventListener("click", () => /** @type {HTMLDialogElement} */ ($("editor")).close());
  $("schedule-form").addEventListener("submit", (e) => void save(/** @type {SubmitEvent} */ (e)));
  $("history-filter").addEventListener("change", () => void refresh());
  listen();
  void loadEditorOptions().catch((err) => notify(err.message, true));
}

/** Repositories and time zones for the editor; the repository list comes from GitHub, so it loads after the first paint. */
async function loadEditorOptions() {
  const meta = await api("GET", "/api/meta");
  if (meta.repositoriesError) notify(meta.repositoriesError, true);
  // After the "Choose a repository" placeholder: nothing is preselected, so GitHub is asked for nothing until one is chosen.
  $("f-repository").append(...meta.repositories.map((/** @type {string} */ r) => new Option(r, r)));
  setTimeZones(meta.timeZones);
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

let refreshing = /** @type {Promise<void> | null} */ (null);
let refreshAgain = false;
let refreshError = "";
/** Reload the lists; calls during a reload run once after it. An error stays shown until a later reload succeeds. */
async function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = load().then(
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

init();
