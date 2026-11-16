// @ts-check
// Workflow runs of one repository, and the chosen run's jobs, steps and logs, read from GitHub through /api.
import { api, following, keep, keepAnswer, paintKept, recallAnswer, refresh, start } from "./lib/api.js";
import { duration, when } from "./lib/format.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, badge, el, githubLink, relativeEl, show, textButton, toneDot } from "./ui/elements.js";
import { runItem, skeletonItems, skeletonList } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { loadRepositoryChoice } from "./ui/repositories.js";
import { splitPage } from "./ui/split.js";

const repositorySelect = /** @type {HTMLSelectElement} */ ($("run-repository"));
/** The last repository chosen here, so the page reopens on it. */
const REMEMBERED = "runs.repository";
/** The last list each visit showed, so the next one paints at once. */
const KEPT = "runs.view";

let repository = "";
/** The repository's runs; null until a read, or the list kept from the last visit, says what they are. @type {any[] | null} */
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
    const wanted = new URLSearchParams(location.search).get("repository");
    if (fromHistory && wanted && wanted !== repository) setRepository(wanted);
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

function render() {
  $("runs-empty").hidden = !runs || runs.length > 0;
  const list = $("run-list");
  list.ariaBusy = String(!runs);
  show(list, [repository, runs, split.selected], () => (!runs ? skeletonItems(6) : runs.map((r) => (split.link(runItem(r, repository).a, r.id).parentElement ?? ""))));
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

/** Beside the list the newest run shows until one is chosen; a chosen run shows what is known of it at once. */
function settle() {
  if (runs && split.settle(runs.map((r) => r.id), false)) known(split.selected);
}

/** Read the list again, and the chosen run. True while anything shown can still change. */
async function read() {
  if (!repository) return false;
  const query = new URLSearchParams({ repository });
  const current = () => query.get("repository") === repository;
  const one = async (/** @type {string} */ id) => {
    const next = await api("GET", `/api/runs/${id}?${query}`).catch((err) => ({ error: err.message }));
    if (!current()) return;
    if ("run" in next) seen.set(id, next);
    if (id === split.selected) detail = next;
  };
  const chosen = split.selected ? one(split.selected) : null;
  // A failure for a repository the page has since left is not this page's news; that happens when the remembered
  // repository is gone and the fresh list picks another.
  const list = await api("GET", `/api/runs?${query}`).catch((err) => (current() ? Promise.reject(err) : null));
  if (!list || !current()) return false; // Another repository was chosen while loading; that choice reloads.
  runs = list.runs;
  keepAnswer(KEPT, { repository, runs });
  settle();
  // The list is ready before a run's jobs are.
  split.render();
  await (chosen ?? (split.selected ? one(split.selected) : null));
  if (!current()) return false;
  split.render();
  return list.runs.some((/** @type {any} */ r) => r.active) || Boolean(detail && "run" in detail && detail.run.active);
}

/** @param {string} value */
function setRepository(value) {
  repository = value;
  repositorySelect.value = value;
  // What the server last told anyone comes with the page; otherwise what this browser kept.
  const kept = [first.known, recallAnswer(KEPT)].find((k) => k?.repository === value);
  runs = kept?.runs ?? null;
  keep(REMEMBERED, value);
}

const first = start(following(read));
repositorySelect.addEventListener("change", () => {
  setRepository(repositorySelect.value);
  split.choose(null);
});
// The repository list kept from the last visit picks at once; the fresh one picks again only if it disagrees.
void loadRepositoryChoice(repositorySelect, REMEMBERED, (picked) => {
  const opening = !repository;
  setRepository(picked);
  // The run a link names belongs to the repository the page opened on.
  if (!opening && split.selected !== null) return split.choose(null);
  settle();
  known(split.selected);
  split.syncUrl();
  paintKept(split.render, () => {
    runs = null;
    keepAnswer(KEPT, null);
  });
  void refresh();
}).catch((err) => notify(err.message, true));
split.render();
