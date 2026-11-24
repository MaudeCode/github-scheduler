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

/** The top of a detail pane: what is shown, a line about it, and its actions on the right. @param {string} title @param {string} sub @param {...HTMLElement} actions */
export function detailHead(title, sub, ...actions) {
  const head = el("div", undefined, "detail-head");
  const text = el("div");
  text.append(el("h2", title), el("span", sub, "sub"));
  const toolbar = el("div", undefined, "toolbar");
  toolbar.append(...actions);
  head.append(text, toolbar);
  return head;
}

/**
 * The one big thing a detail pane is about: a label, the value at hero size, and a line under it, which may hold links.
 * @param {string} label @param {Node | string} big @param {string | (Node | string)[]} sub @param {{ off?: boolean }} [options] off: the value is absent (paused, none yet)
 */
export function hero(label, big, sub, { off = false } = {}) {
  const value = el("div", undefined, off ? "big off" : "big");
  value.append(big);
  const line = el("span", undefined, "sub");
  line.append(...[sub].flat());
  return [el("h3", label), value, line];
}
