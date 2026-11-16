// @ts-check
// Dialogs holding a form.
import { $ } from "./elements.js";
import { notify } from "./notify.js";

/**
 * A form in a `<dialog>`, with a `data-cancel` button and an `e-<field>` element per field the API can report.
 * `submit` closes the dialog once done; an error it throws shows on its field, or on the page when it names none.
 * @param {string} id the dialog @param {string[]} fields @param {(form: HTMLFormElement) => Promise<void>} submit
 */
export function formDialog(id, fields, submit) {
  const dialog = /** @type {HTMLDialogElement} */ ($(id));
  const form = /** @type {HTMLFormElement} */ (dialog.querySelector("form"));
  const clearErrors = () => {
    for (const f of fields) $(`e-${f}`).textContent = "";
  };
  for (const cancel of dialog.querySelectorAll("[data-cancel]")) cancel.addEventListener("click", () => dialog.close());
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
