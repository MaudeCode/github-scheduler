// @ts-check
// The parts of a detail pane.
import { el } from "./elements.js";

/** A titled section of a detail pane, with an optional link or action beside the title, then its content. @param {string} title @param {HTMLElement} [aside] @param {...(Node | string)} content */
export function block(title, aside, ...content) {
  const wrap = el("section", undefined, "block");
  const head = el("div", undefined, "block-head");
  head.append(el("h3", title));
  if (aside) head.append(aside);
  wrap.append(head, ...content);
  return wrap;
}

/** A `dl.facts` and a function adding one term to it. */
export function factList() {
  const facts = el("dl", undefined, "facts");
  /** @param {string} term @param {(Node | string)[]} value @param {string} [className] */
  const fact = (term, value, className = "") => {
    const d = el("div", undefined, className);
    const dd = el("dd");
    dd.append(...value);
    d.append(el("dt", term), dd);
    facts.append(d);
  };
  return { facts, fact };
}
