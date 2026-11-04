// @ts-check
import { $, api, badge, button, cell, el, notify, refresh, runLink, start, when } from "./common.js";

const filter = /** @type {HTMLSelectElement} */ ($("history-filter"));

/** Keep the URL showing the selected schedule, so a refresh or shared link keeps it. */
function syncUrl() {
  const url = new URL(location.href);
  if (filter.value) url.searchParams.set("schedule", filter.value);
  else url.searchParams.delete("schedule");
  if (url.href !== location.href) history.replaceState(null, "", url);
}

/** @param {any[]} schedules @param {string} selected falls back to All once that schedule is gone */
function renderFilter(schedules, selected) {
  filter.replaceChildren(new Option("All", ""), ...schedules.map((s) => new Option(s.name, String(s.id))));
  filter.value = schedules.some((s) => String(s.id) === selected) ? selected : "";
  syncUrl();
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
  }
}

async function load() {
  const { schedules } = await api("GET", "/api/schedules");
  // Before asking for history, so a schedule deleted elsewhere falls back to All in this same reload.
  renderFilter(schedules, filter.value);
  const { occurrences } = await api("GET", `/api/occurrences?limit=100${filter.value ? `&scheduleId=${filter.value}` : ""}`);
  renderHistory(occurrences);
}

const first = start(load);
renderFilter(first.schedules, String(first.filter ?? ""));
renderHistory(first.occurrences);
filter.addEventListener("change", () => {
  syncUrl();
  void refresh();
});
