// @ts-check
// The smallest pieces every component is made of: elements, icons buttons, badges, placeholders, and updating without churn.
import { relative, runHref, when } from "../lib/format.js";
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

/** An element showing how far `iso` is from now, kept current by `tick()`. @param {string} iso @param {string} [className] */
export function relativeEl(iso, className) {
  const node = el("span", relative(iso), className);
  node.dataset.rel = iso;
  return node;
}

/** Re-render every relative time on the page once a minute, so "in 10 minutes" does not go stale between changes. */
export function tick() {
  setInterval(() => {
    for (const node of document.querySelectorAll("[data-rel]")) node.textContent = relative(/** @type {HTMLElement} */ (node).dataset.rel ?? null);
  }, 60_000);
}

/** A moment as a table cell: relative first, absolute under it. @param {string | null} iso @param {string} [absolute] what to show under the relative time, defaulting to the browser-zone time */
export function moment(iso, absolute) {
  const wrap = el("div", undefined, "when");
  if (!iso) return wrap.append("—"), wrap;
  const rel = el("strong");
  rel.append(relativeEl(iso));
  wrap.append(rel, el("span", absolute ?? when(iso), "sub"));
  wrap.title = new Date(iso).toLocaleString();
  return wrap;
}

/** An icon-only button. @param {string} label its accessible name and tooltip @param {string} icon a symbol in icons.svg @param {() => Promise<void>} action @param {string} [className] */
export function button(label, icon, action, className = "") {
  const b = el("button", undefined, `icon ${className}`);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.append(svgIcon(icon));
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

/** A text button with an icon. @param {string} label @param {string} icon @param {() => Promise<void>} action @param {string} [className] */
export function textButton(label, icon, action, className = "") {
  const b = button(label, icon, action, className);
  b.classList.remove("icon");
  b.append(label);
  return b;
}

/** A dot in a badge's tone, with its label for screen readers. @param {{label: string, tone: string}} b */
export function toneDot(b) {
  const d = el("span", undefined, `dot tone-${b.tone}`);
  d.title = b.label;
  return [d, el("span", b.label, "sr-only")];
}

/** A placeholder bar where text will be. @param {string} [size] w1 (short) to w3 (long) */
export const bone = (size = "w2") => Object.assign(el("span", undefined, `bone ${size}`), { ariaHidden: "true" });

/** A link styled as a button that leaves for GitHub. @param {string} href @param {string} label */
export function githubLink(href, label = "Open on GitHub") {
  const a = externalLink(href, "");
  a.className = "button quiet";
  a.append(svgIcon("external-link"), label);
  return a;
}

/** @param {{id: number} | null} run @param {string} [repository] */
export function runLink(run, repository) {
  if (!run) return "—";
  if (!repository) return `#${run.id}`;
  const a = el("a", `#${run.id}`);
  a.href = runHref(repository, run.id);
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

/** Change the page inside a view transition where the browser has them and motion is welcome. @param {() => void} update */
export function transition(update) {
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
  // A resize or a second transition aborts the animation, not the update; that is not an error.
  const { ready, finished } = document.startViewTransition(update);
  ready.catch(() => {});
  finished.catch(() => {});
}
