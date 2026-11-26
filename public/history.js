// @ts-check
// Every dispatch, newest first, by day. The server narrows it by schedule, repository and outcome; the search box narrows what was read.
import { api, refresh, start } from "./lib/api.js";
import { dayLabel } from "./lib/format.js";
import { $, button, el } from "./ui/elements.js";
import { listFilters } from "./ui/filters.js";
import { repositoryChoices } from "./ui/repositories.js";
import { dispatchItem } from "./ui/timeline.js";

const PAGE = 100;
const MAX_LIMIT = 500; // The API's ceiling.
let limit = PAGE;
/** The dispatches last read, which the search box narrows without asking again. @type {any[]} */
let occurrences = [];

const filters = listFilters({
  name: "history",
  label: "Filter history",
  mount: $("history-filter-mount"),
  fields: [
    { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
    { key: "schedule", label: "Schedule", kind: "select", any: "All schedules" },
    {
      key: "outcome",
      label: "Outcome",
      kind: "select",
      any: "Any outcome",
      options: [
        { value: "attention", label: "Needs attention" },
        { value: "pending", label: "In progress" },
        { value: "ok", label: "Went fine" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Schedule, status or error" },
  ],
  onChange(_, key) {
    if (key === "q") return renderHistory();
    limit = PAGE;
    void refresh();
  },
});

/** The schedule and repository choices are what the schedules are. @param {any[]} schedules */
function renderChoices(schedules) {
  filters.setOptions("repository", repositoryChoices([...new Set(schedules.map((s) => s.repository))]));
  filters.setOptions("schedule", schedules.map((s) => ({ value: String(s.id), label: s.name })));
  // A schedule deleted elsewhere is no longer something to filter by.
  if (filters.values.schedule && !schedules.some((s) => String(s.id) === filters.values.schedule)) filters.set("schedule", "");
}

/** Dispatches as a timeline, grouped by the day they were scheduled for. */
function renderHistory() {
  const text = (/** @type {any} */ o) => `${o.scheduleName} ${o.repository} ${o.trigger} ${o.summary.label} ${o.latestAttempt?.dispatch.error ?? ""} ${o.latestAttempt?.workflow?.label ?? ""}`;
  const matching = occurrences.filter((o) => filters.matches(text(o)));
  const root = $("history");
  root.replaceChildren();
  const narrowed = Object.values(filters.values).some(Boolean);
  $("history-empty").hidden = occurrences.length > 0 || narrowed;
  $("history-none").hidden = matching.length > 0 || (!occurrences.length && !narrowed);
  // As many as were asked for means there may be older ones.
  $("history-more").hidden = occurrences.length < limit || limit >= MAX_LIMIT;
  // The way to what needs attention is not offered while that is what is showing.
  const review = document.querySelector(".page-head .waiting");
  if (review) /** @type {HTMLElement} */ (review).hidden = filters.values.outcome === "attention";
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
  // Before asking for history, so a schedule deleted elsewhere stops filtering in this same reload.
  renderChoices(schedules);
  const { schedule, repository, outcome } = filters.values;
  const query = new URLSearchParams({ limit: String(limit), ...(schedule && { scheduleId: schedule }), ...(repository && { repository }), ...(outcome && { outcome }) });
  ({ occurrences } = await api("GET", `/api/occurrences?${query}`));
  renderHistory();
}

const first = start(load);
occurrences = first.occurrences;
renderChoices(first.schedules);
renderHistory();
// What waits for a person, as the navigation counts it, is one tap away: the count is the way to those dispatches.
const waiting = Number(document.querySelector('.side nav a[aria-current="page"] .nav-count')?.textContent ?? 0);
if (waiting) {
  const review = el("button", `${waiting} to review`, "badge tone-error waiting");
  review.type = "button";
  review.title = "Show the dispatches that need attention";
  review.addEventListener("click", () => filters.set("outcome", "attention"));
  $("history-filter-mount").before(review);
}
$("history-more").append(
  button("Show older dispatches", "chevrons-down", async () => {
    limit = Math.min(limit + 200, MAX_LIMIT);
    await refresh();
  }),
);
