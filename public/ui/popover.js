// @ts-check
// A panel that opens under the button that owns it, such as a list's filters.

/**
 * Make `button` open `panel` as a popover just under it, kept inside the screen. It closes on Escape or a click
 * elsewhere, and opening it moves nothing on the page.
 * @param {HTMLButtonElement} button @param {HTMLElement} panel a `.popover-panel`
 */
export function attachPopover(button, panel) {
  panel.popover = "auto";
  button.popoverTargetElement = panel;
  panel.addEventListener("toggle", (event) => {
    if (/** @type {ToggleEvent} */ (event).newState !== "open") return;
    const anchor = button.getBoundingClientRect();
    const edge = 8;
    panel.style.top = `${anchor.bottom + 6}px`;
    // Its right edge under the button's, as far as the screen allows.
    panel.style.left = `${Math.min(Math.max(anchor.right - panel.offsetWidth, edge), innerWidth - panel.offsetWidth - edge)}px`;
  });
}
