// @ts-check
// Dialogs holding a form.
import { $, button, el } from "./elements.js";
import { notify } from "./notify.js";

/**
 * Give a `<dialog>` its frame, so every dialog has the same one: a head with the title from `data-title` (ID
 * `<id>-heading`) and a close button, its own content as the scrolling body, and, when it holds a form with
 * `data-submit`, the actions Cancel and that submit button (ID `<id>-submit`). Markup holds only the content.
 * A tap outside closes it while nothing has been typed.
 * @param {HTMLDialogElement} dialog
 */
export function dialogChrome(dialog) {
  if (dialog.querySelector(".dialog-head")) return;
  const form = dialog.querySelector("form");
  const frame = form ?? el("div", undefined, "dialog-body-wrap");
  const body = el("div", undefined, "dialog-body");
  body.append(...(form ?? dialog).childNodes);
  const heading = el("h2", dialog.dataset.title ?? "");
  heading.id = `${dialog.id}-heading`;
  // Opened, a dialog with no field asking for focus puts it on its title, which a screen reader then reads, not on
  // Close, where it would draw a ring around a button nobody chose.
  // The content is in `body` by now, which is not yet back in the dialog.
  if (!body.querySelector("[autofocus]")) {
    heading.tabIndex = -1;
    heading.autofocus = true;
  }
  dialog.setAttribute("aria-labelledby", heading.id);
  const close = button("Close", "x", async () => dialog.close(), "quiet");
  const head = el("div", undefined, "dialog-head");
  head.append(heading, close);
  frame.append(head, body);
  if (form && dialog.dataset.submit) {
    const cancel = el("button", "Cancel", "quiet");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const submit = el("button", dialog.dataset.submit, "primary");
    submit.type = "submit";
    submit.id = `${dialog.id}-submit`;
    const actions = el("div", undefined, "actions");
    actions.append(cancel, submit);
    frame.append(actions);
  }
  if (!form) dialog.append(frame);
  // A tap outside the dialog closes it, as Cancel does, unless something has been typed into it since it opened.
  let typed = false;
  let outside = false;
  dialog.addEventListener("input", () => (typed = true));
  dialog.addEventListener("close", () => (typed = false));
  // Only the backdrop is the dialog itself; a press that began inside (dragging to select) is not a tap outside.
  dialog.addEventListener("pointerdown", (e) => (outside = e.target === dialog));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog && outside && !typed) dialog.close();
  });
}

/**
 * A form in a `<dialog>`, framed by `dialogChrome`, with an `e-<field>` element per field the API can report.
 * `submit` closes the dialog once done; an error it throws shows on its field, or on the page when it names none.
 * @param {string} id the dialog @param {string[]} fields @param {(form: HTMLFormElement) => Promise<void>} submit
 */
export function formDialog(id, fields, submit) {
  const dialog = /** @type {HTMLDialogElement} */ ($(id));
  const form = /** @type {HTMLFormElement} */ (dialog.querySelector("form"));
  const clearErrors = () => {
    for (const f of fields) $(`e-${f}`).textContent = "";
  };
  dialogChrome(dialog);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearErrors();
    try {
      await submit(form);
    } catch (err) {
      const errors = /** @type {any} */ (err).data?.fields;
      if (errors) for (const [f, message] of Object.entries(errors)) $(`e-${f}`).textContent = String(message);
      else notify(/** @type {Error} */ (err).message, true);
    }
  });
  return {
    /** Open it empty, or filled in by `fill`. @param {(form: HTMLFormElement) => void} [fill] */
    open(fill) {
      form.reset();
      clearErrors();
      fill?.(form);
      dialog.showModal();
    },
    close: () => dialog.close(),
  };
}
