// @ts-check
// Cut a release (tag the default branch head) and follow the runs the latest tag started. GitHub holds the state; /api reads it.
import { $, api, el, factList, following, loadRepositoryChoice, notify, refresh, relativeEl, rememberRepository, runItem, start } from "./common.js";

const repositorySelect = /** @type {HTMLSelectElement} */ ($("release-repository"));
const form = /** @type {HTMLFormElement} */ ($("cut-form"));
const customTag = /** @type {HTMLInputElement} */ ($("f-tag"));
/** The last repository chosen here, so the page reopens on it. */
const REMEMBERED = "releases.repository";
/** After a cut, how long to keep reading until GitHub has started the tag's runs. */
const AWAIT_RUNS_MS = 2 * 60_000;

let repository = "";
/** What the page shows: GET /api/releases. @type {any} */
let release = null;
/** Until when a new tag's runs are awaited. */
let awaitRunsUntil = 0;

/** The tag the form would cut. */
function chosenTag() {
  const bump = new FormData(form).get("bump");
  return bump === "custom" ? customTag.value.trim() : (release?.next[String(bump)] ?? "");
}

function syncForm() {
  $("custom-field").hidden = new FormData(form).get("bump") !== "custom";
  const tag = chosenTag();
  /** @type {HTMLElement} */ ($("cut-button").querySelector("span")).textContent = tag ? `Cut ${tag}` : "Cut release";
}

/** @param {string} href @param {string} text */
function link(href, text) {
  const a = el("a", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function render() {
  $("cut").hidden = $("release-runs").hidden = !release;
  if (!release) return $("release-facts").replaceChildren();
  const { facts, fact } = factList();
  const r = release;
  fact("Latest release", [r.latest ? link(r.latest.url, r.latest.tag) : el("span", "None yet", "muted")]);
  const committed = el("span", undefined, "sub");
  if (r.head.committedAt) committed.append(relativeEl(r.head.committedAt));
  fact(`Head of ${r.defaultBranch}`, [r.head.url ? link(r.head.url, r.head.sha.slice(0, 7)) : el("code", r.head.sha.slice(0, 7)), " ", r.head.message, committed]);
  if (r.latest) fact("Unreleased", [r.compareUrl ? link(r.compareUrl, `${r.unreleased} commit${r.unreleased === 1 ? "" : "s"}`) : String(r.unreleased)]);
  $("release-facts").replaceChildren(facts);

  for (const code of form.querySelectorAll("code[data-tag]")) code.textContent = r.next[/** @type {HTMLElement} */ (code).dataset.tag ?? ""];
  $("h-cut").textContent = r.latest && r.unreleased === 0 ? `No commits since ${r.latest.tag}.` : "";
  syncForm();

  $("runs-heading").textContent = r.latest ? `Runs for ${r.latest.tag}` : "Runs";
  /** @type {HTMLAnchorElement} */ ($("all-runs")).href = `/runs?${new URLSearchParams({ repository })}`;
  $("release-run-list").replaceChildren(...r.runs.map((/** @type {any} */ run) => runItem(run, repository)));
  const empty = $("release-runs-empty");
  empty.hidden = r.runs.length > 0;
  empty.textContent = !r.latest ? "No release yet" : Date.now() < awaitRunsUntil ? `Waiting for GitHub to start ${r.latest.tag}'s runs…` : `${r.latest.tag} started no runs`;
}

/** Read the release state. True while its runs can still change, or a new tag's runs are awaited. */
async function read() {
  if (!repository) return false;
  const wanted = repository;
  const next = await api("GET", `/api/releases?${new URLSearchParams({ repository })}`);
  if (wanted !== repository) return false; // Changed while loading; that change reloads.
  release = next;
  render();
  return release.runs.some((/** @type {any} */ r) => r.active) || (Date.now() < awaitRunsUntil && !release.runs.length);
}

/** @param {string} value */
function setRepository(value) {
  repository = value;
  repositorySelect.value = value;
  release = null;
  awaitRunsUntil = 0;
  render();
  const url = new URL(location.href);
  url.search = new URLSearchParams({ repository }).toString();
  if (url.href !== location.href) history.replaceState(null, "", url);
  rememberRepository(REMEMBERED, value);
}

async function cut() {
  $("e-tag").textContent = "";
  const tag = chosenTag();
  const r = release;
  if (!r || !tag) return;
  const where = `${r.defaultBranch} at ${r.head.sha.slice(0, 7)} (“${r.head.message}”)`;
  if (!confirm(`Tag ${where} as ${tag} in ${repository}? This starts the repository's release workflow.`)) return;
  const button = /** @type {HTMLButtonElement} */ ($("cut-button"));
  button.disabled = true;
  try {
    const { release: cutRelease } = await api("POST", "/api/releases", { repository, tag, sha: r.head.sha });
    notify(`Tagged ${cutRelease.tag}. Its runs show below once GitHub starts them.`);
    awaitRunsUntil = Date.now() + AWAIT_RUNS_MS;
    form.reset();
  } catch (err) {
    const fields = /** @type {any} */ (err).data?.fields;
    if (fields?.tag || fields?.sha) $("e-tag").textContent = fields.tag ?? fields.sha;
    else notify(/** @type {Error} */ (err).message, true);
  } finally {
    button.disabled = false;
    await refresh();
  }
}

async function loadRepositories() {
  setRepository(await loadRepositoryChoice(repositorySelect, REMEMBERED));
  await refresh();
}

start(following(read));
form.addEventListener("change", syncForm);
customTag.addEventListener("input", syncForm);
form.addEventListener("submit", (e) => {
  e.preventDefault();
  void cut();
});
repositorySelect.addEventListener("change", () => {
  setRepository(repositorySelect.value);
  void refresh();
});
void loadRepositories().catch((err) => notify(err.message, true));
