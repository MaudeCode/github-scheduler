// @ts-check
// Pick lists: the rows of a list pane, and their placeholders.
import { runHref } from "../lib/format.js";
import { agoEl, bone, durationEl, el, show, svgIcon, toneDot } from "./elements.js";

const mounted = new WeakMap();

/** Reconcile membership and order without detaching unchanged nodes. The caller owns each row's contents.
 * @template {string | number} K
 * @template {HTMLElement} T
 * @param {HTMLElement} parent @param {K[]} keys @param {(key: K) => T} create
 * @returns {Map<K, T>}
 */
export function keyedList(parent, keys, create) {
  const previous = mounted.get(parent);
  const next = new Map(keys.map(key => [key, previous?.get(key) ?? create(key)]));
  const keep = new Set(next.values());
  for (const child of Array.from(parent.children)) if (!keep.has(child)) child.remove();
  let index = 0;
  for (const node of next.values()) {
    const before = parent.children.item(index++);
    if (node !== before) parent.insertBefore(node, before);
  }
  mounted.set(parent, next);
  return next;
}

/** @template {{ id: number }} T
 * @param {HTMLElement} list @param {T[]} items @param {(item: T) => unknown} signature @param {(item: T) => HTMLLIElement} build
 */
export function updateRows(list, items, signature, build) {
  const nodes = keyedList(list, items.map(item => item.id), () => el("li"));
  for (const item of items) {
    const li = nodes.get(item.id);
    if (li) show(li, signature(item), () => Array.from(build(item).childNodes));
  }
}

/** Placeholder items for a `.pick-list` or `.rows` list still loading, shaped like the real ones. @param {number} n */
export function skeletonItems(n) {
  return Array.from({ length: n }, (_, i) => {
    const li = el("li", undefined, "skeleton");
    li.ariaHidden = "true";
    li.append(el("span", undefined, "dot bone"), bone(i % 2 ? "w2 name" : "w3 name"), bone("w1 sub"), bone("w1 next"));
    return li;
  });
}

/**
 * One row of a `.pick-list`, two lines whatever it holds: a dot, the name with a short value at its end, and under
 * them where it is with a second value. Each is cut short at the end; `title` says the row in full.
 * Returns the row and its link; a split page makes the link choose the item with `split.link(a, id)`.
 * @param {object} row
 * @param {{ label: string, tone: string }} row.status the dot's tone, and what it means for screen readers and the tooltip
 * @param {string} row.name
 * @param {string} row.sub
 * @param {Node | string} [row.lead] the value at the end of the first line, such as a short time or a version
 * @param {string} [row.trail] the value at the end of the second line
 * @param {boolean} [row.off] the lead is not a live value (paused, no release)
 * @param {{ icon: string, label: string }} [row.mark] a setting in effect, as an accent icon after the name, such as an automatic patch release
 * @param {string} [row.href]
 * @param {string} [row.title] the tooltip, when there is more to say than the status
 */
export function pickItem({ status, name, sub, lead, trail = "", off = false, mark, href, title }) {
  const a = el("a");
  if (href) a.href = href;
  a.title = title ?? status.label;
  const nameEl = el("span", name, "name");
  if (mark) {
    const icon = el("span", undefined, "mark");
    icon.title = mark.label;
    const svg = svgIcon(mark.icon);
    svg.classList.add("i");
    icon.append(svg, el("span", mark.label, "sr-only"));
    nameEl.append(icon);
  }
  a.append(...toneDot(status), nameEl, el("span", sub, "sub"));
  if (lead !== undefined) {
    const strong = el("strong", undefined, off ? "lead off" : "lead");
    strong.append(lead);
    a.append(strong);
  }
  if (trail) a.append(el("span", trail, "trail"));
  const li = el("li");
  li.append(a);
  return { li, a };
}

/**
 * A run as a row of a `.pick-list`, laid out for runs: the first line is its dot, its workflow with all the room
 * there is, and how long ago it started in a few characters, or while it runs, how long it has been running, counting
 * up; the second, across the whole row, is where it ran
 * (its repository in a list across several, else its title, then its branch or tag), cut short at the end.
 * @param {any} r a run view @param {boolean} [withRepository]
 */
export function runItem(r, withRepository = false) {
  const a = el("a", undefined, "run-row");
  a.href = runHref(r.repository, r.id);
  a.title = [r.badge.label, r.title, r.branch, r.event].filter(Boolean).join(" · ");
  // Some workflows have no name of their own; the run's title, or its number, stands in.
  const where = [withRepository ? r.repository : r.title, r.branch].filter(Boolean).join(" · ") || r.event;
  a.append(...toneDot(r.badge, r.active), el("span", r.workflow || r.title || `Run ${r.id}`, "name"), r.active ? durationEl(r.createdAt, null, "ago") : agoEl(r.createdAt, "ago"), el("span", where, "sub"));
  const li = el("li");
  li.append(a);
  return { li, a };
}

/** A list still loading: placeholder rows in an `ol.rows` or a flush `ul.pick-list`. @param {"rows" | "pick-list flush"} kind @param {number} n */
export function skeletonList(kind, n) {
  const list = el(kind === "rows" ? "ol" : "ul", undefined, kind);
  list.ariaBusy = "true";
  list.append(...skeletonItems(n));
  return list;
}
