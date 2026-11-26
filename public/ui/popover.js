// @ts-check
// A panel that opens under the button that owns it, such as a list's filters.

/**
 * Make `button` open `panel` as a popover just under it, kept inside the screen. It closes on Escape or a click
 * elsewhere, and opening it moves nothing on the page.
 * @param {HTMLButtonElement} button @param {HTMLElement} panel a `.popover-panel`
 */
export function attachPopover(button, panel) {
  if (!button.dataset.label) button.dataset.label = button.title;
  panel.popover = "auto";
  button.popoverTargetElement = panel;
  panel.addEventListener("toggle", (event) => {
    if (/** @type {ToggleEvent} */ (event).newState !== "open") return;
    const anchor = button.getBoundingClientRect();
    const edge = 8;
    panel.style.top = `${anchor.bottom + 6}px`;
    // Its right edge under the button's, as far as the bar the button is in and the screen allow: it opens over its
    // own pane, not over the navigation beside it.
    const bar = button.closest(".page-head")?.getBoundingClientRect().left ?? 0;
    panel.style.left = `${Math.min(Math.max(anchor.right - panel.offsetWidth, bar + edge, edge), innerWidth - panel.offsetWidth - edge)}px`;
  });
}

/**
 * Show on a filter button whether its filters are narrowing the list, and by what: it is tinted, and its tooltip
 * and accessible name list them.
 * @param {HTMLButtonElement} button one given to `attachPopover` @param {string[]} narrowing what each active filter is set to
 */
export function markFilter(button, narrowing) {
  const label = narrowing.length ? `${button.dataset.label}: ${narrowing.join(", ")}` : (button.dataset.label ?? "");
  button.classList.toggle("active", narrowing.length > 0);
  button.title = label;
  button.setAttribute("aria-label", label);
}
