// @ts-check
import { confirmAction } from "./ui/confirm.js";
import { repositoryChoices, repositoryLink } from "./ui/repositories.js";
import { listFilters } from "./ui/filters.js";
import { splitPage } from "./ui/split.js";
import { Combobox } from "./ui/combobox.js";
import { updateRows, pickItem, skeletonItems } from "./ui/list.js";
import { api, readGroup, refresh, start } from "./lib/api.js";
import { CRON_SHAPES, describeCron, groupRepositories, repositoryName, repositoryOwner, sameName, when } from "./lib/format.js";
import { block, detailHead, factList, hero } from "./ui/detail.js";
import { formDialog } from "./ui/dialog.js";
import { $, badge, button, el, relativeEl, show, showCount, untilEl } from "./ui/elements.js";
import { notify } from "./ui/notify.js";
import { dispatchItem } from "./ui/timeline.js";

const FIELDS = ["name", "repository", "workflow", "ref", "cron", "timezone", "inputs"];

/** @type {any[]} */
let schedules = [];
/** @type {number | null} */
let editingId = null;

/** @typedef {import("./ui/combobox.js").ComboOption} ComboOption */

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
const editorReads = readGroup();
const detailReads = readGroup();
let repositoryLoad = 0;

/** Fill the workflow and ref pickers for the selected repository, keeping the given values. @param {string} workflow @param {string} ref */
async function loadRepositoryOptions(workflow, ref) {
  editorReads.cancel();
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
  const [workflows, refs] = await Promise.allSettled([editorReads.get(`/api/workflows${query}`), editorReads.get(`/api/refs${query}`)]);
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

const filters = listFilters({
  name: "schedule",
  label: "Filter schedules",
  mount: $("schedule-filter-mount"),
  fields: [
    { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
    {
      key: "state",
      label: "State",
      kind: "select",
      any: "Any state",
      options: [
        { value: "active", label: "Active" },
        { value: "paused", label: "Paused" },
        { value: "attention", label: "Last dispatch needs attention" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Name or workflow" },
  ],
  sync: () => split.syncUrl(),
  onChange: () => renderSchedules(),
});
const split = splitPage({ param: "schedule", back: "Back to schedules", render: renderPanes, params: () => filters.params() });
/** The schedule shown in the detail pane. */
const chosen = () => schedules.find((s) => String(s.id) === split.selected);
/** Refresh only the mounted schedule. Full refreshes also recheck its upcoming times after suspension.
 * @type {((full: boolean) => void) | undefined} */
let reloadDetail;
/** Includes the first reads if rendering the list replaces the mounted detail.
 * @type {Promise<void[]> | undefined} */
let detailReady;

/** @param {any} s */
function scheduleActions(s) {
  return [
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
        if (!(await confirmAction({ title: `Delete ${s.name}?`, body: "The schedule and its dispatch history are removed. Runs it started stay on GitHub.", action: "Delete", danger: true }))) return;
        await api("DELETE", `/api/schedules/${s.id}`);
        notify(`Deleted ${s.name}`);
        split.choose(null);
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
/** What the State filter's choices mean for a schedule. @type {Record<string, (s: any) => boolean>} */
const STATES = {
  active: (s) => s.enabled,
  paused: (s) => !s.enabled,
  attention: (s) => s.lastOccurrence?.outcome === "attention",
};

/** The schedules in the chosen repository and state whose name, repository or workflow contains the search text. */
function filtered() {
  const { repository, state } = filters.values;
  return sorted().filter((s) => (!repository || sameName(s.repository, repository)) && (!state || STATES[state]?.(s)) && filters.matches(`${s.name} ${s.repository} ${s.workflow}`));
}

function renderList() {
  $("schedules-empty").hidden = schedules.length > 0;
  showCount("schedules-count", schedules.length);
  const shown = filtered();
  $("schedule-none").hidden = !schedules.length || shown.length > 0;
  const params = filters.params();
  updateRows($("schedule-list"), shown, (s) => [s.name, s.repository, s.cron, s.state, s.enabled, s.nextRunAt, s.lastOccurrence?.summary, split.selected === String(s.id), params], (s) => {
    const last = s.lastOccurrence;
    const { li, a } = pickItem({
      status: last ? { label: `Last dispatch: ${last.summary.label}`, tone: last.summary.tone } : s.state,
      name: s.name,
      sub: `${s.repository} · ${describeCron(s.cron) ?? s.cron}`,
      lead: s.enabled && s.nextRunAt ? untilEl(s.nextRunAt) : "Paused",
      off: !s.enabled,
      title: [last ? `Last dispatch: ${last.summary.label}` : s.state.label, s.enabled && s.nextRunAt ? `Next run ${when(s.nextRunAt)}` : ""].filter(Boolean).join(" · "),
    });
    split.link(a, s.id);
    return li;
  });
}

function renderPanes() {
  renderList();
  renderDetail();
}

function renderDetail() {
  const pane = $("detail");
  const s = chosen();
  document.title = s ? `${s.name} · GitHub Scheduler` : "GitHub Scheduler";
  pane.className = s ? "detail-pane" : "detail-pane idle";
  // Attempts update the timeline independently. A local filter that retains the choice changes neither.
  const { lastOccurrence, ...fields } = s ?? {};
  show(pane, s ? fields : [null, Boolean(schedules.length)], () => {
    detailReads.cancel();
    reloadDetail = undefined;
    detailReady = undefined;
    return s ? buildDetail(s) : [el("p", schedules.length ? "Choose a schedule" : "")];
  });
}

/** @param {any} s */
function buildDetail(s) {
  const head = detailHead(s.name, `${s.repository} · ${s.workflow} @ ${s.ref}`, ...scheduleActions(s));
  const heroEl = el("div", undefined, "hero");
  heroEl.append(
    ...(s.enabled && s.nextRunAt
      ? hero("Next run", relativeEl(s.nextRunAt, true), `${s.nextRunLocal} · ${when(s.nextRunAt)} local`)
      : hero("Next run", "Paused", "Resume to schedule the next run.", { off: true })),
  );

  const { facts, fact } = factList();
  const phrase = describeCron(s.cron);
  const cronSub = el("span", undefined, "sub");
  cronSub.append(el("code", s.cron));
  fact("Runs", phrase ? [phrase, cronSub] : [el("code", s.cron)]);
  fact("Time zone", [s.timezone]);
  fact("Repository", [repositoryLink(s.repository)]);
  fact("State", [badge(s.state)]);
  if (s.createdByToken) {
    const tokenLink = el("a", s.createdByToken.name);
    // Straight to that token: the list narrowed to its name, which beside the list opens it.
    tokenLink.href = `/tokens?${new URLSearchParams({ q: s.createdByToken.name })}`;
    fact("Created by", ["Token ", tokenLink, s.createdByToken.revoked ? " (revoked)" : ""]);
  }
  if (Object.keys(s.inputs ?? {}).length) fact("Inputs", [el("pre", JSON.stringify(s.inputs, null, 2))], "wide");

  const upcoming = block("Upcoming");
  const upcomingList = el("ol", undefined, "rows");
  upcomingList.append(...skeletonItems(3));
  upcoming.append(upcomingList);

  const all = el("a", "All history");
  all.href = `/history?schedule=${s.id}`;
  const recent = block("Recent dispatches", all);
  const timeline = el("ol", undefined, "timeline compact");
  timeline.append(...skeletonItems(3));
  const empty = el("p", "No dispatches yet", "muted small");
  empty.hidden = true;
  recent.append(timeline, empty);

  let previewRead = 0;
  let historyRead = 0;
  let validUntil = 0;
  async function preview() {
    const version = ++previewRead;
    validUntil = Infinity;
    try {
      const result = await detailReads.get(`/api/cron-preview?${new URLSearchParams({ cron: s.cron, timezone: s.timezone })}`);
      if (!result) return;
      const { next } = result;
      if (version !== previewRead || reloadDetail !== reload) return;
      validUntil = next.length ? Date.parse(next[0]) : Infinity;
      show(upcomingList, next, () => {
        const format = new Intl.DateTimeFormat(undefined, { timeZone: s.timezone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
        return next.map((/** @type {string} */ t) => {
          const li = el("li");
          li.append(el("span", format.format(new Date(t))), relativeEl(t, true));
          return li;
        });
      });
    } catch (err) {
      if (version !== previewRead || reloadDetail !== reload) return;
      validUntil = 0;
      show(upcomingList, String(err), () => [el("li", /** @type {Error} */ (err).message, "error")]);
    }
  }

  async function history() {
    const version = ++historyRead;
    try {
      const result = await detailReads.get(`/api/occurrences?scheduleId=${s.id}&limit=8`);
      if (!result) return;
      const { occurrences } = result;
      if (version !== historyRead || reloadDetail !== reload) return;
      empty.hidden = occurrences.length > 0;
      show(timeline, occurrences, () => occurrences.map((/** @type {any} */ o) => dispatchItem(o, { compact: true })));
    } catch (err) {
      if (version !== historyRead || reloadDetail !== reload) return;
      empty.hidden = true;
      show(timeline, String(err), () => [el("li", /** @type {Error} */ (err).message, "error")]);
    }
  }

  function reload(/** @type {boolean} */ full) {
    const reads = [history()];
    if (s.enabled && (full || Date.now() >= validUntil)) reads.push(preview());
    detailReady = Promise.all(reads);
  }
  reloadDetail = reload;
  reload(true);
  return [head, heroEl, recent, ...(s.enabled ? [upcoming] : []), block("Details", undefined, facts)];
}

function renderSchedules() {
  filters.setOptions("repository", repositoryChoices([...new Set(schedules.map((s) => s.repository))]));
  // A schedule deleted elsewhere, or filtered out, falls back to the list; beside the list the soonest shown is chosen.
  split.settle(filtered().map((s) => s.id));
  split.render();
}

/** @param {import("./lib/api.js").Change[]} [changes] */
async function load(changes) {
  ({ schedules } = await api("GET", "/api/schedules"));
  const previous = reloadDetail;
  renderSchedules();
  if (reloadDetail && previous === reloadDetail) {
    if (!changes) reloadDetail(true);
    else if (changes.some((c) => c.resource === "attempts" && (!c.id || c.id === chosen()?.id))) reloadDetail(false);
  }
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
  split.choose(schedule.id);
  await refresh();
});

function init() {
  schedules = start(load, undefined, () => detailReady).schedules;
  renderSchedules();
  for (const id of ["f-repeat", "f-weekday", "f-monthday", "f-time", "f-minute"]) $(id).addEventListener("input", syncCron);
  $("f-cron").addEventListener("input", previewCron);
  repositorySelect.addEventListener("change", () => void loadRepositoryOptions("", ""));
  orgSelect.addEventListener("change", () => {
    showRepositories(orgSelect.value, "");
    void loadRepositoryOptions("", "");
  });
  for (const b of document.querySelectorAll("#new-schedule, [data-new-schedule]")) b.addEventListener("click", () => openEditor());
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
