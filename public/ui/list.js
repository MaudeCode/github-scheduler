// @ts-check
// Pick lists: the rows of a list pane, and their placeholders.
import { runHref } from "../lib/format.js";
import { bone, el, relativeEl, toneDot } from "./elements.js";

/** Placeholder items for a `.pick-list` or `.rows` list still loading, shaped like the real ones. @param {number} n */
export function skeletonItems(n) {
  return Array.from({ length: n }, (_, i) => {
    const li = el("li", undefined, "skeleton");
    li.ariaHidden = "true";
    li.append(el("span", undefined, "dot bone"), bone(i % 2 ? "w2 name" : "w3 name"), bone("w1 sub"), bone("w1 next"));
    return li;
  });
}

/** One run in a `.pick-list`, opening the run view: workflow, title and event, start time and branch or tag. @param {any} r @param {string} repository @param {boolean} [current] */
export function runItem(r, repository, current = false) {
  const a = el("a");
  a.href = runHref(repository, r.id);
  if (current) a.setAttribute("aria-current", "true");
  const next = el("span", undefined, "next");
  const at = el("strong");
  at.append(relativeEl(r.createdAt));
  next.append(at, r.branch ?? "");
  a.append(...toneDot(r.badge), el("span", r.workflow ?? `Run ${r.id}`, "name"), el("span", `${r.title ?? ""} · ${r.event}`, "sub"), next);
  a.title = r.badge.label;
  const li = el("li");
  li.append(a);
  return li;
}
