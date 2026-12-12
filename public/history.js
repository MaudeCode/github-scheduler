// @ts-check
// Every dispatch, newest first, by day. The server narrows it by schedule, repository and outcome; the search box narrows what was read.
import { historyPage, readGroup, refresh, start } from "./lib/api.js";
import { dayLabel } from "./lib/format.js";
import { $, button, el } from "./ui/elements.js";
import { keyedList, skeletonList, updateRows } from "./ui/list.js";
import { listFilters } from "./ui/filters.js";
import { repositoryChoices } from "./ui/repositories.js";
import { dispatchItem } from "./ui/timeline.js";

const PAGE = 100;
const MAX_LIMIT = 500; // The API's ceiling.
let limit = PAGE;
/** The dispatches last read, which the search box narrows without asking again. @type {any[]} */
let occurrences = [];

const reads = readGroup();
let updatingChoices = false;
let changingFilter = false;
let filterError = "";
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
    if (updatingChoices) return;
    if (key === "q") return renderHistory();
    reads.cancel();
    limit = PAGE;
    filterError = "";
    changingFilter = true;
    renderHistory();
    void refresh([{ resource: "history" }]);
  },
});

/** The schedule and repository choices are what the schedules are. @param {any[]} schedules */
function renderChoices(schedules) {
  filters.setOptions("repository", repositoryChoices([...new Set(schedules.map((s) => s.repository))]));
  filters.setOptions("schedule", schedules.map((s) => ({ value: String(s.id), label: s.name })));
  // A schedule deleted elsewhere is no longer something to filter by.
  if (filters.values.schedule && !schedules.some((s) => String(s.id) === filters.values.schedule)) {
    updatingChoices = true;
    try { filters.set("schedule", ""); } finally { updatingChoices = false; }
  }
}

/** Dispatches as a timeline, grouped by the day they were scheduled for. */
function renderHistory() {
  showReview();
  if (changingFilter || filterError) {
    $("history-empty").hidden = $("history-none").hidden = $("history-more").hidden = true;
    $("history").replaceChildren(filterError ? el("p", filterError, "error") : skeletonList("rows", 3));
    return;
  }
  const text = (/** @type {any} */ o) => `${o.scheduleName} ${o.repository} ${o.trigger} ${o.summary.label} ${o.latestAttempt?.dispatch.error ?? ""} ${o.latestAttempt?.workflow?.label ?? ""}`;
  const matching = occurrences.filter((o) => filters.matches(text(o)));
  const root = $("history");
  const narrowed = Object.values(filters.values).some(Boolean);
  $("history-empty").hidden = occurrences.length > 0 || narrowed;
  $("history-none").hidden = matching.length > 0 || (!occurrences.length && !narrowed);
  // As many as were asked for means there may be older ones.
  $("history-more").hidden = occurrences.length < limit || limit >= MAX_LIMIT;
  const days = Map.groupBy(matching, (o) => new Date(o.scheduledAt).toDateString());
  const sections = keyedList(root, [...days.keys()], () => {
    const section = el("section", undefined, "day");
    section.append(el("h3"), el("ol", undefined, "timeline"));
    return section;
  });
  for (const [date, rows] of days) {
    const section = sections.get(date);
    const title = section?.querySelector("h3");
    const list = section?.querySelector("ol");
    const label = dayLabel(rows[0].scheduledAt);
    if (title && title.textContent !== label) title.textContent = label;
    if (list) updateRows(list, rows, (o) => o, dispatchItem);
  }
}

/** @param {import("./lib/api.js").Change[]} [changes] */
async function load(changes) {
  const next = await historyPage(filters.values, limit, renderChoices, changes, reads).catch((error) => {
    if (changingFilter || filterError) {
      changingFilter = false;
      filterError = error.message;
      renderHistory();
    }
    throw error;
  });
  if (!next) return;
  changingFilter = false;
  filterError = "";
  occurrences = next;
  renderHistory();
}

let waiting = 0;
const review = el("button", "", "badge tone-error waiting");
review.type = "button";
review.title = "Show the dispatches that need attention";
review.addEventListener("click", () => filters.set("outcome", "attention"));
$("history-filter-mount").before(review);
function showReview(count = waiting) {
  waiting = count;
  review.hidden = !waiting || filters.values.outcome === "attention";
  const label = `${waiting} to review`;
  if (review.textContent !== label) review.textContent = label;
}
const first = start(load, showReview);
occurrences = first.occurrences;
renderChoices(first.schedules);
renderHistory();
$("history-more").append(
  button("Show older dispatches", "chevrons-down", async () => {
    limit = Math.min(limit + 200, MAX_LIMIT);
    await refresh([{ resource: "history" }]);
  }),
);
