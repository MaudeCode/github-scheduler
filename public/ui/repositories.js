// @ts-check
// Choosing repositories: the grouped select and the checkbox picker.
import { api, keepAnswer, recallAnswer } from "../lib/api.js";
import { groupRepositories, repositoryName, sameName } from "../lib/format.js";
import { checkbox, el } from "./elements.js";

const REPOSITORIES = "repositories";

/** Repositories as the choices of a filter's select, under their organizations. @param {string[]} listed */
export const repositoryChoices = (listed) => groupRepositories(listed).map(({ owner, repositories }) => ({ group: owner, options: repositories.map((r) => ({ value: r, label: repositoryName(r) })) }));

/**
 * The repositories the GitHub App is installed on, for a picker. `use` is given the list kept from the last visit
 * at once, when there is one, and then the list as GitHub has it now.
 * @param {(repositories: string[]) => void} use
 */
export async function installedRepositories(use) {
  const kept = recallAnswer(REPOSITORIES);
  if (Array.isArray(kept) && kept.length) use(kept);
  const meta = await api("GET", "/api/meta");
  if (meta.repositoriesError) throw new Error(meta.repositoriesError);
  keepAnswer(REPOSITORIES, meta.repositories);
  use(meta.repositories);
}

/** One organization: a checkbox and a count for all of it, then a checkbox per repository. @param {ReturnType<typeof groupRepositories>[number]} group @param {string[]} chosen @param {string[] | null} installed */
function repositoryGroup({ owner, repositories }, chosen, installed) {
  const boxes = repositories.map((r) => {
    const box = checkbox();
    box.name = "repositories";
    box.value = r;
    box.checked = chosen.some((c) => sameName(c, r));
    const label = el("label", undefined, "check");
    label.append(box, installed && !installed.some((i) => sameName(i, r)) ? `${repositoryName(r)} (not installed)` : repositoryName(r));
    return { box, label };
  });
  const all = checkbox();
  all.setAttribute("aria-label", `All repositories in ${owner}`);
  const tally = el("span", undefined, "tally");
  const sync = () => {
    const checked = boxes.filter(({ box }) => box.checked).length;
    all.checked = checked === boxes.length;
    all.indeterminate = checked > 0 && checked < boxes.length;
    tally.textContent = `${checked} of ${boxes.length}`;
  };
  sync();
  const summary = el("summary");
  summary.append(all, owner, tally);
  const details = el("details");
  details.append(summary, ...boxes.map(({ label }) => label));
  details.addEventListener("change", (e) => {
    if (e.target === all) for (const { box } of boxes) box.checked = all.checked;
    sync();
  });
  return details;
}

/** Show the repositories whose short name matches and open the groups holding one. An empty query shows them all, with only the groups holding a selection open. @param {HTMLElement} list @param {string} query */
function filterRepositories(list, query) {
  const q = query.trim().toLowerCase();
  let found = false;
  for (const group of list.querySelectorAll("details")) {
    const boxes = /** @type {HTMLInputElement[]} */ ([...group.querySelectorAll("input[name=repositories]")]);
    let matches = false;
    for (const box of boxes) {
      const match = repositoryName(box.value).toLowerCase().includes(q);
      /** @type {HTMLElement} */ (box.parentElement).hidden = !match;
      matches ||= match;
    }
    group.hidden = !matches;
    group.open = q ? matches : boxes.some((b) => b.checked) || list.querySelectorAll("details").length === 1;
    found ||= matches;
  }
  /** @type {HTMLElement} */ (list.querySelector(".none")).hidden = found;
}

/**
 * A `.repository-list`: a filter box, then `options` as `repositories` checkboxes under their organizations, `chosen` ones checked.
 * @param {HTMLElement} list @param {string[]} options @param {string[]} chosen @param {string[] | null} [installed] marks options outside it as not installed
 */
export function repositoryPicker(list, options, chosen, installed = null) {
  if (!options.length) return list.replaceChildren(el("p", "No repositories to choose from", "field-hint"));
  const filter = el("input");
  filter.type = "search";
  filter.placeholder = "Filter repositories";
  filter.autocomplete = "off";
  filter.setAttribute("aria-label", "Filter repositories");
  filter.setAttribute("data-1p-ignore", "");
  filter.addEventListener("input", () => filterRepositories(list, filter.value));
  filter.addEventListener("keydown", (e) => {
    // Enter would submit the form around it. Escape clears the filter without closing the dialog.
    if (e.key === "Enter") e.preventDefault();
    if (e.key === "Escape" && filter.value) {
      e.preventDefault();
      filter.value = "";
      filterRepositories(list, "");
    }
  });
  list.replaceChildren(filter, ...groupRepositories(options).map((g) => repositoryGroup(g, chosen, installed)), el("p", "No matches", "field-hint none"));
  filterRepositories(list, "");
}

/** A repository's name as a link to its runs, the place to see what it is doing. @param {string} repository */
export function repositoryLink(repository) {
  const a = el("a", repository);
  a.href = `/runs?${new URLSearchParams({ repository })}`;
  a.title = `Runs in ${repository}`;
  return a;
}
