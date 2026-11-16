// @ts-check
// Workflow runs of one repository, and the chosen run's jobs, steps and logs, read from GitHub through /api.
import { api, following, keep, recall, refresh, start } from "./lib/api.js";
import { when } from "./lib/format.js";
import { block, factList } from "./ui/detail.js";
import { $, badge, button, el, githubLink, relativeEl, show, textButton, toneDot, transition } from "./ui/elements.js";
import { runItem, skeletonItems } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { loadRepositoryChoice } from "./ui/repositories.js";

const repositorySelect = /** @type {HTMLSelectElement} */ ($("run-repository"));
/** The last repository chosen here, so the page reopens on it. */
const REMEMBERED = "runs.repository";

let repository = "";
/** @type {number | null} */
let selectedId = null;
/** The last list each visit showed, so the next one paints at once. */
const KEPT = "runs.view";
/** The repository's runs; null until a read, or the list kept from the last visit, says what they are. @type {any[] | null} */
let runs = null;
/** The chosen run, or why it could not be read. Its jobs are null until they arrive. @type {{ run: any, jobs: any[] | null } | { error: string } | null} */
let detail = null;
/** Runs read this visit, so choosing one again shows its jobs at once while they are read again. @type {Map<number, { run: any, jobs: any[] }>} */
const seen = new Map();
/** Open logs by job ID. The element is kept across reloads, so its scroll position survives them. @type {Map<number, HTMLPreElement>} */
const logs = new Map();

/** "45s", "3m 05s", "1h 12m". @param {string | null} from @param {string | null} [to] */
function duration(from, to) {
  if (!from) return "";
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Keep the URL on the repository and run shown, so a reload or shared link opens them. @param {boolean} [push] */
function syncUrl(push = false) {
  const url = new URL(location.href);
  url.search = repository ? new URLSearchParams({ repository, ...(selectedId ? { run: String(selectedId) } : {}) }).toString() : "";
  if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
}

/** Show a run, or the list alone. @param {number | null} id @param {boolean} [push] */
function choose(id, push = false) {
  selectedId = id;
  // The list already knows the run; only its jobs have to be read.
  const known = runs?.find((r) => r.id === id);
  detail = (id !== null && seen.get(id)) || (known ? { run: known, jobs: null } : null);
  logs.clear();
  syncUrl(push);
  transition(render);
  void refresh();
}

function render() {
  renderList();
  renderDetail();
}

function renderList() {
  $("split").classList.toggle("has-selection", selectedId !== null);
  $("runs-empty").hidden = !runs || runs.length > 0;
  const list = $("run-list");
  list.ariaBusy = String(!runs);
  show(list, [repository, runs, selectedId], () =>
    !runs
      ? skeletonItems(6)
      : runs.map((r) => {
          const li = runItem(r, repository, r.id === selectedId);
          li.firstElementChild?.addEventListener("click", (e) => {
            const click = /** @type {MouseEvent} */ (e);
            if (click.metaKey || click.ctrlKey || click.shiftKey || click.button !== 0) return;
            e.preventDefault();
            choose(r.id, true);
          });
          return li;
        }),
  );
}

/** One job: its name, result and time, its steps, and its log once asked for. @param {any} job */
function jobSection(job) {
  const section = el("div", undefined, "job");
  const head = el("div", undefined, "block-head");
  head.append(el("strong", job.name), badge(job.badge), el("span", duration(job.startedAt, job.completedAt), "muted small"));
  if (job.status === "completed") {
    const open = logs.get(job.id);
    head.append(
      open
        ? textButton("Hide log", "file-text", async () => (logs.delete(job.id), renderDetail()), "quiet")
        : textButton("Show log", "file-text", async () => {
            const pre = el("pre", await api("GET", `/api/jobs/${job.id}/log?${new URLSearchParams({ repository })}`), "log");
            pre.tabIndex = 0;
            pre.setAttribute("aria-label", `Log of ${job.name}`);
            logs.set(job.id, pre);
            renderDetail();
            pre.scrollTop = pre.scrollHeight; // A failure is at the end.
          }, "quiet"),
    );
  }
  const steps = el("ol", undefined, "rows");
  steps.append(
    ...job.steps.map((/** @type {any} */ s) => {
      const li = el("li");
      li.append(...toneDot(s.badge), el("span", s.name, "label"), el("span", duration(s.startedAt, s.completedAt)));
      return li;
    }),
  );
  section.append(head, ...(job.steps.length ? [steps] : [el("p", job.badge.label, "muted small")]), ...(logs.has(job.id) ? [/** @type {HTMLPreElement} */ (logs.get(job.id))] : []));
  return section;
}

function renderDetail() {
  const pane = $("detail");
  const idle = selectedId === null;
  pane.className = idle ? "detail-pane idle" : "detail-pane";
  if (selectedId === null) document.title = "Runs · GitHub Scheduler";
  show(pane, [repository, selectedId, detail, [...logs.keys()], Boolean(runs?.length)], () => {
    if (idle) return [el("p", selectedId === null && runs?.length ? "Choose a run" : "")];
    const back = button("Back to runs", "arrow-left", async () => choose(null), "quiet back");
    if (!detail) return [back, block("Jobs", undefined, skeletonRows())];
    if ("error" in detail) return [back, el("p", detail.error, "error")];
    const { run, jobs } = detail;
    document.title = `${run.workflow ?? "Run"} #${run.id} · GitHub Scheduler`;
    const head = el("div", undefined, "detail-head");
    const title = el("div");
    title.append(el("h2", run.workflow ?? `Run ${run.id}`), el("span", run.title ?? "", "sub"));
    const toolbar = el("div", undefined, "toolbar");
    toolbar.append(githubLink(run.htmlUrl));
    head.append(title, toolbar);

    const { facts, fact } = factList();
    fact("Status", [badge(run.badge)]);
    fact("Event", [run.event]);
    if (run.branch) fact("Branch or tag", [run.branch]);
    fact("Commit", [el("code", run.sha.slice(0, 7))]);
    const started = el("strong");
    started.append(relativeEl(run.createdAt));
    fact("Started", [started, el("span", when(run.createdAt), "sub")]);
    fact(run.active ? "Running for" : "Took", [duration(run.createdAt, run.active ? null : run.updatedAt)]);
    if (run.attempt > 1) fact("Attempt", [String(run.attempt)]);

    return [back, head, facts, block("Jobs", undefined, ...(!jobs ? [skeletonRows()] : jobs.length ? jobs.map(jobSection) : [el("p", "No jobs yet", "muted small")]))];
  });
}

/** Where a job's steps will be. */
function skeletonRows() {
  const rows = el("ol", undefined, "rows");
  rows.ariaBusy = "true";
  rows.append(...skeletonItems(3));
  return rows;
}

/** Read the list again, and the chosen run. True while anything shown can still change. */
async function read() {
  if (!repository) return false;
  const query = new URLSearchParams({ repository });
  const current = () => query.get("repository") === repository;
  const one = async (/** @type {number} */ id) => {
    const next = await api("GET", `/api/runs/${id}?${query}`).catch((err) => ({ error: err.message }));
    if (!current()) return;
    if ("run" in next) seen.set(id, next);
    if (id === selectedId) detail = next;
  };
  const chosen = selectedId ? one(selectedId) : null;
  const list = await api("GET", `/api/runs?${query}`);
  if (!current()) return false; // Another repository was chosen while loading; that choice reloads.
  runs = list.runs;
  keep(KEPT, { repository, runs });
  showNewest();
  // The list is ready before a run's jobs are.
  render();
  await (chosen ?? (selectedId ? one(selectedId) : null));
  if (!current()) return false;
  render();
  return list.runs.some((/** @type {any} */ r) => r.active) || Boolean(detail && "run" in detail && detail.run.active);
}

/** Beside the list there is room for a run, so the newest shows until one is chosen. A phone shows the list alone. */
function showNewest() {
  if (selectedId !== null || !runs?.length || !matchMedia("(min-width: 901px)").matches) return;
  selectedId = runs[0].id;
  detail = { run: runs[0], jobs: null };
  syncUrl();
}

/** @param {string} value */
function setRepository(value) {
  repository = value;
  repositorySelect.value = value;
  // What the server last told anyone comes with the page; otherwise what this browser kept.
  const kept = [first.known, recall(KEPT)].find((k) => k?.repository === value);
  runs = kept?.runs ?? null;
  keep(REMEMBERED, value);
}

const first = start(following(read));
repositorySelect.addEventListener("change", () => {
  setRepository(repositorySelect.value);
  choose(null);
});
const choice = () => Number(new URLSearchParams(location.search).get("run")) || null;
window.addEventListener("popstate", () => {
  const wanted = new URLSearchParams(location.search).get("repository");
  if (wanted && wanted !== repository) setRepository(wanted);
  choose(choice());
});
// The repository list kept from the last visit picks at once; the fresh one picks again only if it disagrees.
void loadRepositoryChoice(repositorySelect, REMEMBERED, (picked) => {
  const first = !repository;
  setRepository(picked);
  selectedId = first ? choice() : null;
  detail = null;
  showNewest();
  if (selectedId && !detail) choose(selectedId);
  else {
    syncUrl();
    render();
    void refresh();
  }
}).catch((err) => notify(err.message, true));
render();
