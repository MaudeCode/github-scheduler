// @ts-check
// The notification popover.
import { $ } from "./elements.js";

/** @param {string} message @param {boolean} [error] */
/** @type {ReturnType<typeof setTimeout> | undefined} */
let notifyTimer;

/**
 * Show a notification over the page, above any open dialog, without moving what is under it. Errors stay until
 * replaced or clicked away; confirmations go after a few seconds.
 * @param {string} message @param {boolean} [error]
 */
export function notify(message, error = false) {
  const el = $("status");
  if (!el.popover) {
    el.popover = "manual";
    el.title = "Dismiss";
    el.addEventListener("click", () => notify(""));
  }
  el.textContent = message;
  el.className = error ? "error" : "";
  clearTimeout(notifyTimer);
  // Hidden and shown again, so it sits above a dialog opened since it last showed.
  if (el.matches(":popover-open")) el.hidePopover();
  if (!message) return;
  el.showPopover();
  if (!error) notifyTimer = setTimeout(() => el.textContent === message && notify(""), 6_000);
}
