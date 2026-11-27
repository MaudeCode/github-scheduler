// @ts-check
// The list-and-detail page: which item is chosen, the URL that holds the choice, history, and what a phone shows.
// Schedules, Runs and Releases each make one of these; none of them keeps a selection of its own.
import { keep, recall } from "../lib/api.js";
import { $, button, transition } from "./elements.js";

/** Whether the detail pane sits beside the list, so something should always be showing in it. */
const wide = () => getComputedStyle(document.documentElement).getPropertyValue("--single-pane").trim() !== "1";

/** The page's split, for the parts of a pane that need it without being handed it. @type {{ back: string, choose(id: null): void } | null} */
let page = null;

/** The button that returns to the list, in the bar of a detail pane. Only shown where one pane shows at a time. */
export const backButton = () => button(page?.back ?? "Back", "arrow-left", async () => page?.choose(null), "quiet back");

/** The narrowest list, and the least room its detail keeps beside it. */
const LIST_MIN = 220;
const DETAIL_MIN = 360;

/**
 * Let the edge between the panes be dragged to resize the list. The width is kept by this browser, so each device
 * has its own; a double tap on the edge returns to the stylesheet's width.
 * @param {HTMLElement} split
 */
function resizable(split) {
  const list = /** @type {HTMLElement} */ (split.querySelector(".list-pane"));
  const grip = document.createElement("div");
  grip.className = "grip";
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-orientation", "vertical");
  grip.setAttribute("aria-label", "Resize the list");
  grip.title = "Drag to resize, double tap to reset";
  list.after(grip);
  /** @param {number | null} width */
  const set = (width) => {
    if (width === null) split.style.removeProperty("--list");
    else split.style.setProperty("--list", `${Math.round(Math.min(Math.max(width, LIST_MIN), Math.max(LIST_MIN, split.clientWidth - DETAIL_MIN)))}px`);
  };
  set(recall("list.width"));
  // A width chosen on a wide window still leaves the detail its room on a narrower one.
  addEventListener("resize", () => split.style.getPropertyValue("--list") && set(recall("list.width")));
  grip.addEventListener("pointerdown", (down) => {
    down.preventDefault();
    grip.setPointerCapture(down.pointerId);
    grip.classList.add("dragging");
    // The edge keeps its place under the finger: the list grows by as far as the pointer has moved.
    const from = list.getBoundingClientRect().width - down.clientX;
    let moved = false;
    const move = (/** @type {PointerEvent} */ e) => ((moved = true), set(from + e.clientX));
    const up = () => {
      grip.classList.remove("dragging");
      grip.removeEventListener("pointermove", move);
      // A tap that dragged nothing chose no width, so the stylesheet's stays in charge.
      if (moved) keep("list.width", list.getBoundingClientRect().width);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up, { once: true });
    grip.addEventListener("pointercancel", up, { once: true });
  });
  grip.addEventListener("dblclick", () => (keep("list.width", null), set(null)));
}

/**
 * @param {object} options
 * @param {string} options.param the URL parameter holding the choice, such as `schedule`
 * @param {string} options.back the back button's name on a phone, such as "Back to schedules"
 * @param {() => void} options.render draws the list and the detail for the current choice
 * @param {(id: string | null, fromHistory: boolean) => void} [options.changed] the choice changed (clicked, or Back and Forward): reset what belonged to the old one, start loading the new. From history the URL's other parameters may have changed too.
 * @param {() => Record<string, string>} [options.params] other parameters the page keeps in its URL
 */
export function splitPage({ param, back, render, changed, params }) {
  /** @type {string | null} */
  let selected = new URLSearchParams(location.search).get(param);

  /** Keep the URL on the choice, so a reload or shared link opens it. @param {boolean} [push] add a history entry, so Back returns to the list on a phone */
  function syncUrl(push = false) {
    const url = new URL(location.href);
    url.search = new URLSearchParams({ ...params?.(), ...(selected ? { [param]: selected } : {}) }).toString();
    if (url.href !== location.href) history[push ? "pushState" : "replaceState"](push ? { ...history.state, railDetail: true } : history.state, "", url);
  }

  /** A newly chosen item starts at its top; beside the list the detail pane scrolls on its own, and it is the same element from one item to the next. */
  const toTop = () => $("split").querySelector(".detail-pane")?.scrollTo(0, 0);

  const pane = /** @type {HTMLElement} */ ($("split").querySelector(".list-pane"));
  /** The activated row and its position before a narrow detail covered the list.
   * @type {{href: string, offset: number, scroll: number} | null} */
  let anchor = null;
  function restoreList() {
    if (!anchor || !pane.checkVisibility()) return;
    const row = Array.from(pane.querySelectorAll("a")).find(a => a.href === anchor?.href);
    pane.scrollTop = row ? pane.scrollTop + row.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.offset : anchor.scroll;
    anchor = null;
  }
  function draw() {
    $("split").classList.toggle("has-selection", selected !== null);
    render();
    if (selected === null) restoreList();
  }

  /** @param {string | number | null} id @param {boolean} [push] @param {boolean} [animate] false when the list itself is changing under an open control, such as its filter */
  function choose(id, push = false, animate = true) {
    const before = selected;
    selected = id === null ? null : String(id);
    if (selected !== before) toTop();
    changed?.(selected, false);
    syncUrl(push);
    // Into an item from the list, or back out to it, is a slide where one pane shows at a time; between items, a fade.
    if (animate) transition(draw, selected === null ? "back" : before === null ? "forward" : undefined);
    else draw();
  }

  page = { back, choose };
  resizable($("split"));

  /** The items the page last settled against, in list order. @type {(string | number)[]} */
  let listed = [];
  // A window that becomes wide with nothing chosen (a foldable opened on the list) shows the first item, as a wide one does from the start.
  let wasWide = wide();
  const resized = () => {
    const isWide = wide();
    if (isWide && !wasWide && selected === null && listed.length) choose(listed[0] ?? null, false, false);
    if (isWide && !wasWide) restoreList();
    wasWide = isWide;
  };
  addEventListener("resize", resized);
  addEventListener("scheduler-rail-ready", resized);

  window.addEventListener("popstate", () => {
    const before = selected;
    selected = new URLSearchParams(location.search).get(param);
    if (selected !== before) toTop();
    changed?.(selected, true);
    draw();
  });

  return {
    /** The chosen item's ID, as the URL spells it. */
    get selected() {
      return selected;
    },
    choose,
    syncUrl,
    /** Draw the page for the current choice. */
    render: draw,
    /**
     * Settle the choice against the items that exist: one that is gone falls back to the list, and beside the list
     * the first item shows until one is chosen. True when the choice changed. A phone shows the list alone.
     * @param {(string | number)[]} ids in list order @param {boolean} [complete] false while the list is still loading, so a choice is kept
     */
    settle(ids, complete = true) {
      const before = selected;
      listed = ids;
      if (complete && selected !== null && !ids.some((id) => String(id) === selected)) selected = null;
      if (selected === null && ids.length && wide()) selected = String(ids[0]);
      if (selected !== before) syncUrl();
      return selected !== before;
    },
    /** Make a list row's link choose its item: current when chosen, a plain link when opened in a new tab. @param {HTMLAnchorElement} a @param {string | number} id */
    link(a, id) {
      const url = new URL(location.href);
      url.search = new URLSearchParams({ ...params?.(), [param]: String(id) }).toString();
      a.href = url.pathname + url.search;
      if (String(id) === selected) a.setAttribute("aria-current", "true");
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        if (!wide()) anchor = { href: a.href, offset: a.getBoundingClientRect().top - pane.getBoundingClientRect().top, scroll: pane.scrollTop };
        choose(id, true);
      });
      return a;
    },
  };
}
