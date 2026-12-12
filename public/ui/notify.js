// @ts-check
import { $, button, el } from "./elements.js";

/** @type {ReturnType<typeof setTimeout> | undefined} */
let notifyTimer;
/** @type {HTMLElement | undefined} */
let notice;

// Only descendants of an open modal can receive clicks, even in the top layer.
function placeNotice() {
  if (!notice) return;
  const parent = Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.body;
  if (parent !== notice.parentElement) parent.append(notice);
  if (!notice.matches(":popover-open")) notice.showPopover();
}
/** @type {MutationObserver | undefined} */
let dialogs;

/**
 * Show a popover above any open dialog. A retry action selects the persistent connection
 * channel, independent of dismissible errors and temporary confirmations.
 * @param {string} message @param {boolean} [error] @param {() => Promise<void>} [retry]
 */
export function notify(message, error = false, retry) {
  if (retry) {
    if (!message) {
      dialogs?.disconnect();
      notice?.remove();
      notice = undefined;
      return;
    }
    if (!notice) {
      notice = el("div");
      notice.id = "live-status";
      notice.popover = "manual";
      const text = el("span");
      text.setAttribute("role", "status");
      notice.append(text, button("Retry live updates", "refresh-cw", retry, "quiet"));
      dialogs ??= new MutationObserver(placeNotice);
      dialogs.observe(document.body, { subtree: true, attributeFilter: ["open"] });
    }
    const label = /** @type {HTMLElement} */ (notice.firstElementChild);
    if (label.textContent !== message) label.textContent = message;
    placeNotice();
    return;
  }
  const status = $("status");
  if (!status.popover) {
    status.popover = "manual";
    status.title = "Dismiss";
    status.addEventListener("click", () => notify(""));
  }
  status.textContent = message;
  status.className = error ? "error" : "";
  clearTimeout(notifyTimer);
  if (status.matches(":popover-open")) status.hidePopover();
  if (!message) return;
  status.showPopover();
  if (!error) notifyTimer = setTimeout(() => status.textContent === message && notify(""), 6_000);
}
