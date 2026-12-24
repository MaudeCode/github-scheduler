// @ts-check
// The smallest pieces every component is made of: elements, icons buttons, badges, placeholders, and updating without churn.
import { ago, duration, relative, until, when } from "../lib/format.js";
import { notify } from "./notify.js";

/** @param {string} id */
export const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {string} [text] @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** An icon from the sprite in the page. @param {string} name a symbol in icons.svg */
export function svgIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/** A link that leaves the site, in a new tab. @param {string} href @param {string} text */
export function externalLink(href, text) {
  const a = el("a", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

/** @param {{label: string, tone: string}} badge */
export const badge = (badge) => el("span", badge.label, `badge tone-${badge.tone}`);

/**
 * A small icon in a row that says something about it, with its label for screen readers and as its tooltip, which
 * `tick()` keeps current with any time in it. In the accent, or in a tone.
 * @param {string} icon a symbol in icons.svg @param {string | (Node | string)[]} label @param {string} [tone]
 */
export function markEl(icon, label, tone) {
  const mark = el("span", undefined, tone ? `mark tone-${tone}` : "mark");
  const svg = svgIcon(icon);
  svg.classList.add("i");
  const text = el("span", undefined, "sr-only");
  text.append(...[label].flat());
  mark.append(svg, text);
  mark.title = text.textContent ?? "";
  return mark;
}

/**
 * An element showing how far `iso` is from now, kept current by `tick()`. A moment that has happened never reads as
 * still to come; pass `upcoming` for one that is expected ahead, such as a next run.
 * @param {string} iso @param {boolean} [upcoming]
 */
export function relativeEl(iso, upcoming = false) {
  const node = el("span", relative(iso, upcoming));
  node.dataset.rel = iso;
  if (upcoming) node.dataset.upcoming = "";
  return node;
}

/** The same in a few characters ("11m"), for a narrow column; the full moment is its tooltip. @param {string} iso @param {string} [className] */
export function agoEl(iso, className) {
  const node = el("span", ago(iso), className);
  node.dataset.ago = iso;
  node.title = when(iso);
  return node;
}

/** How long until `iso` in a few characters ("in 12h"), for the end of a row, kept current by `tick()`; the full moment is its tooltip. @param {string} iso */
export function untilEl(iso) {
  const node = el("span", until(iso));
  node.dataset.until = iso;
  node.title = when(iso);
  return node;
}

/**
 * How long something took, or while `to` is null, how long it has been going: "3m 05s", counting up every second by
 * `tick()`, so a running job's time moves between reads of GitHub.
 * @param {string | null} from @param {string | null} [to] @param {string} [className]
 */
export function durationEl(from, to = null, className) {
  const node = el("span", duration(from, to), className);
  if (from && !to) node.dataset.since = from;
  return node;
}

/**
 * Keep every time on the page current: running durations each second, relative times each minute, so neither
 * waits for the next change to move.
 */
export function tick() {
  /** @type {Set<HTMLElement>} */
  const running = new Set();
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let seconds;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let minutes;

  function followDurations() {
    if (running.size && seconds === undefined) seconds = setInterval(updateDurations, 1000);
  }

  function updateDurations() {
    for (const node of running) {
      if (!node.isConnected || !node.dataset.since) running.delete(node);
      else node.textContent = duration(node.dataset.since);
    }
    if (!running.size) {
      clearInterval(seconds);
      seconds = undefined;
    }
  }

  function updateRelative() {
    for (const node of document.querySelectorAll("[data-rel]")) node.textContent = relative(/** @type {HTMLElement} */ (node).dataset.rel ?? null, "upcoming" in /** @type {HTMLElement} */ (node).dataset);
    for (const node of document.querySelectorAll("[data-ago]")) node.textContent = ago(/** @type {HTMLElement} */ (node).dataset.ago ?? "");
    for (const node of document.querySelectorAll("[data-until]")) node.textContent = until(/** @type {HTMLElement} */ (node).dataset.until ?? "");
    for (const node of document.querySelectorAll(".mark")) /** @type {HTMLElement} */ (node).title = node.textContent ?? "";
  }

  /** @param {ParentNode} root */
  function collect(root) {
    for (const node of root.querySelectorAll("[data-since]")) running.add(/** @type {HTMLElement} */ (node));
  }

  /** @type {MutationObserver | undefined} */
  let observer;
  function stop() {
    observer?.disconnect();
    observer = undefined;
    clearInterval(seconds);
    clearInterval(minutes);
    seconds = minutes = undefined;
    running.clear();
  }

  function resume() {
    if (document.hidden || observer) return;
    collect(document);
    updateDurations();
    followDurations();
    updateRelative();
    minutes = setInterval(updateRelative, 60_000);
    observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.dataset.since) running.add(node);
          if (node.childElementCount) collect(node);
        }
      }
      followDurations();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  window.addEventListener("pagehide", stop);
  window.addEventListener("pageshow", resume);
  document.addEventListener("visibilitychange", () => document.hidden ? stop() : resume());
  resume();
}

/**
 * Copy what a field holds to the clipboard, selecting it first so it can be copied by hand if that fails. True when copied.
 * @param {HTMLInputElement} input
 */
export async function copyValue(input) {
  input.select();
  try {
    // The async clipboard exists only on HTTPS and localhost; plain HTTP has the selection command.
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(input.value);
      return true;
    }
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

/** A button with an icon, or a visible label for version-specific actions. @param {string} label its accessible name and tooltip @param {string | null} icon a symbol in icons.svg, or null to show the label @param {() => Promise<void>} action @param {string} [className] */
export function button(label, icon, action, className = "") {
  const b = el("button", undefined, icon ? `icon ${className}` : className);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.append(icon ? svgIcon(icon) : label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      await action();
    } catch (err) {
      notify(/** @type {Error} */ (err).message, true);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

/** A dot in a badge's tone, with its label for screen readers. Something going on now turns. @param {{label: string, tone: string}} b @param {boolean} [live] */
export function toneDot(b, live = false) {
  const d = el("span", undefined, `dot tone-${b.tone}${live ? " live" : ""}`);
  d.title = b.label;
  return [d, el("span", b.label, "sr-only")];
}

/** A placeholder bar where text will be. @param {string} [size] w1 (short) to w3 (long) */
export const bone = (size = "w2") => Object.assign(el("span", undefined, `bone ${size}`), { ariaHidden: "true" });

/** An icon button that opens the same thing on GitHub, in a new tab. @param {string} href @param {string} label its accessible name and tooltip */
export function githubLink(href, label = "Open on GitHub") {
  const a = externalLink(href, "");
  a.className = "button icon quiet";
  a.title = label;
  a.dataset.railTool = "github";
  a.setAttribute("aria-label", label);
  a.append(svgIcon("github"));
  return a;
}

/** "3 schedules" beside a page heading. @param {string} id @param {number} n */
export const showCount = (id, n) => (($(id).textContent = n ? String(n) : ""), undefined);

export function checkbox() {
  const box = el("input");
  box.type = "checkbox";
  box.setAttribute("data-1p-ignore", "");
  return box;
}

const shown = new WeakMap();

/**
 * Fill `node` from `data`, unless it already shows exactly that. A poll with nothing new then leaves focus,
 * hover, scroll and any open form alone.
 * @param {Element} node @param {unknown} data @param {() => (Node | string)[]} build
 */
export function show(node, data, build) {
  const signature = JSON.stringify(data);
  if (shown.get(node) === signature) return;
  shown.set(node, signature);
  node.replaceChildren(...build());
}

/**
 * Change the page inside a view transition where the browser has them and motion is welcome.
 * @param {() => void} update @param {"forward" | "back"} [nav] into a thing or back out of it, which the stylesheet draws as a slide where one pane shows at a time
 */
export function transition(update, nav) {
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
  const root = document.documentElement;
  if (nav) root.dataset.nav = nav;
  else delete root.dataset.nav;
  // A resize or a second transition aborts the animation, not the update; that is not an error.
  const { ready, finished } = document.startViewTransition(update);
  ready.catch(() => {});
  finished.catch(() => {}).then(() => root.dataset.nav === nav && delete root.dataset.nav);
}
