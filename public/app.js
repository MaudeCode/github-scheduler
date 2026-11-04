// @ts-check
import { $, api, badge, button, cell, el, formDialog, groupRepositories, notify, refresh, repositoryName, repositoryOwner, sameName, start, when } from "./common.js";

const FIELDS = ["name", "repository", "workflow", "ref", "cron", "timezone", "inputs"];

/** @type {any[]} */
let schedules = [];
/** @type {number | null} */
let editingId = null;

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

/** Options with `current` kept selectable, marked as no longer listed. @param {ComboOption[]} options @param {string} current @param {string} [label] */
function keepCurrent(options, current, label = current) {
  return current && !options.some((o) => o.value === current) ? [{ value: current, label, detail: "not found" }, ...options] : options;
}

const orgSelect = /** @type {HTMLSelectElement} */ ($("f-org"));
const repositorySelect = /** @type {HTMLSelectElement} */ ($("f-repository"));
/** Repositories by organization; null until GitHub has answered. @type {ReturnType<typeof groupRepositories> | null} */
let repositoryGroups = null;
/** The repository the open editor started on. It stays choosable under its organization when GitHub no longer lists it. */
let storedRepository = "";

/** `name` as GitHub currently spells it, if listed. @param {string} name @param {string[]} listed */
const listedAs = (name, listed) => listed.find((l) => sameName(l, name)) ?? name;

/** @param {HTMLSelectElement} select @param {string} placeholder @param {ComboOption[]} options @param {string} value */
function fillSelect(select, placeholder, options, value) {
  const first = new Option(placeholder, "", true, true);
  first.disabled = true;
  // Without an answer from GitHub, nothing is known to be missing.
  select.replaceChildren(first, ...options.map((o) => new Option(o.detail && repositoryGroups ? `${o.label} (${o.detail})` : o.label, o.value)));
  select.value = value;
}

/** List the organization's repositories by short name, with `repository` selected. @param {string} owner @param {string} repository */
function showRepositories(owner, repository) {
  const listed = repositoryGroups?.find((g) => g.owner === owner)?.repositories ?? [];
  const options = listed.map((r) => ({ value: r, label: repositoryName(r) }));
  const stored = storedRepository && sameName(repositoryOwner(storedRepository), owner) ? listedAs(storedRepository, listed) : "";
  fillSelect(repositorySelect, owner ? "Choose a repository" : "Choose an organization first", keepCurrent(options, stored, repositoryName(stored)), repository && listedAs(repository, listed));
  repositorySelect.disabled = !owner;
}

/** Put both pickers on the stored repository. A new schedule has none, so a lone organization is preselected; no repository is, so GitHub is asked for nothing. */
function showStoredRepository() {
  const owners = (repositoryGroups ?? []).map((g) => g.owner);
  const stored = storedRepository && listedAs(repositoryOwner(storedRepository), owners);
  const owner = stored || (owners.length === 1 ? String(owners[0]) : "");
  fillSelect(orgSelect, "Choose an organization", keepCurrent(owners.map((o) => ({ value: o, label: o })), stored), owner);
  showRepositories(owner, storedRepository);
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

function renderSchedules() {
  const body = /** @type {HTMLTableSectionElement} */ ($("schedules").querySelector("tbody"));
  body.replaceChildren();
  $("schedules-empty").hidden = schedules.length > 0;
  for (const s of schedules) {
    const row = body.insertRow();
    const name = cell(row, s.name);
    if (s.createdByToken) name.append(el("div", `${s.createdByToken.name}${s.createdByToken.revoked ? " (revoked)" : ""}`, "sub"));
    cell(row, s.repository);
    cell(row, `${s.workflow} @ ${s.ref}`);
    cell(row, el("code", s.cron), el("div", s.timezone, "sub keep"));
    cell(row, s.nextRunLocal ?? "—");
    cell(row, badge(s.state));
    const last = s.lastOccurrence;
    if (last) {
      const link = el("a");
      link.href = `/history?schedule=${s.id}`;
      link.append(badge(last.summary), el("div", when(last.scheduledAt), "sub"));
      cell(row, link);
    } else cell(row, "—");
    const actions = cell(row);
    actions.className = "row-actions";
    actions.append(
      button("Run now", "zap", async () => {
        const { occurrence } = await api("POST", `/api/schedules/${s.id}/trigger`);
        notify(`${s.name}: ${occurrence.summary.label}`, occurrence.summary.tone === "error");
        await refresh();
      }),
      button(s.enabled ? "Pause" : "Resume", s.enabled ? "pause" : "play", async () => {
        await api("POST", `/api/schedules/${s.id}/${s.enabled ? "pause" : "resume"}`);
        await refresh();
      }),
      button("Edit", "pencil", async () => openEditor(s)),
      button(
        "Delete",
        "trash-2",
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
}

async function load() {
  ({ schedules } = await api("GET", "/api/schedules"));
  renderSchedules();
}

/** @param {any} [s] */
function openEditor(s) {
  editingId = s?.id ?? null;
  storedRepository = s?.repository ?? "";
  $("editor-heading").textContent = s ? `Edit ${s.name}` : "New schedule";
  editor.open((form) => {
    if (s) {
      for (const f of FIELDS) {
        if (f === "repository") continue;
        const input = /** @type {HTMLInputElement} */ (form.elements.namedItem(f));
        input.value = f === "inputs" ? JSON.stringify(s.inputs, null, 2) : s[f];
      }
    }
    showStoredRepository();
    timezonePicker.value = s?.timezone ?? defaultZone;
    showCron(s?.cron ?? "0 3 * * *");
  });
  void loadRepositoryOptions(s?.workflow ?? "", s?.ref ?? "");
}

const editor = formDialog("editor", FIELDS, async (form) => {
  workflowPicker.commit();
  refPicker.commit();
  timezonePicker.commit();
  const data = Object.fromEntries(new FormData(form));
  let inputs;
  try {
    inputs = JSON.parse(String(data.inputs || "{}"));
  } catch {
    throw Object.assign(new Error("Invalid inputs"), { data: { fields: { inputs: "Inputs must be valid JSON" } } });
  }
  const body = { ...data, inputs };
  const { schedule } = editingId === null ? await api("POST", "/api/schedules", body) : await api("PUT", `/api/schedules/${editingId}`, body);
  editor.close();
  notify(`Saved ${schedule.name}`);
  await refresh();
});

function init() {
  schedules = start(load).schedules;
  renderSchedules();
  for (const id of ["f-repeat", "f-weekday", "f-monthday", "f-time", "f-minute"]) $(id).addEventListener("input", syncCron);
  $("f-cron").addEventListener("input", previewCron);
  repositorySelect.addEventListener("change", () => void loadRepositoryOptions("", ""));
  orgSelect.addEventListener("change", () => {
    showRepositories(orgSelect.value, "");
    void loadRepositoryOptions("", "");
  });
  $("new-schedule").addEventListener("click", () => openEditor());
  void loadEditorOptions().catch((err) => notify(err.message, true));
}

/** Repositories and time zones for the editor; the repository list comes from GitHub, so it loads after the first paint. */
async function loadEditorOptions() {
  const meta = await api("GET", "/api/meta");
  if (meta.repositoriesError) notify(meta.repositoriesError, true);
  else {
    repositoryGroups = groupRepositories(meta.repositories);
    showStoredRepository();
  }
  setTimeZones(meta.timeZones);
}

init();
