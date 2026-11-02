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
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    location.reload();
    throw new Error("Signed out");
  }
  const data = res.status === 204 ? {} : await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { data });
  return data;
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
        await load();
      }),
      button(s.enabled ? "Pause" : "Resume", async () => {
        await api("POST", `/api/schedules/${s.id}/${s.enabled ? "pause" : "resume"}`);
        await load();
      }),
      button("Edit", async () => openEditor(s)),
      button(
        "Delete",
        async () => {
          if (!confirm(`Delete “${s.name}” and its history?`)) return;
          await api("DELETE", `/api/schedules/${s.id}`);
          notify(`Deleted ${s.name}`);
          await load();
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
          await load();
        }),
      );
    }
    if (a?.needsReview) {
      actions.append(
        button("Link run…", async () => {
          const value = prompt("GitHub run ID created by this dispatch");
          if (!value) return;
          await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "dispatched", runId: Number(value) });
          await load();
        }),
        button("Mark not dispatched", async () => {
          if (!confirm("Confirm GitHub has no run for this dispatch. It will not be retried automatically.")) return;
          await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "not_dispatched" });
          await load();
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
  /** @type {HTMLDialogElement} */ ($("editor")).showModal();
}

async function save(/** @type {SubmitEvent} */ event) {
  event.preventDefault();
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
    await load();
  } catch (err) {
    const fields = /** @type {any} */ (err).data?.fields;
    if (fields) for (const [f, message] of Object.entries(fields)) $(`e-${f}`).textContent = String(message);
    else notify(/** @type {Error} */ (err).message, true);
  }
}

async function init() {
  const meta = await api("GET", "/api/meta");
  $("signed-in-as").textContent = meta.session.label;
  if (meta.repositoriesError) notify(meta.repositoriesError, true);
  /** @type {HTMLSelectElement} */ ($("f-repository")).replaceChildren(...meta.repositories.map((/** @type {string} */ r) => new Option(r, r)));
  $("timezones").replaceChildren(...meta.timeZones.map((/** @type {string} */ z) => new Option(z)));
  $("new-schedule").addEventListener("click", () => openEditor());
  $("cancel-edit").addEventListener("click", () => /** @type {HTMLDialogElement} */ ($("editor")).close());
  $("schedule-form").addEventListener("submit", (e) => void save(/** @type {SubmitEvent} */ (e)));
  $("history-filter").addEventListener("change", () => void load().catch((err) => notify(err.message, true)));
  await load();
  setInterval(() => void load().catch((err) => notify(err.message, true)), 10_000);
}

init().catch((err) => notify(err.message, true));
