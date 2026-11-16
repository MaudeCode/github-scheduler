// @ts-check
// Workflow runs of one repository, and the chosen run's jobs, steps and logs, read from GitHub through /api.
import { attachPopover } from "./ui/popover.js";
import { api, following, keep, keepAnswer, paintKept, recall, recallAnswer, refresh, start } from "./lib/api.js";
import { duration, plural, repositoryName, when } from "./lib/format.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, badge, el, githubLink, relativeEl, show, textButton, toneDot } from "./ui/elements.js";
import { runItem, skeletonItems, skeletonList } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { loadRepositoryChoice } from "./ui/repositories.js";
import { splitPage } from "./ui/split.js";

const repositorySelect = /** @type {HTMLSelectElement} */ ($("run-repository"));
const filter = /** @type {HTMLInputElement} */ ($("run-filter"));
const filterButton = /** @type {HTMLButtonElement} */ ($("run-filter-button"));
attachPopover(filterButton, $("run-filters"));
/** The last repository chosen here, so the page reopens on it. */
const REMEMBERED = "runs.repository";
/** The last list each visit showed, so the next one paints at once. */
const KEPT = "runs.view";

/** The repository whose runs are listed; "" lists the newest across every repository. */
let repository = "";
/** Repositories GitHub would not answer for, in the list across all of them. @type {string[]} */
let unavailable = [];
/** The listed runs; null until a read, or the list kept from the last visit, says what they are. @type {any[] | null} */
let runs = null;
/** The chosen run, or why it could not be read. Its jobs are null until they arrive. @type {{ run: any, jobs: any[] | null } | { error: string } | null} */
let detail = null;
/** Runs read this visit, so choosing one again shows its jobs at once while they are read again. @type {Map<string, { run: any, jobs: any[] }>} */
const seen = new Map();
/** Open logs by job ID. The element is kept across reloads, so its scroll position survives them. @type {Map<number, HTMLPreElement>} */
const logs = new Map();

const split = splitPage({
  param: "run",
  back: "Back to runs",
  params: () => /** @type {Record<string, string>} */ (repository ? { repository } : {}),
  render,
  changed(id, fromHistory) {
    // Back or Forward can land on another repository's run.
    const wanted = new URLSearchParams(location.search).get("repository") ?? "";
    if (fromHistory && wanted !== repository) setRepository(wanted);
    known(id);
    logs.clear();
    void refresh();
  },
});

/** Show what is already known of a run: what was read this visit, else its line in the list. Only its jobs then have to be read. @param {string | null} id */
function known(id) {
  const listed = runs?.find((r) => String(r.id) === id);
  detail = (id !== null && seen.get(id)) || (listed ? { run: listed, jobs: null } : null);
}

/** The runs whose workflow, title, repository, branch, event or status contains the filter text. */
function filtered() {
  const q = filter.value.trim().toLowerCase();
  return (runs ?? []).filter((r) => !q || `${r.workflow} ${r.title} ${r.repository} ${r.branch} ${r.event} ${r.badge.label}`.toLowerCase().includes(q));
}

function render() {
  const shown = filtered();
  $("runs-empty").hidden = !runs || runs.length > 0;
  $("runs-none").hidden = !runs?.length || shown.length > 0;
  $("runs-unavailable").hidden = !unavailable.length;
  $("runs-unavailable").textContent = `GitHub did not answer for ${plural(unavailable.length, "repository", "repositories")}`;
  // The button says whether the list is narrowed, and by what.
  const narrowing = [repository, filter.value.trim()].filter(Boolean);
  filterButton.classList.toggle("active", narrowing.length > 0);
  filterButton.title = narrowing.length ? `Filter runs: ${narrowing.join(", ")}` : "Filter runs";
  const list = $("run-list");
  list.ariaBusy = String(!runs);
  show(list, [repository, shown, split.selected, Boolean(runs)], () => (!runs ? skeletonItems(6) : shown.map((r) => (split.link(runItem(r, !repository).a, r.id).parentElement ?? ""))));
  renderDetail();
}

/** One job: its name, result and time, its steps, and its log once asked for. @param {any} job */
function jobSection(job) {
  const section = el("div", undefined, "job");
  const head = el("div", undefined, "block-head");
  head.append(el("strong", job.name), badge(job.badge), el("span", duration(job.startedAt, job.completedAt), "muted small"));
  if (job.status === "completed") {
    head.append(
      logs.has(job.id)
        ? textButton("Hide log", "file-text", async () => (logs.delete(job.id), renderDetail()), "quiet")
        : textButton("Show log", "file-text", async () => {
            const pre = el("pre", await api("GET", `/api/jobs/${job.id}/log?${new URLSearchParams({ repository: home(split.selected) ?? "" })}`), "log");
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
  const idle = split.selected === null;
  pane.className = idle ? "detail-pane idle" : "detail-pane";
  if (idle) document.title = "Runs · GitHub Scheduler";
  show(pane, [repository, split.selected, detail, [...logs.keys()], Boolean(runs?.length)], () => {
    if (idle) return [el("p", runs?.length ? "Choose a run" : "")];
    const back = split.backButton();
    if (!detail) return [back, block("Jobs", undefined, skeletonList("rows", 3))];
    if ("error" in detail) return [back, el("p", detail.error, "error")];
    const { run, jobs } = detail;
    document.title = `${run.workflow ?? "Run"} #${run.id} · GitHub Scheduler`;

    const { facts, fact } = factList();
    fact("Status", [badge(run.badge)]);
    fact("Repository", [run.repository]);
    fact("Event", [run.event]);
    if (run.branch) fact("Branch or tag", [run.branch]);
    fact("Commit", [el("code", run.sha.slice(0, 7))]);
    const started = el("strong");
    started.append(relativeEl(run.createdAt));
    fact("Started", [started, el("span", when(run.createdAt), "sub")]);
    fact(run.active ? "Running for" : "Took", [duration(run.createdAt, run.active ? null : run.updatedAt)]);
    if (run.attempt > 1) fact("Attempt", [String(run.attempt)]);

    const content = !jobs ? [skeletonList("rows", 3)] : jobs.length ? jobs.map(jobSection) : [el("p", "No jobs yet", "muted small")];
    return [back, detailHead(run.workflow ?? `Run ${run.id}`, run.title ?? "", githubLink(run.htmlUrl)), facts, block("Jobs", undefined, ...content)];
  });
}

/** The repository a run is in: the one listed, else what the list or an earlier read says of that run. @param {string | null} id */
function home(id) {
  return repository || runs?.find((r) => String(r.id) === id)?.repository || (id !== null && seen.get(id)?.run.repository) || null;
}

/** Beside the list the newest run shows until one is chosen; a chosen run shows what is known of it at once. Across all repositories a run that is not listed can't be placed, so it is let go. */
function settle() {
  if (runs && split.settle(filtered().map((r) => r.id), !repository)) known(split.selected);
}

/** Read the list again, and the chosen run. True while anything shown can still change. */
async function read() {
  const listed = repository;
  const current = () => listed === repository;
  const one = async (/** @type {string} */ id) => {
    const from = home(id);
    if (!from) return;
    const next = await api("GET", `/api/runs/${id}?${new URLSearchParams({ repository: from })}`).catch((err) => ({ error: err.message }));
    if (!current()) return;
    if ("run" in next) seen.set(id, next);
    if (id === split.selected) detail = next;
  };
  const chosen = split.selected && home(split.selected) ? one(split.selected) : null;
  // A failure for a repository the page has since left is not this page's news; that happens when the remembered
  // repository is gone and the fresh list picks another.
  const list = await api("GET", `/api/runs${listed ? `?${new URLSearchParams({ repository: listed })}` : ""}`).catch((err) => (current() ? Promise.reject(err) : null));
  if (!list || !current()) return false; // Another repository was chosen while loading; that choice reloads.
  runs = list.runs;
  unavailable = list.unavailable ?? [];
  keepAnswer(KEPT, { repository, runs });
  settle();
  // The list is ready before a run's jobs are.
  split.render();
  await (chosen ?? (split.selected ? one(split.selected) : null));
  if (!current()) return false;
  split.render();
  return list.runs.some((/** @type {any} */ r) => r.active) || Boolean(detail && "run" in detail && detail.run.active);
}

/** @param {string} value "" for every repository */
function setRepository(value) {
  repository = value;
  // Until the repository list arrives, the select may not hold this one yet.
  if (![...repositorySelect.options].some((o) => o.value === value)) repositorySelect.add(new Option(repositoryName(value), value));
  repositorySelect.value = value;
  unavailable = [];
  // What the server last told anyone comes with the page; otherwise what this browser kept.
  const kept = [first.known, recallAnswer(KEPT)].find((k) => k && (k.repository ?? "") === value);
  runs = kept?.runs ?? null;
  keep(REMEMBERED, value);
}

const first = start(following(read));
// "All repositories" needs no list of them, so the page starts at once on what the link, or the last visit, chose.
setRepository(new URLSearchParams(location.search).get("repository") ?? recall(REMEMBERED) ?? "");
settle();
known(split.selected);
split.syncUrl();
paintKept(split.render, () => {
  runs = null;
  keepAnswer(KEPT, null);
});
void refresh();
repositorySelect.addEventListener("change", () => {
  setRepository(repositorySelect.value);
  split.choose(null, false, false);
});
filter.addEventListener("input", () => split.render());
// The select fills in once the repositories are known. A chosen one that is gone falls back to all of them.
void loadRepositoryChoice(
  repositorySelect,
  REMEMBERED,
  (picked) => {
    if (picked === repository) return;
    setRepository(picked);
    split.choose(null);
  },
  { all: "All repositories" },
).catch((err) => notify(err.message, true));
