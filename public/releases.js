// @ts-check
// The repositories the operator added, each with its latest release and what is unreleased. The chosen one shows
// its unreleased commits, cuts a release (a tag on the default branch head) and follows the runs that tag started.
import { block } from "./ui/detail.js";
import { api, following, keep, recall, refresh, start } from "./lib/api.js";
import { repositoryName, repositoryOwner, sameName } from "./lib/format.js";
import { formDialog } from "./ui/dialog.js";
import { $, bone, button, el, githubLink, relativeEl, show, showCount, toneDot, transition } from "./ui/elements.js";
import { runItem, skeletonItems } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { repositoryPicker } from "./ui/repositories.js";

const form = /** @type {HTMLFormElement} */ ($("cut-form"));
const customTag = /** @type {HTMLInputElement} */ ($("f-tag"));
const cutButton = /** @type {HTMLButtonElement} */ ($("cut-button"));
/** Each repository's last answer, so the next visit paints at once. */
const KEPT = "releases.views";
/** After a cut, how long to keep reading until GitHub has started the tag's runs. */
const AWAIT_RUNS_MS = 2 * 60_000;
/** Rows other than the chosen one are read again at most this often. */
const ROW_FRESH_MS = 60_000;

/** The repositories on the page. @type {string[]} */
let repositories = [];
/** The chosen one. @type {string | null} */
let selected = null;
/** GET /api/releases per repository; ones kept from the last visit until this visit has read them. @type {Record<string, any>} */
let views = recall(KEPT) ?? {};
/** When this visit read each repository, or why it couldn't. @type {Map<string, { at: number, error?: string }>} */
const read = new Map();
/** Until when a new tag's runs are awaited, and the tag being cut right now. */
let awaitRunsUntil = 0;
let cutting = "";

const view = () => (selected ? views[selected] : null);
/** Only what this visit has read is cut from: a kept answer may name an old head. */
const fresh = () => Boolean(selected && read.has(selected) && !read.get(selected)?.error && view());
const plural = (/** @type {number} */ n, /** @type {string} */ noun, many = `${noun}s`) => `${n} ${n === 1 ? noun : many}`;

/** The tag the form would cut. */
function chosenTag() {
  const bump = new FormData(form).get("bump");
  return bump === "custom" ? customTag.value.trim() : (view()?.next[String(bump)] ?? "");
}

function syncForm() {
  const v = view();
  for (const code of form.querySelectorAll("code[data-tag]")) code.textContent = v?.next[/** @type {HTMLElement} */ (code).dataset.tag ?? ""] ?? "";
  const tag = chosenTag();
  /** @type {HTMLElement} */ (cutButton.querySelector("span")).textContent = cutting ? `Cutting ${cutting}…` : tag ? `Cut ${tag}` : "Cut release";
  cutButton.disabled = Boolean(cutting) || !fresh() || !tag;
  $("h-cut").textContent = !v ? "" : `Tags ${v.defaultBranch} at ${v.head.sha.slice(0, 7)} and starts the release workflow`;
}

/** Keep the URL on the chosen repository, so a reload or shared link opens it. @param {boolean} [push] */
function syncUrl(push = false) {
  const url = new URL(location.href);
  url.search = selected ? new URLSearchParams({ repository: selected }).toString() : "";
  if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
}

/** @param {string | null} repository @param {boolean} [push] */
function choose(repository, push = false) {
  selected = repository;
  awaitRunsUntil = 0;
  form.reset();
  $("e-tag").textContent = "";
  syncUrl(push);
  transition(render);
  void refresh();
}

function renderList() {
  $("split").classList.toggle("has-selection", selected !== null);
  $("releases-empty").hidden = repositories.length > 0;
  showCount("releases-count", repositories.length);
  show($("release-list"), [repositories, selected, repositories.map((r) => [views[r], read.get(r)?.error])], () =>
    repositories.map((r) => {
      const v = views[r];
      const error = read.get(r)?.error;
      const a = el("a");
      a.href = `/releases?${new URLSearchParams({ repository: r })}`;
      if (r === selected) a.setAttribute("aria-current", "true");
      const run = v?.runs[0];
      const next = el("span", undefined, v && !v.latest ? "next off" : "next");
      if (v) {
        next.append(el("strong", v.latest?.tag ?? "No release"), v.latest ? (v.unreleased ? `${v.unreleased} unreleased` : "Up to date") : "");
      } else if (error) next.append(el("strong", "Unavailable"));
      else next.append(bone("w2"));
      a.append(...(run ? toneDot(run.badge) : [el("span", undefined, `dot tone-${error && !v ? "error" : "neutral"}`)]), el("span", repositoryName(r), "name"), el("span", repositoryOwner(r), "sub"), next);
      if (error) a.title = error;
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        choose(r, true);
      });
      const li = el("li");
      li.append(a);
      return li;
    }),
  );
}

/** @param {string} href @param {string} text */
function link(href, text) {
  const a = el("a", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function renderDetail() {
  const repository = selected;
  $("detail").className = repository ? "detail-pane" : "detail-pane idle";
  $("release").hidden = !repository;
  $("detail-idle").hidden = Boolean(repository);
  $("detail-idle").textContent = repositories.length ? "Choose a repository" : "";
  document.title = repository ? `${repositoryName(repository)} · Releases · GitHub Scheduler` : "Releases · GitHub Scheduler";
  if (!repository) return;
  const v = view();
  const error = read.get(repository)?.error;

  show($("d-back"), [repository], () => [button("Back to releases", "arrow-left", async () => choose(null), "quiet back")]);
  show($("d-head"), [repository, v?.htmlUrl, v?.defaultBranch], () => {
    const title = el("div");
    title.append(el("h2", repositoryName(repository)), el("span", `${repositoryOwner(repository)}${v ? ` · ${v.defaultBranch}` : ""}`, "sub"));
    const toolbar = el("div", undefined, "toolbar");
    if (v) toolbar.append(githubLink(v.htmlUrl));
    toolbar.append(
      button(
        "Remove from Releases",
        "trash-2",
        async () => {
          if (!confirm(`Remove ${repository} from Releases? Its tags and releases on GitHub stay.`)) return;
          ({ repositories } = await api("DELETE", `/api/release-repositories?${new URLSearchParams({ repository })}`));
          choose(null);
        },
        "danger",
      ),
    );
    return [title, toolbar];
  });

  show($("d-hero"), [repository, v?.latest, v?.unreleased, v?.defaultBranch, error], () => {
    if (!v && error) return [el("p", error, "error")];
    if (!v) {
      const big = el("div", undefined, "big");
      big.ariaBusy = "true";
      big.append(bone("w1"));
      return [el("h3", "Latest release"), big, bone("w2")];
    }
    const big = el("div", undefined, v.latest ? "big" : "big off");
    big.append(v.latest ? link(v.latest.url, v.latest.tag) : "None yet");
    const sub = !v.latest ? `Nothing has been released from ${v.defaultBranch}.` : v.unreleased ? `${plural(v.unreleased, "commit")} on ${v.defaultBranch} since` : `${v.defaultBranch} is released`;
    return [el("h3", "Latest release"), big, el("span", sub, "sub"), ...(error ? [el("p", error, "error small")] : [])];
  });

  show($("d-commits"), [repository, v?.commits, v?.unreleased, v?.compareUrl, v?.latest, v?.head], () => {
    if (!v) return [...block("Unreleased").children, skeletonRows()];
    const rows = el("ol", undefined, "rows");
    // With no release yet there is nothing to compare with, so the head stands for what a first release would hold.
    const commits = v.latest ? v.commits : [{ ...v.head, author: null }];
    rows.append(
      ...commits.map((/** @type {any} */ c) => {
        const li = el("li");
        const aside = el("span");
        aside.append(c.url ? link(c.url, c.sha.slice(0, 7)) : el("code", c.sha.slice(0, 7)), ...(c.committedAt ? [" · ", relativeEl(c.committedAt)] : []));
        li.append(el("span", c.message, "label"), aside);
        return li;
      }),
    );
    const more = v.unreleased - v.commits.length;
    const aside = v.latest && v.unreleased ? link(v.compareUrl, "Compare on GitHub") : undefined;
    const title = v.latest ? (v.unreleased ? `Unreleased · ${v.unreleased}` : "Unreleased") : `Head of ${v.defaultBranch}`;
    return [
      ...block(title, aside).children,
      ...(commits.length ? [rows] : [el("p", `Nothing since ${v.latest.tag}`, "muted small")]),
      ...(v.latest && more > 0 && commits.length ? [el("p", `and ${plural(more, "older commit")}`, "muted small")] : []),
    ];
  });

  syncForm();

  show($("d-runs"), [repository, v?.runs, v?.latest, Date.now() < awaitRunsUntil], () => {
    if (!v) return [...block("Runs").children, skeletonList()];
    if (!v.latest) return [];
    const all = el("a", "All runs");
    all.href = `/runs?${new URLSearchParams({ repository })}`;
    const list = el("ul", undefined, "pick-list flush");
    list.append(...v.runs.map((/** @type {any} */ run) => runItem(run, repository)));
    const none = !v.latest ? "" : Date.now() < awaitRunsUntil ? `Waiting for GitHub to start ${v.latest.tag}'s runs…` : `${v.latest.tag} started no runs`;
    return [...block(v.latest ? `Runs for ${v.latest.tag}` : "Runs", all).children, ...(v.runs.length ? [list] : [el("p", none, "muted small")])];
  });
}

function skeletonRows() {
  const rows = el("ol", undefined, "rows");
  rows.ariaBusy = "true";
  rows.append(...skeletonItems(3));
  return rows;
}

function skeletonList() {
  const list = el("ul", undefined, "pick-list flush");
  list.ariaBusy = "true";
  list.append(...skeletonItems(1));
  return list;
}

function render() {
  renderList();
  renderDetail();
}

/** Read one repository's release state and show it. @param {string} repository */
async function load(repository) {
  try {
    views[repository] = await api("GET", `/api/releases?${new URLSearchParams({ repository })}`);
    read.set(repository, { at: Date.now() });
  } catch (err) {
    read.set(repository, { at: Date.now(), error: /** @type {Error} */ (err).message });
  }
  // Only listed repositories are kept, so a removed one doesn't linger.
  keep(KEPT, Object.fromEntries(repositories.filter((r) => views[r]).map((r) => [r, views[r]])));
  render();
}

/** Read the chosen repository, and any row not read lately. True while the chosen one's runs can still change, or a new tag's runs are awaited. */
async function readAll() {
  ({ repositories } = await api("GET", "/api/release-repositories"));
  if (selected && !repositories.some((r) => sameName(r, selected ?? ""))) selected = null;
  showFirst();
  render();
  const due = repositories.filter((r) => r === selected || Date.now() - (read.get(r)?.at ?? 0) > ROW_FRESH_MS);
  await Promise.all(due.map(load));
  const v = view();
  return Boolean(v && (v.runs.some((/** @type {any} */ r) => r.active) || (Date.now() < awaitRunsUntil && !v.runs.length)));
}

/** Beside the list there is room for a repository, so the first shows until one is chosen. A phone shows the list alone. */
function showFirst() {
  if (selected !== null || !repositories.length || !matchMedia("(min-width: 901px)").matches) return;
  selected = repositories[0] ?? null;
  syncUrl();
}

async function cut() {
  $("e-tag").textContent = "";
  const tag = chosenTag();
  const v = view();
  const repository = selected;
  if (!v || !tag || !repository) return;
  if (!confirm(`Tag ${v.defaultBranch} at ${v.head.sha.slice(0, 7)} (“${v.head.message}”) as ${tag} in ${repository}? This starts the repository's release workflow.`)) return;
  cutting = tag;
  syncForm();
  try {
    const { release } = await api("POST", "/api/releases", { repository, tag, sha: v.head.sha });
    notify(`Tagged ${release.tag} in ${repository}`);
    awaitRunsUntil = Date.now() + AWAIT_RUNS_MS;
    form.reset();
  } catch (err) {
    const fields = /** @type {any} */ (err).data?.fields;
    if (fields?.tag || fields?.sha) $("e-tag").textContent = fields.tag ?? fields.sha;
    else notify(/** @type {Error} */ (err).message, true);
  } finally {
    cutting = "";
    await refresh();
  }
}

const adder = formDialog("adder", ["repository"], async (dialogForm) => {
  const chosen = new FormData(dialogForm).getAll("repositories").map(String);
  for (const repository of chosen) ({ repositories } = await api("POST", "/api/release-repositories", { repository }));
  adder.close();
  if (chosen.length) notify(chosen.length === 1 ? `Added ${chosen[0]}` : `Added ${plural(chosen.length, "repository", "repositories")}`);
  if (chosen[0]) choose(repositories.find((r) => sameName(r, chosen[0] ?? "")) ?? null, true);
});

/** Offer every installed repository not on the page yet. */
function openAdder() {
  const list = $("adder-list");
  const submit = /** @type {HTMLButtonElement} */ ($("adder-submit"));
  const fill = (/** @type {string[]} */ installed) => repositoryPicker(list, installed.filter((i) => !repositories.some((r) => sameName(r, i))), []);
  const syncSubmit = () => {
    const n = list.querySelectorAll("input[name=repositories]:checked").length;
    submit.textContent = n ? `Add ${n}` : "Add";
    submit.disabled = !n;
  };
  list.onchange = syncSubmit;
  const kept = recall("repositories");
  adder.open(() => {
    if (Array.isArray(kept)) fill(kept);
    else list.replaceChildren(bone("w3"));
    syncSubmit();
  });
  // The kept list shows at once; what GitHub says now replaces it unless something is already ticked.
  void api("GET", "/api/meta").then((meta) => {
    if (meta.repositoriesError) return ($("e-repository").textContent = meta.repositoriesError), undefined;
    keep("repositories", meta.repositories);
    if (!list.querySelector("input[name=repositories]:checked")) fill(meta.repositories);
    syncSubmit();
  });
}

const first = start(following(readAll));
repositories = first.repositories;
// What the server last told anyone is newer than what this browser kept.
views = { ...views, ...first.known };
const wanted = new URLSearchParams(location.search).get("repository");
selected = repositories.find((r) => sameName(r, wanted ?? "")) ?? null;
showFirst();
render();
// Not left to the event stream's first connection, which a proxy can hold up.
void refresh();
form.addEventListener("change", syncForm);
customTag.addEventListener("input", syncForm);
customTag.addEventListener("focus", () => {
  /** @type {HTMLInputElement} */ (form.querySelector('input[value="custom"]')).checked = true;
  syncForm();
});
form.addEventListener("submit", (e) => {
  e.preventDefault();
  void cut();
});
for (const b of document.querySelectorAll("#add-repository, [data-add-repository]")) b.addEventListener("click", openAdder);
window.addEventListener("popstate", () => {
  const repository = new URLSearchParams(location.search).get("repository");
  choose(repositories.find((r) => sameName(r, repository ?? "")) ?? null);
});
