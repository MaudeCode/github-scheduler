// @ts-check
// The repositories the operator added, each with its latest release and what is unreleased. The chosen one shows
// its unreleased commits, cuts a release from the default branch head (tag last, from any of them) and follows its runs. A repository releases by
// tag (the page creates the tag, which starts its workflow) or tag last (the page starts its release workflow, which
// tags when it succeeds, and a failed version is offered again).
import { showChecked, staleMark } from "./ui/checked.js";
import { confirmAction } from "./ui/confirm.js";
import { listFilters } from "./ui/filters.js";
import { splitPage } from "./ui/split.js";
import { block, detailHead, factList, hero } from "./ui/detail.js";
import { api, following, keepAnswer, newer, paintKept, recallAnswer, refresh, start } from "./lib/api.js";
import { pageTitle, plural, repositoryName, repositoryOwner, runHref, sameName } from "./lib/format.js";
import { formDialog } from "./ui/dialog.js";
import { $, badge, bone, button, el, externalLink, githubLink, relativeEl, show, showCount } from "./ui/elements.js";
import { keyedList, pickItem, runItem, skeletonList } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { repositoryPicker } from "./ui/repositories.js";

const form = /** @type {HTMLFormElement} */ ($("cut-form"));
const customTag = /** @type {HTMLInputElement} */ ($("f-tag"));
const cutButton = /** @type {HTMLButtonElement} */ ($("cut-button"));
const retry = /** @type {HTMLInputElement} */ (form.querySelector('input[value="retry"]'));
/** The failed version Retry was last made the choice for. */
let offeredRetry = "";
/** Whether the person has chosen a version themselves since the form was last reset. Until then the suggested bump is the choice. */
let chosen = false;
const BUMPS = /** @type {Record<string, string>} */ ({ patch: "Patch", minor: "Minor", major: "Major" });
/** Each repository's last answer, so the next visit paints at once. */
const KEPT = "releases.views";
/** After a cut, how long to keep reading until GitHub has started the tag's runs. */
const AWAIT_RUNS_MS = 2 * 60_000;
/** Rows other than the chosen one are read again at most this often. */
const ROW_FRESH_MS = 60_000;

/** The repositories on the page. @type {string[]} */
let repositories = [];
let inventoryAt = 0;
/** Whether the server could not even say which repositories are on the page, so none of them is being read. */
let unanswered = false;
/** GET /api/releases per repository; ones kept from the last visit until this visit has read them. @type {Record<string, any>} */
let views = recallAnswer(KEPT) ?? {};
/** When this visit read each repository, or why it couldn't. @type {Map<string, { at: number, error?: string }>} */
const read = new Map();
/** Only the most recent request for a still-listed repository may commit. @type {Map<string, symbol>} */
const loading = new Map();
/** The tag just cut, whose runs are awaited until `until`, and the tag being cut right now. */
/** `after` is the failed attempt a retry replaces: still seeing that run is not the new one arriving. */
let awaited = { tag: "", rebuild: false, until: 0, after: /** @type {number | null} */ (null) };
let cutting = "";
/**
 * The version just submitted for public testing, whose run is awaited until `until` as a cut's runs are. `after`
 * is the previous run it replaces: still seeing that run is not the new one arriving.
 */
let promoted = { repository: "", tag: "", until: 0, after: /** @type {number | null} */ (null) };
/** @typedef {"staging" | "production"} Environment */
/** The commit just sent to each environment, whose run is awaited in the same way. @type {Record<Environment, typeof promoted>} */
const deploying = { staging: { ...promoted }, production: { ...promoted } };
/** Whether GitHub has yet to list the run a start on the chosen repository waits for. @param {typeof promoted} start @param {number | undefined} run the newest run shown */
const pending = (start, run) => Date.now() < start.until && start.repository === split.selected && (run ?? null) === start.after;
/** The commit on its way to an environment without a run to show yet. @param {any} v @param {Environment} environment */
const awaitingDeployment = (v, environment) => (pending(deploying[environment], v?.deployment?.[environment].latestRun?.id) ? deploying[environment].tag : "");
/** Whether a deployment to an environment is on its way. @param {any} v @param {Environment} environment */
const deploymentActive = (v, environment) => Boolean(v?.deployment?.[environment].latestRun?.active || awaitingDeployment(v, environment));
/** The version eligible for public testing. @param {any} v */
const publicTag = (v) => v?.rebuild?.publicTag ?? v?.latest?.tag;
/** The promotion run the view shows for the latest release, if any. @param {any} v */
const promotion = (v) => v?.public?.runs.find((/** @type {any} */ p) => p.tag === publicTag(v)) ?? null;
/** Whether the submission is still waiting for GitHub to list its run. @param {any} v */
const awaitingPromotion = (v) => promoted.tag === publicTag(v) && pending(promoted, promotion(v)?.run.id);
/**
 * Whether the page is still waiting on the tag it cut: GitHub can take a moment to list a new tag and to start its
 * runs, and until both show, the view is still the release before it, whose finished runs must not end the wait.
 * @param {any} v
 */
const awaiting = (v) => Date.now() < awaited.until && (awaited.rebuild
  ? (v?.rebuild?.run?.id ?? null) === awaited.after
  : (v?.attempt?.tag !== awaited.tag || v.attempt.run.id === awaited.after) && (v?.latest?.tag !== awaited.tag || !v.runs.length));

/** How a repository's release stands: a tag-last attempt running or failed, else its latest release run. @param {any} v */
const releaseStatus = (v) => v?.attempt?.badge ?? v?.runs[0]?.badge;
/** The version a failed tag-last attempt left, which the form offers again. @param {any} v */
const failedTag = (v) => (v?.attempt?.state === "failed" ? v.attempt.tag : "");

/** What the Status filter's choices mean for a repository's release state. @type {Record<string, (v: any) => boolean>} */
const STATUSES = {
  unreleased: (v) => Boolean(v?.latest && v.unreleased),
  failing: (v) => releaseStatus(v)?.tone === "error",
  none: (v) => Boolean(v && !v.latest),
};

const filters = listFilters({
  name: "release",
  label: "Filter repositories",
  mount: $("release-filter-mount"),
  fields: [
    {
      key: "status",
      label: "Status",
      kind: "select",
      any: "Any status",
      options: [
        { value: "unreleased", label: "Has unreleased commits" },
        { value: "failing", label: "Last release failed" },
        { value: "none", label: "No release yet" },
      ],
    },
    {
      key: "patch",
      label: "Automatic patch",
      kind: "select",
      any: "On or off",
      options: [
        { value: "on", label: "On" },
        { value: "off", label: "Off" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Repository or organization" },
  ],
  sync: () => split.syncUrl(),
  onChange: () => {
    settle();
    split.render();
  },
});

/** Keep the choice among what is shown. A status or automatic patch can only be judged once a repository has been read, so until then a choice is kept. */
const settle = () => split.settle(shown(), (!filters.values.status && !filters.values.patch) || repositories.every((r) => views[r]));

/** Whether a repository's automatic patch release is as the filter asks. @param {any} v */
const patchMatches = (v) => !filters.values.patch || Boolean(v && (filters.values.patch === "on") === Boolean(v.patch));

/** The listed repositories with the chosen status and automatic patch whose name contains the search text. */
const shown = () => repositories.filter((r) => (!filters.values.status || STATUSES[filters.values.status]?.(views[r])) && patchMatches(views[r]) && filters.matches(r));

const split = splitPage({
  param: "repository",
  params: () => filters.params(),
  back: "Back to releases",
  render,
  changed() {
    resetSelection();
    void refresh();
  },
});

function resetSelection() {
  awaited = { tag: "", rebuild: false, until: 0, after: null };
  offeredRetry = "";
  resetForm();
  $("e-tag").textContent = "";
}

const view = () => (split.selected ? views[split.selected] : null);
/** Only what this visit has read is cut from: a kept answer may name an old head. */
const fresh = () => Boolean(split.selected && read.has(split.selected) && !read.get(split.selected)?.error && view());

/** The tag each choice would cut: the next versions, and the failed one to retry. @param {any} v @returns {Record<string, string>} */
const choices = (v) => ({ ...v?.next, retry: failedTag(v) });

/** The tag the form would cut. */
function chosenTag() {
  const bump = new FormData(form).get("bump");
  return bump === "custom" ? customTag.value.trim() : (choices(view())[String(bump)] ?? "");
}

/** Back to no choice of the person's, so the suggestion is made the choice again. */
function resetForm() {
  form.reset();
  chosen = false;
}

function syncForm() {
  const v = view();
  // Retry comes first and is the default while there is a failed version; otherwise Patch is.
  /** @type {HTMLElement} */ (retry.parentElement).hidden = !failedTag(v);
  // The failed version is offered once, as Retry, not again as the bump that happens to equal it.
  for (const bump of ["patch", "minor", "major"]) {
    const choice = /** @type {HTMLElement} */ (form.querySelector(`input[value="${bump}"]`)?.parentElement);
    choice.hidden = Boolean(failedTag(v)) && v.next[bump] === failedTag(v);
  }
  if (v && !failedTag(v) && retry.checked) /** @type {HTMLInputElement} */ (form.querySelector('input[value="patch"]')).checked = true;
  // A version that has just failed, here or while being followed, becomes the choice once. After that the choice is
  // the person's, and a refresh leaves it alone.
  if (failedTag(v) && failedTag(v) !== offeredRetry) retry.checked = true;
  if (v) offeredRetry = failedTag(v);
  // The bump the commits call for is the choice until the person makes one, unless a failed version is waiting. A
  // refresh that changes the suggestion changes the line under the choices, never a choice the person made.
  const suggested = failedTag(v) ? null : v?.suggested;
  if (suggested?.bump && !chosen) /** @type {HTMLInputElement} */ (form.querySelector(`input[value="${suggested.bump}"]`)).checked = true;
  $("h-suggested").textContent = suggested ? (suggested.bump ? `${BUMPS[suggested.bump]} suggested · ${suggested.reason}` : suggested.reason) : failedTag(v) ? `Retry suggested · ${v.attempt.badge.label}` : "";
  for (const code of form.querySelectorAll("code[data-tag]")) code.textContent = choices(v)[/** @type {HTMLElement} */ (code).dataset.tag ?? ""] ?? "";
  const tag = chosenTag();
  /** @type {HTMLElement} */ (cutButton.querySelector("span")).textContent = cutting ? `Cutting ${cutting}…` : tag ? `Cut ${tag}` : "Cut release";
  cutButton.disabled = Boolean(cutting) || !fresh() || !tag;
  const at = v && `${v.defaultBranch} at ${v.head.sha.slice(0, 7)}`;
  $("h-cut").textContent = !v ? "" : v.mode === "dispatch" ? `Starts the release workflow on ${at}` : `Tags ${at} and starts the release workflow`;
}

/** How old the chosen repository's view is, in the pane's bar. Kept when the bar is redrawn. */
const checked = el("span", undefined, "checked");

/** Mounted release rows, keyed by canonical repository name. @type {Map<string, HTMLLIElement>} */
let rows = new Map();

/** Redraw a row only when its visible fields or link change. @param {string} r */
function renderRow(r) {
  const row = rows.get(r);
  if (!row) return;
  const v = views[r];
  const error = read.get(r)?.error;
  const status = releaseStatus(v) ?? { label: error ?? "", tone: error && !v ? "error" : "neutral" };
  show(row, [status, Boolean(v), v?.latest?.tag, v?.unreleased, v?.attempt?.badge.label, v?.patch?.afterDays, v && error, error && v?.checkedAt, split.selected === r, filters.params()], () => {
    const { a } = pickItem({
      status,
      name: repositoryName(r),
      sub: repositoryOwner(r),
      lead: v ? [...(error ? [staleMark(error, v.checkedAt)] : []), v.latest?.tag ?? "No release"] : error ? "Unavailable" : bone("w2"),
      trail: v?.attempt?.badge.label ?? (v?.latest ? (v.unreleased ? `${v.unreleased} unreleased` : "Up to date") : ""),
      off: Boolean(v && !v.latest),
      mark: v?.patch ? { icon: "calendar-sync", label: `Automatic patch after ${plural(v.patch.afterDays, "day")}` } : undefined,
    });
    split.link(a, r);
    return [a];
  });
}

function renderList() {
  $("releases-empty").hidden = repositories.length > 0;
  showCount("releases-count", repositories.length);
  const listed = shown();
  $("releases-none").hidden = !repositories.length || listed.length > 0;
  rows = keyedList($("release-list"), listed, () => el("li"));
  listed.forEach(renderRow);
}

function renderDetail() {
  const repository = split.selected;
  $("detail").className = repository ? "detail-pane" : "detail-pane idle";
  $("release").hidden = !repository;
  $("detail-idle").hidden = Boolean(repository);
  $("detail-idle").textContent = repositories.length ? "Choose a repository" : "";
  document.title = repository ? pageTitle(repositoryName(repository), "Releases") : pageTitle("Releases");
  if (!repository) return;
  const v = view();
  const error = read.get(repository)?.error;

  show($("d-head"), [repository, v?.htmlUrl, v?.defaultBranch, Boolean(v), v?.patch?.afterDays], () => {
    // Its days are only known once the repository is read, so until then there is nothing to edit.
    const patch = button(v?.patch ? `Automatic patch after ${plural(v.patch.afterDays, "day")}` : "Automatic patch release", "calendar-sync", async () => openPatcher(repository), v?.patch ? "active" : "");
    patch.disabled = !v;
    const remove = button(
      "Remove from Releases",
      "trash-2",
      async () => {
        if (!(await confirmAction({ title: `Remove ${repositoryName(repository)}?`, body: `${repository} leaves this page. Its tags and releases on GitHub stay as they are.`, action: "Remove", danger: true }))) return;
        ({ repositories } = await api("DELETE", `/api/release-repositories?${new URLSearchParams({ repository })}`));
        split.choose(null);
      },
      "danger",
    );
    return [...detailHead(repositoryName(repository), `${repositoryOwner(repository)}${v ? ` · ${v.defaultBranch}` : ""}`, checked, ...(v ? [githubLink(v.htmlUrl)] : []), patch, remove).children];
  });
  showChecked(checked, v?.checkedAt, !unanswered && !read.has(repository));

  show($("d-hero"), [repository, v?.latest, v?.unreleased, v?.defaultBranch, error], () => {
    if (!v && error) return [el("p", error, "error")];
    if (!v) return hero("Latest release", bone("w1"), [bone("w3")]);
    const since = v.unreleased ? `${plural(v.unreleased, "commit")} on ${v.defaultBranch} since` : `${v.defaultBranch} is released`;
    const sub = !v.latest ? `Nothing has been released from ${v.defaultBranch}` : v.latest.releasedAt ? [relativeEl(v.latest.releasedAt), ` · ${since}`] : since;
    return [...hero("Latest release", v.latest ? externalLink(v.latest.url, v.latest.tag) : "None yet", sub, { off: !v.latest }), ...(error ? [el("p", error, "error small")] : [])];
  });

  show($("d-facts"), [repository, Boolean(v), error, releaseStatus(v), v?.attempt?.run.id ?? v?.runs[0]?.id, v?.patch, v?.next?.patch, v?.head, v?.defaultBranch, v?.public, v?.rebuild, fresh(), awaiting(v), awaitingPromotion(v)], () => {
    if (!v && error) return [];
    const { facts, fact } = factList();
    if (!v) {
      facts.ariaBusy = "true";
      for (const term of ["Release run", "Automatic patch", "Head"]) fact(term, [bone("w2")]);
      return [facts];
    }
    // How the latest release went, or a tag-last version on its way or failed; the badge opens that run.
    const run = v.attempt?.run ?? v.runs[0];
    /** @param {any} item */
    const runLink = (item, status = item.badge) => {
      const link = el("a");
      link.href = runHref(repository, item.id);
      link.append(badge(status));
      return link;
    };
    fact("Release run", [run ? runLink(run, releaseStatus(v)) : "—"]);
    const patch = !v.patch ? "Off" : v.patch.dueAt ? [el("code", v.next.patch), " ", relativeEl(v.patch.dueAt, true)] : `After ${plural(v.patch.afterDays, "day")}, from the first release`;
    fact("Automatic patch", [patch].flat(), v.patch ? "" : "muted");
    if (v.rebuild && v.latest) {
      const parts = /** @type {(Node | string)[]} */ ([el("code", v.rebuild.tag)]);
      const build = v.rebuild.run;
      if (build) parts.push(" ", runLink(build));
      if (v.rebuild.available && !awaiting(v)) {
        const publish = button("Publish new build", "refresh-cw", () => cut(undefined, true), "quiet");
        publish.disabled = !fresh();
        parts.push(" ", publish);
      }
      fact("TestFlight build", parts);
    }
    if (v.public && v.latest) {
      // GitHub reports submission runs. Only Apple knows whether external testers have access.
      const tag = publicTag(v);
      const submission = promotion(v);
      if (awaitingPromotion(v)) {
        fact("Submission run", [`Waiting for GitHub to start ${tag}…`], "muted");
      } else {
        if (submission) fact("Submission run", [el("code", tag), " ", runLink(submission.run)]);
        if (!submission?.run.active && !v.rebuild?.run?.active && !awaiting(v)) {
          const submit = button(`${submission ? "Resubmit" : "Submit"} ${tag} for review`, null, () => makePublic(repository, tag), "submit-build");
          submit.disabled = !fresh();
          fact("Public testing", [submit]);
        }
      }
    }
    fact(`Head of ${v.defaultBranch}`, [v.head.url ? externalLink(v.head.url, v.head.sha.slice(0, 7)) : el("code", v.head.sha.slice(0, 7)), ...(v.head.committedAt ? [" · ", relativeEl(v.head.committedAt)] : [])]);
    return [facts];
  });

  const deployment = v?.deployment;
  $("d-deployment").hidden = !deployment;
  const waits = deployment && [awaitingDeployment(v, "staging"), awaitingDeployment(v, "production")];
  show($("d-deployment"), [repository, deployment, v?.head.sha, v?.htmlUrl, waits, fresh()], () => {
    if (!deployment) return [];
    const { facts, fact } = factList();
    const list = el("ul", undefined, "pick-list flush");
    for (const environment of /** @type {Environment[]} */ (["staging", "production"])) {
      const { workflow, deployedSha, latestRun, badge: status } = deployment[environment];
      const waiting = awaitingDeployment(v, environment);
      const parts = /** @type {(Node | string)[]} */ ([deployedSha ? externalLink(`${v.htmlUrl}/commit/${deployedSha}`, deployedSha.slice(0, 7)) : "—"]);
      parts.push(waiting ? el("span", `Waiting for GitHub to start ${waiting.slice(0, 7)}…`, "muted") : badge(status));
      const sha = environment === "staging" ? v.head.sha : deployment.staging.deployedSha;
      if (environment === "staging" ? workflow && !deploymentActive(v, environment) : deployment.canPromote && !waiting) {
        const start = environment === "staging" ? button("Deploy staging", "rocket", () => deploy(environment, sha), "quiet") : button(`Promote ${sha.slice(0, 7)}`, null, () => deploy(environment, sha));
        start.disabled = !fresh();
        parts.push(start);
      } else if (environment === "production" && deployment.promoteBlocked && !waiting) parts.push(el("span", deployment.promoteBlocked.reason, "muted"));
      fact(environment === "staging" ? "Staging" : "Production", parts);
      if (latestRun) list.append(runItem(latestRun).li);
    }
    return [...block("Deployment").children, facts, ...(list.childElementCount ? [list] : [])];
  });

  show($("d-commits"), [repository, v?.commits, v?.unreleased, v?.compareUrl, v?.latest, v?.head, v?.mode, cutting, fresh()], () => {
    if (!v) return [...block("Unreleased").children, skeletonList("rows", 3)];
    const rows = el("ol", undefined, "rows");
    // With no release yet there is nothing to compare with, so the head stands for what a first release would hold.
    const commits = v.latest ? v.commits : [{ ...v.head, author: null }];
    rows.append(
      ...commits.map((/** @type {any} */ c) => {
        const li = el("li");
        const aside = el("span");
        aside.append(c.url ? externalLink(c.url, c.sha.slice(0, 7)) : el("code", c.sha.slice(0, 7)), ...(c.committedAt ? [" · ", relativeEl(c.committedAt)] : []));
        // Tag last, a release stays on the commit it was started for, so any unreleased commit can be the one.
        if (v.mode === "dispatch") {
          const release = button(`Release ${c.sha.slice(0, 7)}`, "tag", () => cut(c), "quiet");
          // Like the main button: nothing is released from a view this visit has not had from the server.
          release.disabled = Boolean(cutting) || !fresh();
          aside.append(release);
        }
        li.append(el("span", c.message, "label"), aside);
        return li;
      }),
    );
    const more = v.unreleased - v.commits.length;
    const aside = v.latest && v.unreleased ? externalLink(v.compareUrl, "Compare on GitHub") : undefined;
    const title = v.latest ? (v.unreleased ? `Unreleased · ${v.unreleased}` : "Unreleased") : `Head of ${v.defaultBranch}`;
    return [
      ...block(title, aside).children,
      ...(commits.length ? [rows] : [el("p", v.unreleased ? "Too many commits to list here." : `Nothing since ${v.latest.tag}`, "muted small")]),
      ...(v.latest && more > 0 && commits.length ? [el("p", `and ${plural(more, "older commit")}`, "muted small")] : []),
    ];
  });

  syncForm();

  show($("d-runs"), [repository, v?.runs, v?.latest, v?.attempt, awaiting(v)], () => {
    if (!v) return [...block("Runs").children, skeletonList("pick-list flush", 1)];
    // While the tag just cut is awaited, the release before it is not what was asked about. A tag-last version
    // running or failed comes before the latest release.
    const waiting = awaiting(v);
    const attempt = waiting ? null : v.attempt;
    const tag = waiting ? awaited.tag : (attempt?.tag ?? v.latest?.tag);
    if (!tag) return [];
    const all = el("a", "All runs");
    all.href = `/runs?${new URLSearchParams({ repository })}`;
    const runs = attempt ? [attempt.run] : waiting ? [] : v.runs;
    const list = el("ul", undefined, "pick-list flush");
    list.append(...runs.map((/** @type {any} */ run) => runItem(run).li));
    const note = waiting ? `Waiting for GitHub to start ${tag}'s runs…` : runs.length ? "" : `${tag} started no runs`;
    return [...block(attempt ? attempt.badge.label : `Runs for ${tag}`, all).children, note ? el("p", note, "muted small") : list];
  });
}

function render() {
  renderList();
  renderDetail();
}

/** Whether something in a release view is still on its way. @param {any} v */
function moving(v) {
  if (!v) return false;
  const releasing = v.rebuild?.run?.active || v.runs.some((/** @type {any} */ r) => r.active) || v.attempt?.state === "running" || awaiting(v);
  return Boolean(releasing || v.deployment?.promoteBlocked?.ci === "running" || promotion(v)?.run.active || awaitingPromotion(v) || deploymentActive(v, "staging") || deploymentActive(v, "production"));
}

/** Read one repository's release state and show it. @param {string} repository @param {boolean} [asked] As in `readAll`. */
async function load(repository, asked) {
  const request = Symbol();
  loading.set(repository, request);
  const current = () => loading.get(repository) === request && repositories.includes(repository);
  try {
    const query = new URLSearchParams({ repository });
    if (asked) query.set("fresh", "1");
    const result = await api("GET", `/api/releases?${query}`);
    if (!current()) return;
    views[repository] = result;
    read.set(repository, { at: Date.now() });
  } catch (err) {
    if (!current()) return;
    read.set(repository, { at: Date.now(), error: /** @type {Error} */ (err).message });
  } finally {
    if (loading.get(repository) === request) loading.delete(repository);
  }
  if (filters.values.status || filters.values.patch) renderList();
  else renderRow(repository);
  if (repository === split.selected) renderDetail();
}

/** Read every repository; after a named change or for a poll, only the chosen one and the rows that need it. True while the chosen one's runs can still change, or a new tag's runs are awaited.
 * @param {import("./lib/api.js").Change[]} [changes]
 * @param {boolean} [asked] A person asked for this: have the server read GitHub rather than answer with what it saved. */
async function readAll(changes, asked) {
  const previous = split.selected;
  const poll = changes?.every((c) => c.resource === "poll");
  if (!changes || changes.some((c) => c.resource === "releases") || (poll && Date.now() - inventoryAt >= ROW_FRESH_MS)) {
    try {
      ({ repositories } = await api("GET", "/api/release-repositories"));
      unanswered = false;
    } catch (err) {
      unanswered = true;
      renderDetail();
      throw err;
    }
    inventoryAt = Date.now();
    const listed = new Set(repositories);
    for (const r of [...Object.keys(views), ...loading.keys(), ...read.keys()]) {
      if (listed.has(r)) continue;
      delete views[r];
      loading.delete(r);
      read.delete(r);
    }
    if (settle()) resetSelection();
    split.render();
  }
  const due = repositories.filter((r) => {
    // A full read leaves no row out, so what it saw can stand for any of them. The server answers for those with nothing new from what it saved.
    if (!changes || (r === split.selected && r !== previous)) return true;
    // A targeted invalidation supersedes the normal row lifetime, including in list-only mode.
    if (changes.some((c) => c.repository && sameName(c.repository, r))) return true;
    if (!changes.some((c) => !c.repository)) return false;
    return r === split.selected || Boolean(read.get(r)?.error) || Date.now() - (read.get(r)?.at ?? 0) >= ROW_FRESH_MS;
  });
  // What a person asks to have read again is what they are looking at: the chosen repository, else the list.
  await Promise.all(due.map((r) => load(r, asked && (!split.selected || r === split.selected))));
  if (settle()) {
    resetSelection();
    split.render();
    if (split.selected && !due.includes(split.selected)) await load(split.selected, asked);
  }
  // Publish one complete snapshot, including when the last repository was removed.
  keepAnswer(KEPT, Object.fromEntries(repositories.filter((r) => views[r]).map((r) => [r, views[r]])));
  return moving(view());
}

/** Cut the chosen version at `at`, one of the unreleased commits; the head when none is given. @param {any} [at] */
async function cut(at, rebuild = false) {
  $("e-tag").textContent = "";
  const v = view();
  const tag = rebuild ? v?.rebuild?.tag : chosenTag();
  const repository = split.selected;
  if (!v || !repository || cutting || !fresh()) return;
  if (!tag) {
    $("e-tag").textContent = "Choose a version";
    return;
  }
  at ??= v.head;
  const commit = el("span");
  commit.append(el("code", at.sha.slice(0, 7)), ` on ${v.defaultBranch}`, el("span", at.message, "sub"));
  const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Commit", [commit]]]);
  const dispatch = v.mode === "dispatch";
  const body = rebuild ? "Uploads a new TestFlight build and updates the release notes. The tag stays in place. Public testing is separate." : dispatch ? "Starts the release workflow. The tag is created when it succeeds." : "Starts the release workflow. The tag can't be moved afterwards.";
  const action = rebuild ? "Publish new build" : `Cut ${tag}`;
  if (!(await confirmAction({ title: rebuild ? `Publish another build of ${tag}?` : `${action}?`, facts, body, action }))) return;
  cutting = tag;
  syncForm();
  try {
    const { release } = await api("POST", rebuild ? "/api/releases/rebuild" : "/api/releases", { repository, tag, sha: at.sha });
    notify(rebuild ? `Started a new TestFlight build of ${tag} in ${repository}` : dispatch ? `Started the release of ${release.tag} in ${repository}` : `Tagged ${release.tag} in ${repository}`);
    awaited = { tag: release.tag, rebuild, until: Date.now() + AWAIT_RUNS_MS, after: rebuild ? (v.rebuild.run?.id ?? null) : v.attempt?.tag === release.tag ? v.attempt.run.id : null };
    resetForm();
  } catch (err) {
    const fields = /** @type {any} */ (err).data?.fields;
    if (fields?.tag || fields?.sha) $("e-tag").textContent = fields.tag ?? fields.sha;
    else notify(/** @type {Error} */ (err).message, true);
  } finally {
    cutting = "";
    await refresh();
  }
}

/** Submit a shipped TestFlight build for review by starting the repository's TestFlight Public workflow. @param {string} repository @param {string} tag */
async function makePublic(repository, tag) {
  const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Version", [el("code", tag)]]]);
  const body = "The workflow adds the existing TestFlight build to the external group and requests Apple’s review. Check App Store Connect for approval.";
  if (!(await confirmAction({ title: `Submit ${tag} for Beta App Review?`, facts, body, action: "Submit for review" }))) return;
  const after = publicTag(views[repository]) === tag ? (promotion(views[repository])?.run.id ?? null) : null;
  try {
    await api("POST", "/api/releases/public", { repository, tag });
    notify(`Started the TestFlight submission workflow for ${repository} ${tag}`);
    promoted = { repository, tag, until: Date.now() + AWAIT_RUNS_MS, after };
  } finally {
    await refresh();
  }
}

/** Start the chosen repository's deployment of a commit: its head to staging, or what staging runs to production. @param {Environment} environment @param {string} sha */
async function deploy(environment, sha) {
  const v = view();
  const repository = split.selected;
  if (!v || !repository) return;
  const short = sha.slice(0, 7);
  const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Commit", [el("code", sha)]]]);
  const staging = environment === "staging";
  const body = staging ? "Starts the staging deployment workflow." : "Starts the production deployment workflow. Production changes when it succeeds.";
  if (!(await confirmAction({ title: staging ? `Deploy ${short} to staging?` : `Promote ${short} to production?`, facts, body, action: staging ? "Deploy" : `Promote ${short}` }))) return;
  const after = v.deployment[environment].latestRun?.id ?? null;
  try {
    const { deployment } = await api("POST", `/api/releases/${staging ? "staging" : "promote"}`, { repository, sha });
    notify(staging ? `Started deploying ${short} of ${repository} to staging` : `Started promoting ${short} of ${repository} to production`);
    // A run already shown, such as one started elsewhere meanwhile, is not waited for.
    if (deployment.run?.id !== after) deploying[environment] = { repository, tag: sha, until: Date.now() + AWAIT_RUNS_MS, after };
  } finally {
    await refresh();
  }
}

const adder = formDialog("adder", ["repository"], async (dialogForm) => {
  const chosen = new FormData(dialogForm).getAll("repositories").map(String);
  for (const repository of chosen) ({ repositories } = await api("POST", "/api/release-repositories", { repository }));
  adder.close();
  if (chosen.length) notify(chosen.length === 1 ? `Added ${chosen[0]}` : `Added ${plural(chosen.length, "repository", "repositories")}`);
  if (chosen[0]) split.choose(repositories.find((r) => sameName(r, chosen[0] ?? "")) ?? null, true);
});

const patchDays = /** @type {HTMLInputElement} */ ($("f-patch-days"));
/** The repository the automatic patch dialog is for. */
let patching = "";
const patcher = formDialog("patcher", ["patchAfterDays"], async () => {
  const days = patchDays.value.trim();
  await api("PUT", `/api/release-repositories?${new URLSearchParams({ repository: patching })}`, { patchAfterDays: days ? Number(days) : null });
  patcher.close();
  notify(days ? `${patching} gets a patch release after ${plural(Number(days), "day")} without one` : `Turned off automatic patch releases for ${patching}`);
  await refresh([{ resource: "releases", repository: patching }]);
});

/** Edit the days a repository may go without a release. @param {string} repository */
function openPatcher(repository) {
  patching = repository;
  patcher.open(() => {
    patchDays.value = views[repository]?.patch?.afterDays ?? "";
  });
}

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
  const kept = recallAnswer("repositories");
  adder.open(() => {
    if (Array.isArray(kept)) fill(kept);
    else list.replaceChildren(bone("w3"));
    syncSubmit();
  });
  // The kept list shows at once; what GitHub says now replaces it unless something is already ticked.
  void api("GET", "/api/meta").then((meta) => {
    if (meta.repositoriesError) return ($("e-repository").textContent = meta.repositoriesError), undefined;
    keepAnswer("repositories", meta.repositories);
    if (!list.querySelector("input[name=repositories]:checked")) fill(meta.repositories);
    syncSubmit();
  });
}

const first = start(following(readAll, () => [...read.values()].some((r) => r.error)));
repositories = first.repositories;
for (const [r, embedded] of Object.entries(first.known)) views[r] = newer(views[r], embedded);
settle();
paintKept(split.render, () => {
  views = {};
  keepAnswer(KEPT, {});
});
// Not left to the event stream's first connection, which a proxy can hold up.
void refresh();
form.addEventListener("change", (e) => {
  chosen = true;
  // Choosing Custom is choosing to type one.
  if (/** @type {HTMLInputElement} */ (e.target).value === "custom" && e.target !== customTag) customTag.focus();
  syncForm();
});
customTag.addEventListener("input", () => {
  chosen = true;
  syncForm();
});
customTag.addEventListener("focus", () => {
  chosen = true;
  /** @type {HTMLInputElement} */ (form.querySelector('input[value="custom"]')).checked = true;
  syncForm();
});
form.addEventListener("submit", (e) => {
  e.preventDefault();
  void cut();
});
for (const b of document.querySelectorAll("#add-repository, [data-add-repository]")) b.addEventListener("click", openAdder);
