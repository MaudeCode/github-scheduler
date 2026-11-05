// @ts-check
import { $, api, badge, button, CRON_SHAPES, describeCron, dispatchItem, el, formDialog, groupRepositories, notify, refresh, relativeEl, repositoryName, repositoryOwner, sameName, showCount, start, when } from "./common.js";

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
    this.input.placeholder = strict ? `Search ${this.list.getAttribute("aria-label")?.toLowerCase()}` : "";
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
    // Text matching the current choice keeps it, so another option with the same label (two workflows
    // both named "Deploy") cannot take its place on blur or save.
    const current = this.options.find((o) => o.value === this.hidden.value);
    if (current && current.label.toLowerCase() === typed) return (this.value = this.hidden.value), undefined;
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

const workflowPicker = new Combobox("workflow", () => {
  // A blank name takes the workflow's, so most schedules need no typing here.
  const name = field("f-name");
  if (!name.value.trim()) name.value = workflowPicker.input.value;
});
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
    const options = list.map((/** @type {any} */ w) => ({ value: w === stored ? workflow : w.value, label: w.name, detail: w.file }));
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

const field = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ ($(id));

/** Write the builder's expression into the cron field, and show only the controls the mode uses. */
function syncCron() {
  const mode = field("f-repeat").value;
  for (const part of document.querySelectorAll(".cron-parts [data-modes]")) {
    /** @type {HTMLElement} */ (part).hidden = !(/** @type {HTMLElement} */ (part).dataset.modes ?? "").split(" ").includes(mode);
  }
  const cron = field("f-cron");
  cron.readOnly = mode !== "custom";
  $("h-cron").hidden = mode !== "custom";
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
      const list = el("ol");
      list.append(...next.map((/** @type {string} */ t) => el("li", format.format(new Date(t)))));
      $("cron-next").replaceChildren(`Next runs in ${timeZone}`, list);
    } catch (err) {
      if (seq !== previewSeq) return;
      $("cron-next").textContent = "";
      const fields = /** @type {any} */ (err).data?.fields ?? {};
      $("e-cron").textContent = fields.cron ?? (fields.timezone ? "" : /** @type {Error} */ (err).message);
      $("e-timezone").textContent = fields.timezone ?? "";
    }
  }, 250);
}

/** The schedule shown in the detail pane. The URL's `?schedule=` keeps it across reloads and shared links. @type {number | null} */
let selectedId = null;
let detailLoad = 0;

/** @param {number | null} id @param {boolean} [push] add a history entry, so Back returns to the list on a phone */
function select(id, push = false) {
  selectedId = id;
  const url = new URL(location.href);
  if (id === null) url.searchParams.delete("schedule");
  else url.searchParams.set("schedule", String(id));
  if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
  renderList();
  void renderDetail();
}

/** A text button with an icon. @param {string} label @param {string} icon @param {() => Promise<void>} action @param {string} [className] */
function textButton(label, icon, action, className = "") {
  const b = button(label, icon, action, className);
  b.classList.remove("icon");
  b.append(label);
  return b;
}

/** @param {any} s */
function scheduleActions(s) {
  return [
    textButton("Run now", "zap", async () => {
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
        select(null);
        await refresh();
      },
      "danger",
    ),
  ];
}

/** Schedules by next run, soonest first; paused ones last. */
const byNextRun = (/** @type {any} */ a, /** @type {any} */ b) => Number(!a.nextRunAt) - Number(!b.nextRunAt) || (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? "") || a.name.localeCompare(b.name);
const sorted = () => [...schedules].sort(byNextRun);

/** The schedules whose name, repository or workflow contains the filter text. */
function filtered() {
  const q = /** @type {HTMLInputElement} */ ($("schedule-filter")).value.trim().toLowerCase();
  return sorted().filter((s) => !q || `${s.name} ${s.repository} ${s.workflow}`.toLowerCase().includes(q));
}

function renderList() {
  const list = $("schedule-list");
  list.replaceChildren();
  $("schedules-empty").hidden = schedules.length > 0;
  showCount("schedules-count", schedules.length);
  $("split").classList.toggle("has-selection", selectedId !== null);
  const shown = filtered();
  $("schedule-none").hidden = !schedules.length || shown.length > 0;
  for (const s of shown) {
    const a = el("a");
    a.href = `/?schedule=${s.id}`;
    if (s.id === selectedId) a.setAttribute("aria-current", "true");
    const last = s.lastOccurrence;
    a.append(
      el("span", undefined, `dot tone-${last ? last.summary.tone : s.enabled ? "ok" : "neutral"}`),
      el("span", s.name, "name"),
      el("span", `${s.repository} · ${describeCron(s.cron) ?? s.cron}`, "sub"),
    );
    const next = el("span", undefined, `next${s.enabled ? "" : " off"}`);
    const strong = el("strong");
    strong.append(s.enabled && s.nextRunAt ? relativeEl(s.nextRunAt) : "Paused");
    next.append(strong, s.enabled && s.nextRunLocal ? s.nextRunLocal.slice(0, 16) : "");
    if (last) a.title = `Last dispatch: ${last.summary.label}`;
    a.append(next);
    a.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      select(s.id, true);
    });
    const li = el("li");
    li.append(a);
    list.append(li);
  }
}

/** @param {string} title @param {HTMLElement} [aside] */
function block(title, aside) {
  const wrap = el("section", undefined, "block");
  const head = el("div", undefined, "block-head");
  head.append(el("h3", title));
  if (aside) head.append(aside);
  wrap.append(head);
  return wrap;
}

async function renderDetail() {
  const pane = $("detail");
  const s = schedules.find((x) => x.id === selectedId);
  const load = ++detailLoad;
  if (!s) {
    document.title = "GitHub Scheduler";
    pane.className = "detail-pane idle";
    pane.replaceChildren(el("p", schedules.length ? "Choose a schedule" : ""));
    return;
  }
  pane.className = "detail-pane";
  document.title = `${s.name} · GitHub Scheduler`;
  const back = button("Back to schedules", "arrow-left", async () => select(null), "quiet back");
  const head = el("div", undefined, "detail-head");
  const title = el("div");
  title.append(el("h2", s.name), el("span", `${s.repository} · ${s.workflow} @ ${s.ref}`, "sub"));
  const toolbar = el("div", undefined, "toolbar");
  toolbar.append(...scheduleActions(s));
  head.append(title, toolbar);

  const hero = el("div", undefined, "hero");
  hero.append(el("h3", "Next run"));
  if (s.enabled && s.nextRunAt) {
    hero.append(relativeEl(s.nextRunAt, "big"), el("span", `${s.nextRunLocal} · ${when(s.nextRunAt)} local`, "sub"));
  } else {
    hero.append(el("div", "Paused", "big off"), el("span", "Resume to schedule the next run.", "sub"));
  }

  const facts = el("dl", undefined, "facts");
  const fact = (/** @type {string} */ term, /** @type {(Node | string)[]} */ value, /** @type {string} */ className = "") => {
    const d = el("div", undefined, className);
    const dd = el("dd");
    dd.append(...value);
    d.append(el("dt", term), dd);
    facts.append(d);
  };
  const phrase = describeCron(s.cron);
  const cronSub = el("span", undefined, "sub");
  cronSub.append(el("code", s.cron));
  fact("Runs", phrase ? [phrase, cronSub] : [el("code", s.cron)]);
  fact("Time zone", [s.timezone]);
  fact("State", [badge(s.state)]);
  if (s.createdByToken) {
    const tokenLink = el("a", s.createdByToken.name);
    tokenLink.href = "/tokens";
    fact("Created by", ["Token ", tokenLink, s.createdByToken.revoked ? " (revoked)" : ""]);
  }
  if (Object.keys(s.inputs ?? {}).length) fact("Inputs", [el("pre", JSON.stringify(s.inputs, null, 2))], "wide");

  const upcoming = block("Upcoming");
  const upcomingList = el("ol", undefined, "upcoming");
  upcoming.append(upcomingList);

  const all = el("a", "All history");
  all.href = `/history?schedule=${s.id}`;
  const recent = block("Recent dispatches", all);
  const timeline = el("ol", undefined, "timeline compact");
  recent.append(timeline);

  pane.replaceChildren(back, head, hero, facts, ...(s.enabled ? [upcoming] : []), recent);

  const [next, history] = await Promise.allSettled([
    s.enabled ? api("GET", `/api/cron-preview?${new URLSearchParams({ cron: s.cron, timezone: s.timezone })}`) : Promise.resolve({ next: [] }),
    api("GET", `/api/occurrences?scheduleId=${s.id}&limit=8`),
  ]);
  if (load !== detailLoad) return; // Another schedule was chosen while loading.
  if (next.status === "fulfilled") {
    const format = new Intl.DateTimeFormat(undefined, { timeZone: s.timezone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    upcomingList.replaceChildren(
      ...next.value.next.map((/** @type {string} */ t) => {
        const li = el("li");
        li.append(el("span", format.format(new Date(t))), relativeEl(t));
        return li;
      }),
    );
  } else upcomingList.replaceChildren(el("li", next.reason.message, "error"));
  if (history.status === "fulfilled") {
    const { occurrences } = history.value;
    timeline.replaceChildren(...occurrences.map((/** @type {any} */ o) => dispatchItem(o, { compact: true })));
    if (!occurrences.length) recent.append(el("p", "No dispatches yet", "muted small"));
  } else timeline.replaceChildren(el("li", history.reason.message, "error"));
}

function renderSchedules() {
  // A schedule deleted elsewhere falls back to the list.
  if (selectedId !== null && !schedules.some((s) => s.id === selectedId)) selectedId = null;
  // Beside the list there is room for a detail, so the soonest schedule shows until one is chosen. A phone shows the list alone.
  if (selectedId === null && schedules.length && matchMedia("(min-width: 901px)").matches) selectedId = sorted()[0].id;
  renderList();
  void renderDetail();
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
  selectedId = schedule.id;
  await refresh();
});

function init() {
  schedules = start(load).schedules;
  const fromUrl = Number(new URLSearchParams(location.search).get("schedule"));
  selectedId = schedules.some((s) => s.id === fromUrl) ? fromUrl : null;
  renderSchedules();
  window.addEventListener("popstate", () => {
    const id = Number(new URLSearchParams(location.search).get("schedule"));
    selectedId = schedules.some((/** @type {any} */ s) => s.id === id) ? id : null;
    renderSchedules();
  });
  for (const id of ["f-repeat", "f-weekday", "f-monthday", "f-time", "f-minute"]) $(id).addEventListener("input", syncCron);
  $("f-cron").addEventListener("input", previewCron);
  repositorySelect.addEventListener("change", () => void loadRepositoryOptions("", ""));
  orgSelect.addEventListener("change", () => {
    showRepositories(orgSelect.value, "");
    void loadRepositoryOptions("", "");
  });
  for (const b of document.querySelectorAll("#new-schedule, [data-new-schedule]")) b.addEventListener("click", () => openEditor());
  $("schedule-filter").addEventListener("input", renderList);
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
