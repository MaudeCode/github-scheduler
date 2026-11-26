// @ts-check
// The parts of a detail pane.
import { el } from "./elements.js";
import { backButton } from "./split.js";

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

/**
 * The top of a detail pane: its bar (the way back to the list where one pane shows at a time, and the actions),
 * which stays on screen while the pane scrolls, and what is shown with a line about it.
 * @param {Node | string} title @param {string | (Node | string)[]} sub a string, or parts such as a badge then words @param {...HTMLElement} actions
 */
export function detailHead(title, sub, ...actions) {
  const head = el("div", undefined, "detail-head");
  const bar = el("div", undefined, "detail-bar");
  const toolbar = el("div", undefined, "toolbar");
  toolbar.append(...actions);
  bar.append(backButton(), toolbar);
  const text = el("div", undefined, "detail-title");
  const h2 = el("h2");
  h2.append(title);
  const line = el("span", undefined, "sub");
  line.append(...[sub].flat());
  text.append(h2, line);
  head.append(bar, text);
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
