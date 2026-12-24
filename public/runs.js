// @ts-check
// Workflow runs of one repository, and the chosen run's jobs, steps and logs, read from GitHub through /api.
import { installedRepositories, repositoryChoices, repositoryLink } from "./ui/repositories.js";
import { showChecked } from "./ui/checked.js";
import { listFilters } from "./ui/filters.js";
import { readGroup, following, selectedRead, keepAnswer, newer, paintKept, recallAnswer, refresh, start } from "./lib/api.js";
import { plural, when } from "./lib/format.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, badge, bone, button, durationEl, el, githubLink, relativeEl, show, toneDot } from "./ui/elements.js";
import { runItem, skeletonItems, skeletonList } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { splitPage } from "./ui/split.js";

/** The last list each visit showed, so the next one paints at once. */
const KEPT = "runs.view";
const listReads = readGroup();
const detailReads = readGroup();

/** The repository whose runs are listed; "" lists the newest across every repository. */
let repository = "";
/** Repositories GitHub would not answer for, in the list across all of them. @type {string[]} */
let unavailable = [];
/** The listed runs; null until a read, or the list kept from the last visit, says what they are. @type {any[] | null} */
let runs = null;
// A kept first paint cannot substitute for this visit's list read.
let listCurrent = false;
/** When the listed runs were read from GitHub, and whether this visit has yet to hear if that still stands. @type {string | undefined} */
let checkedAt;
let checking = true;
/** The chosen run, or why it could not be read. Its jobs are null until they arrive. @type {{ run: any, jobs: any[] | null } | { error: string } | null} */
let detail = null;
let retryReason = "";
/** Runs read this visit, so choosing one again shows its jobs at once while they are read again. @type {Map<string, { run: any, jobs: any[] }>} */
const seen = new Map();
/** Open logs by job ID. The element is kept across reloads, so its scroll position survives them. @type {Map<number, HTMLPreElement>} */
const logs = new Map();

const filters = listFilters({
  name: "run",
  label: "Filter runs",
  mount: $("run-filter-mount"),
  fields: [
    { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
    {
      key: "status",
      label: "Status",
      kind: "select",
      any: "Any status",
      options: [
        { value: "pending", label: "Running" },
        { value: "error", label: "Failed" },
        { value: "ok", label: "Succeeded" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Workflow, branch or event" },
  ],
  // The repository is asked of the server; status and search narrow what it sent.
  sync: () => split.syncUrl(),
  onChange(values, key, fromHistory) {
    if (key === "repository") setRepository(values.repository ?? "");
    // From Back or Forward the entry says which run, and the split restores it; a change made here starts the list afresh.
    if (fromHistory) return;
    if (key === "repository") split.choose(null, false, false);
    else split.render();
  },
});

const split = splitPage({
  param: "run",
  back: "Back to runs",
  params: () => filters.params(),
  render,
  changed(id) {
    known(id);
    void refresh([{ resource: "selection" }]);
  },
});

/** Show what is already known of a run: what was read this visit, else its line in the list. Only its jobs then have to be read. @param {string | null} id */
function known(id) {
  detailReads.cancel();
  retryReason = "";
  logs.clear();
  opened.clear();
  const listed = runs?.find((r) => String(r.id) === id);
  detail = (id !== null && seen.get(id)) || (listed ? { run: listed, jobs: null } : null);
}

/** The listed runs with the chosen status whose workflow, title, repository, branch or event contains the search text. */
function filtered() {
  const { status } = filters.values;
  return (runs ?? []).filter((r) => (!status || r.badge.tone === status) && filters.matches(`${r.workflow} ${r.title} ${r.repository} ${r.branch} ${r.event} ${r.badge.label}`));
}

function render() {
  const shown = filtered();
  $("runs-empty").hidden = !runs || runs.length > 0;
  $("runs-none").hidden = !runs?.length || shown.length > 0;
  showChecked($("runs-checked"), checkedAt, checking);
  $("runs-unavailable").hidden = !unavailable.length;
  $("runs-unavailable").textContent = `GitHub did not answer for ${plural(unavailable.length, "repository", "repositories")}`;
  const list = $("run-list");
  list.ariaBusy = String(!runs);
  show(list, [repository, shown, split.selected, Boolean(runs)], () => (!runs ? skeletonItems(6) : shown.map((r) => (split.link(runItem(r, !repository).a, r.id).parentElement ?? ""))));
  renderDetail();
}

/** Jobs opened or closed by hand, by job ID. The rest follow `opensByItself`. @type {Map<number, boolean>} */
const opened = new Map();
/** A job shows its steps without being asked when it failed, since that is what someone came to see. @param {any} job */
const opensByItself = (job) => job.badge.tone === "error";

/**
 * One job, folded to a line: its name, what it is doing now, its result and how long it took. Opened, it lists its
 * steps, and its log once asked for.
 * @param {any} job
 */
function jobSection(job) {
  const section = el("details", undefined, "job");
  section.open = opened.get(job.id) ?? (opensByItself(job) || logs.has(job.id));
  section.addEventListener("toggle", () => opened.set(job.id, section.open));
  const head = el("summary", undefined, "block-head");
  // While a job runs, the step it is on says more than "in progress".
  const current = job.status === "completed" ? null : job.steps.find((/** @type {any} */ s) => s.status === "in_progress");
  const name = el("strong", job.name);
  if (current) name.append(el("span", current.name, "sub"));
  head.append(...toneDot(job.badge, job.status === "in_progress"), name, badge(job.badge), durationEl(job.startedAt, job.completedAt, "muted small"));
  if (job.status === "completed") {
    head.append(
      logs.has(job.id)
        ? button("Hide log", "file-text", async () => (logs.delete(job.id), renderDetail()), "quiet active")
        : button("Show log", "file-text", async () => {
            const text = await detailReads.get(`/api/jobs/${job.id}/log?${new URLSearchParams({ repository: home(split.selected) ?? "" })}`);
            if (text === null) return;
            const pre = el("pre", text, "log");
            pre.tabIndex = 0;
            pre.setAttribute("aria-label", `Log of ${job.name}`);
            logs.set(job.id, pre);
            opened.set(job.id, true);
            renderDetail();
            pre.scrollTop = pre.scrollHeight; // A failure is at the end.
          }, "quiet"),
    );
  }
  const steps = el("ol", undefined, "rows");
  steps.append(
    ...job.steps.map((/** @type {any} */ s) => {
      const li = el("li");
      li.append(...toneDot(s.badge, s.status === "in_progress"), el("span", s.name, "label"), durationEl(s.startedAt, s.completedAt));
      return li;
    }),
  );
  section.append(head, ...(job.steps.length ? [steps] : [el("p", job.badge.label, "muted small")]), ...(logs.has(job.id) ? [/** @type {HTMLPreElement} */ (logs.get(job.id))] : []));
  return section;
}

/** How the jobs stand, in a line: "3 of 8 done · 1 failed · 2 running". @param {any[]} jobs */
function tally(jobs) {
  const count = (/** @type {string} */ tone) => jobs.filter((j) => j.badge.tone === tone).length;
  const done = jobs.filter((j) => j.status === "completed").length;
  const parts = [`${done} of ${jobs.length} done`];
  if (count("error")) parts.push(`${count("error")} failed`);
  const running = jobs.filter((j) => j.status === "in_progress").length;
  if (running) parts.push(`${running} running`);
  return parts.join(" · ");
}

let warning = "";
const retry = button("Retry run details", "refresh-cw", () => refresh([{ resource: "selection" }]), "quiet");

function renderDetail() {
  const pane = $("detail");
  const idle = split.selected === null;
  pane.className = idle ? "detail-pane idle" : "detail-pane";
  if (idle) document.title = "Runs · GitHub Scheduler";
  show(pane, [repository, split.selected, detail, [...logs.keys()], Boolean(runs?.length)], () => {
    if (idle) return [el("p", runs?.length ? "Choose a run" : "")];
    if (!detail) return [detailHead(bone("w2"), ""), block("Jobs", undefined, skeletonList("rows", 3))];
    if ("error" in detail) return [detailHead("Run", ""), el("p", detail.error, "error")];
    const { run, jobs } = detail;
    document.title = `${run.workflow ?? "Run"} #${run.id} · GitHub Scheduler`;

    const { facts, fact } = factList();
    fact("Repository", [repositoryLink(run.repository)]);
    fact("Event", [run.event]);
    if (run.branch) fact("Branch or tag", [run.branch]);
    fact("Commit", [el("code", run.sha.slice(0, 7))]);
    fact("Started", [relativeEl(run.createdAt), el("span", when(run.createdAt), "sub")]);
    fact(run.active ? "Running for" : "Took", [durationEl(run.createdAt, run.active ? null : run.updatedAt)]);
    if (run.attempt > 1) fact("Attempt", [String(run.attempt)]);

    const content = !jobs ? [skeletonList("rows", 3)] : jobs.length ? jobs.map(jobSection) : [el("p", "No jobs yet", "muted small")];
    // The jobs come first: how it went, and where it failed, is what a run is opened for.
    return [
      detailHead(run.workflow ?? `Run ${run.id}`, [badge(run.badge), [run.title, run.branch].filter(Boolean).join(" · ")], githubLink(run.htmlUrl)),
      block("Jobs", jobs?.length ? el("span", tally(jobs), "muted small") : undefined, ...content),
      block("Details", undefined, facts),
    ];
  });
  // Keep the jobs and open log nodes intact when only the read status changed.
  if (!idle && retryReason) {
    if (!retry.isConnected) pane.querySelector(".detail-bar .toolbar")?.prepend(retry);
  } else retry.remove();
  const message = retryReason && !idle && detail && "run" in detail ? `Showing the last update. ${retryReason}` : "";
  if (message !== warning) {
    if (message) notify(message, true);
    else if ($("status").textContent === warning) notify("");
    warning = message;
  }
}

/** The repository a run is in: the one listed, else what the list or an earlier read says of that run. @param {string | null} id */
function home(id) {
  return repository || runs?.find((r) => String(r.id) === id)?.repository || (id !== null && seen.get(id)?.run.repository) || null;
}

/** Beside the list the newest run shows until one is chosen; a chosen run shows what is known of it at once. Across all repositories a run that is not listed can't be placed, so it is let go. */
function settle() {
  if (runs && split.settle(filtered().map((r) => r.id), !repository)) known(split.selected);
}

/** Read the list again, and the chosen run. True while anything shown can still change.
 * @param {import("./lib/api.js").Change[]} [changes]
 * @param {boolean} [fresh] Have the server read GitHub rather than answer with what it saved. */
async function read(changes, fresh) {
  const listed = repository;
  const current = () => listed === repository;
  const one = async (/** @type {string} */ id, replacement = false) => {
    const from = home(id);
    if (!from) return;
    // A change named for another run is not about the jobs already on screen.
    if (!replacement && detail && "run" in detail && detail.jobs && String(detail.run.id) === id && changes?.every((c) =>
      (c.resource === "runs" || c.resource === "run") && ((c.id && String(c.id) !== id) || (c.repository && c.repository.toLowerCase() !== from.toLowerCase()))
    )) return;
    const next = await detailReads.get(`/api/runs/${id}?${new URLSearchParams({ repository: from })}`)
      .catch((err) => ({ error: err.message, retryable: err.retryable }));
    if (!next || !current() || id !== split.selected) return;
    retryReason = "";
    if ("run" in next) {
      seen.set(id, next);
      detail = next;
    } else {
      if (next.retryable) retryReason = next.error;
      else {
        seen.delete(id);
        logs.clear();
        opened.clear();
      }
      const kept = seen.get(id);
      detail = kept?.run.repository === from ? kept : next;
    }
    renderDetail();
  };
  // A run's jobs change nothing in the list.
  const detailOnly = listCurrent && changes?.every((c) => c.resource === "selection" || c.resource === "run");
  const initial = split.selected;
  const chosen = selectedRead(initial && home(initial) ? initial : null, one);
  if (!detailOnly) {
    // A failure for a repository the page has since left is not this page's news; that happens when the remembered
    // repository is gone and the fresh list picks another.
    const list = await listReads.get(`/api/runs?${new URLSearchParams({ ...(listed && { repository: listed }), ...(fresh && { fresh: "1" }) })}`).catch((err) => {
      if (!current()) return null;
      checking = false;
      showChecked($("runs-checked"), checkedAt, checking);
      throw err;
    });
    if (!list || !current()) return false; // Another repository was chosen while loading; that choice reloads.
    runs = list.runs;
    unavailable = list.unavailable ?? [];
    keepAnswer(KEPT, { ...list, repository });
    listCurrent = true;
    ({ checkedAt } = list);
    checking = false;
  }
  // A manual change already queued its own read. An automatic fallback does not.
  const moved = initial !== split.selected;
  settle();
  // The list is ready before a run's jobs are.
  split.render();
  if (!moved) await chosen(split.selected);
  if (!current()) return false;
  split.render();
  return Boolean(runs?.some((/** @type {any} */ r) => r.active)) || Boolean(detail && "run" in detail && detail.run.active);
}

/** @param {string} value "" for every repository */
function setRepository(value) {
  listReads.cancel();
  detailReads.cancel();
  repository = value;
  listCurrent = false;
  // Both the page and this browser hold one list, perhaps of another repository.
  const listed = (/** @type {any} */ k) => (k && (k.repository ?? "") === value ? k : null);
  const kept = newer(listed(recallAnswer(KEPT)), listed(first.known));
  runs = kept?.runs ?? null;
  checkedAt = kept?.checkedAt;
  checking = true;
  unavailable = kept?.unavailable ?? [];
}

const first = start(following(read, () => unavailable.length > 0 || retryReason !== ""));
// "All repositories" needs no list of them, so the page starts at once on what its link says.
setRepository(filters.values.repository ?? "");
settle();
known(split.selected);
paintKept(split.render, () => {
  runs = null;
  checkedAt = undefined;
  keepAnswer(KEPT, null);
});
void refresh();
void installedRepositories((listed) => filters.setOptions("repository", repositoryChoices(listed))).catch((err) => notify(err.message, true));
