// @ts-check
// Choosing repositories: the grouped select and the checkbox picker.
import { api, keepAnswer, recall, recallAnswer } from "../lib/api.js";
import { groupRepositories, repositoryName, sameName } from "../lib/format.js";
import { checkbox, el } from "./elements.js";

const REPOSITORIES = "repositories";

/**
 * Fill a repository `select`, organizations as groups, and call `pick` with the one the URL's `?repository=` names,
 * else the one last chosen on this page, else the first. The list kept from the last visit is used at once, so
 * `pick` runs before this returns; the list is then read again, and `pick` runs again only if the choice changed.
 * @param {HTMLSelectElement} select @param {string} key where the page keeps its choice @param {(repository: string) => void} pick
 * @param {{ all?: string }} [options] all: the label of a first option meaning every repository (value ""), which is then the default
 */
export async function loadRepositoryChoice(select, key, pick, { all } = {}) {
  const fill = (/** @type {string[]} */ listed) => {
    // What the select shows now wins, whether an earlier fill picked it or the person has since chosen another.
    const before = select.value;
    select.replaceChildren(
      ...(all === undefined ? [] : [new Option(all, "")]),
      ...groupRepositories(listed).map(({ owner, repositories }) => {
        const group = document.createElement("optgroup");
        group.label = owner;
        group.append(...repositories.map((r) => new Option(repositoryName(r), r)));
        return group;
      }),
    );
    if (!listed.length && all === undefined) select.replaceChildren(new Option("No repositories", ""));
    const wanted = [before, new URLSearchParams(location.search).get("repository") ?? "", recall(key) ?? ""].find((w) => w && listed.some((r) => sameName(r, w)));
    const choice = listed.find((r) => sameName(r, wanted ?? "")) ?? (all === undefined ? (listed[0] ?? "") : "");
    select.value = choice;
    if (choice !== before) pick(choice);
  };
  const kept = recallAnswer(REPOSITORIES);
  if (Array.isArray(kept) && kept.length) fill(kept);
  const meta = await api("GET", "/api/meta");
  if (meta.repositoriesError) throw new Error(meta.repositoriesError);
  keepAnswer(REPOSITORIES, meta.repositories);
  fill(meta.repositories);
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
