// @ts-check
// One dispatch on a timeline.
import { askFor, confirmAction } from "./confirm.js";
import { api, refresh } from "../lib/api.js";
import { DATE_TIME, TIME, when } from "../lib/format.js";
import { badge, button, el, relativeEl, runLink } from "./elements.js";
import { notify } from "./notify.js";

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
        const value = await askFor({ title: "Link a run", label: "ID of the GitHub run this dispatch created", action: "Link run", inputMode: "numeric" });
        if (!value) return;
        await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "dispatched", runId: Number(value) });
        await refresh();
      }),
      button("Mark not dispatched", "ban", async () => {
        if (!(await confirmAction({ title: "Mark as not dispatched?", body: "This records that GitHub has no run for this dispatch. It is not retried by itself.", action: "Mark not dispatched" }))) return;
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
    who.append(name, el("span", o.repository, "sub"));
    li.append(t, dot, who, what, run, result, actions);
  }
  return li;
}
