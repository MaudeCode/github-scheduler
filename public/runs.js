// @ts-check
// Workflow runs of one repository, and the chosen run's jobs, steps and logs, read from GitHub through /api.
import { $, api, badge, block, button, el, factList, githubLink, groupRepositories, notify, refresh, relativeEl, runHref, sameName, start, textButton, when } from "./common.js";

const repositorySelect = /** @type {HTMLSelectElement} */ ($("run-repository"));
/** A run still queued or in progress is read again this often while the page is visible. */
const POLL_MS = 10_000;
/** The last repository chosen here, so the page reopens on it. */
const REMEMBERED = "runs.repository";

let repository = "";
/** @type {number | null} */
let selectedId = null;
/** @type {any[]} */
let runs = [];
/** The chosen run and its jobs, or why it could not be read. @type {{ run: any, jobs: any[] } | { error: string } | null} */
let detail = null;
/** Open logs by job ID. The element is kept across reloads, so its scroll position survives them. @type {Map<number, HTMLPreElement>} */
const logs = new Map();
/** @type {ReturnType<typeof setTimeout> | undefined} */
let pollTimer;
/** Whether the last successful read showed anything queued or in progress. A failed read keeps it, so a GitHub hiccup only delays the next poll. */
let following = false;

/** "45s", "3m 05s", "1h 12m". @param {string | null} from @param {string | null} [to] */
function duration(from, to) {
  if (!from) return "";
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** A dot in a badge's tone, with its label for screen readers. @param {{label: string, tone: string}} b */
function dot(b) {
  const d = el("span", undefined, `dot tone-${b.tone}`);
  d.title = b.label;
  return [d, el("span", b.label, "sr-only")];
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
  detail = null;
  logs.clear();
  syncUrl(push);
  renderList();
  renderDetail();
  void refresh();
}

function renderList() {
  $("split").classList.toggle("has-selection", selectedId !== null);
  $("runs-empty").hidden = !repository || runs.length > 0;
  $("run-list").replaceChildren(
    ...runs.map((r) => {
      const a = el("a");
      a.href = runHref(repository, r.id);
      if (r.id === selectedId) a.setAttribute("aria-current", "true");
      const next = el("span", undefined, "next");
      const at = el("strong");
      at.append(relativeEl(r.createdAt));
      next.append(at, r.branch ?? "");
      a.append(...dot(r.badge), el("span", r.workflow ?? `Run ${r.id}`, "name"), el("span", `${r.title ?? ""} · ${r.event}`, "sub"), next);
      a.title = r.badge.label;
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        choose(r.id, true);
      });
      const li = el("li");
      li.append(a);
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
      li.append(...dot(s.badge), el("span", s.name, "label"), el("span", duration(s.startedAt, s.completedAt)));
      return li;
    }),
  );
  section.append(head, ...(job.steps.length ? [steps] : [el("p", job.badge.label, "muted small")]), ...(logs.has(job.id) ? [/** @type {HTMLPreElement} */ (logs.get(job.id))] : []));
  return section;
}

function renderDetail() {
  const pane = $("detail");
  if (selectedId === null || !detail) {
    document.title = "Runs · GitHub Scheduler";
    pane.className = "detail-pane idle";
    pane.replaceChildren(el("p", selectedId === null ? (runs.length ? "Choose a run" : "") : "Loading…"));
    return;
  }
  pane.className = "detail-pane";
  const back = button("Back to runs", "arrow-left", async () => choose(null), "quiet back");
  if ("error" in detail) return pane.replaceChildren(back, el("p", detail.error, "error"));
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

  const jobBlock = block("Jobs");
  jobBlock.append(...(jobs.length ? jobs.map(jobSection) : [el("p", "No jobs yet", "muted small")]));
  pane.replaceChildren(back, head, facts, jobBlock);
}

/** Read the list again, and the chosen run, then keep following while anything can still change, failed reads included. */
async function load() {
  clearTimeout(pollTimer);
  try {
    await read();
  } finally {
    if (following) pollTimer = setTimeout(() => !document.hidden && void refresh(), POLL_MS);
  }
}

async function read() {
  if (!repository) {
    following = false;
    return renderList();
  }
  const query = new URLSearchParams({ repository });
  const wanted = selectedId;
  const one = (/** @type {number} */ id) => api("GET", `/api/runs/${id}?${query}`).catch((err) => ({ error: err.message }));
  const [list, chosen] = await Promise.all([api("GET", `/api/runs?${query}`), wanted ? one(wanted) : null]);
  if (query.get("repository") !== repository || wanted !== selectedId) return; // Changed while loading; that change reloads.
  runs = list.runs;
  detail = chosen;
  // Beside the list there is room for a run, so the newest shows until one is chosen. A phone shows the list alone.
  if (selectedId === null && runs.length && matchMedia("(min-width: 901px)").matches) {
    selectedId = runs[0].id;
    syncUrl();
    detail = await one(runs[0].id);
  }
  renderList();
  renderDetail();
  following = runs.some((r) => r.active) || Boolean(detail && "run" in detail && detail.run.active);
}

/** @param {string} value */
function setRepository(value) {
  repository = value;
  repositorySelect.value = value;
  runs = [];
  try {
    localStorage.setItem(REMEMBERED, value);
  } catch {}
}

async function loadRepositories() {
  const meta = await api("GET", "/api/meta");
  if (meta.repositoriesError) return notify(meta.repositoriesError, true);
  /** @type {string[]} */
  const listed = meta.repositories;
  if (!listed.length) return repositorySelect.replaceChildren(new Option("No repositories", ""));
  repositorySelect.replaceChildren(
    ...groupRepositories(listed).map(({ owner, repositories }) => {
      const group = document.createElement("optgroup");
      group.label = owner;
      group.append(...repositories.map((r) => new Option(r.slice(owner.length + 1), r)));
      return group;
    }),
  );
  let remembered = "";
  try {
    remembered = localStorage.getItem(REMEMBERED) ?? "";
  } catch {}
  const wanted = [new URLSearchParams(location.search).get("repository") ?? "", remembered].find((w) => w && listed.some((r) => sameName(r, w)));
  setRepository(listed.find((r) => sameName(r, wanted ?? "")) ?? listed[0] ?? "");
  syncUrl();
  await refresh();
}

start(load);
selectedId = Number(new URLSearchParams(location.search).get("run")) || null;
repositorySelect.addEventListener("change", () => {
  setRepository(repositorySelect.value);
  choose(null);
});
window.addEventListener("popstate", () => {
  const q = new URLSearchParams(location.search);
  if (q.get("repository") && q.get("repository") !== repository) setRepository(q.get("repository") ?? "");
  selectedId = Number(q.get("run")) || null;
  detail = null;
  logs.clear();
  renderList();
  renderDetail();
  void refresh();
});
void loadRepositories().catch((err) => notify(err.message, true));
