// @ts-check
import { attachPopover, markFilter } from "./ui/popover.js";
import { api, refresh, start } from "./lib/api.js";
import { dayLabel } from "./lib/format.js";
import { $, button, el } from "./ui/elements.js";
import { dispatchItem } from "./ui/timeline.js";

const filter = /** @type {HTMLSelectElement} */ ($("history-filter"));
const search = /** @type {HTMLInputElement} */ ($("history-search"));
const filterButton = /** @type {HTMLButtonElement} */ ($("history-filter-button"));
attachPopover(filterButton, $("history-filters"));
/** The dispatches last read, which the search box narrows without asking again. @type {any[]} */
let shownOccurrences = [];
const PAGE = 100;
const MAX_LIMIT = 500; // The API's ceiling.
let limit = PAGE;

/** Keep the URL showing the selected schedule, so a refresh or shared link keeps it. */
function syncUrl() {
  const url = new URL(location.href);
  if (filter.value) url.searchParams.set("schedule", filter.value);
  else url.searchParams.delete("schedule");
  if (url.href !== location.href) history.replaceState(null, "", url);
}

/** @param {any[]} schedules @param {string} selected falls back to All once that schedule is gone */
function renderFilter(schedules, selected) {
  filter.replaceChildren(new Option("All schedules", ""), ...schedules.map((s) => new Option(s.name, String(s.id))));
  filter.value = schedules.some((s) => String(s.id) === selected) ? selected : "";
  syncUrl();
}

/** Dispatches as a timeline, grouped by the day they were scheduled for. @param {any[]} occurrences */
function renderHistory(occurrences) {
  shownOccurrences = occurrences;
  const q = search.value.trim().toLowerCase();
  const text = (/** @type {any} */ o) => `${o.scheduleName} ${o.trigger} ${o.summary.label} ${o.latestAttempt?.dispatch.error ?? ""} ${o.latestAttempt?.workflow?.label ?? ""}`.toLowerCase();
  const matching = occurrences.filter((o) => !q || text(o).includes(q));
  markFilter(filterButton, [filter.selectedOptions[0]?.value ? filter.selectedOptions[0].text : "", search.value.trim()].filter(Boolean));
  const root = $("history");
  root.replaceChildren();
  $("history-empty").hidden = occurrences.length > 0;
  $("history-none").hidden = !occurrences.length || matching.length > 0;
  // As many as were asked for means there may be older ones.
  $("history-more").hidden = occurrences.length < limit || limit >= MAX_LIMIT;
  /** @type {HTMLOListElement | null} */
  let list = null;
  let day = "";
  for (const o of matching) {
    const label = dayLabel(o.scheduledAt);
    if (!list || label !== day) {
      day = label;
      const section = el("section", undefined, "day");
      list = el("ol", undefined, "timeline");
      section.append(el("h3", label), list);
      root.append(section);
    }
    list.append(dispatchItem(o));
  }
}

async function load() {
  const { schedules } = await api("GET", "/api/schedules");
  // Before asking for history, so a schedule deleted elsewhere falls back to All in this same reload.
  renderFilter(schedules, filter.value);
  const { occurrences } = await api("GET", `/api/occurrences?limit=${limit}${filter.value ? `&scheduleId=${filter.value}` : ""}`);
  renderHistory(occurrences);
}

const first = start(load);
renderFilter(first.schedules, String(first.filter ?? ""));
renderHistory(first.occurrences);
search.addEventListener("input", () => renderHistory(shownOccurrences));
filter.addEventListener("change", () => {
  limit = PAGE;
  syncUrl();
  void refresh();
});
const older = button("Show older", "history", async () => {
  limit = Math.min(limit + 200, MAX_LIMIT);
  await refresh();
});
older.classList.remove("icon");
older.append("Show older");
$("history-more").append(older);
