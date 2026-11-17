// @ts-check
// Asking before doing: the site's own dialog in place of the browser's confirm() and prompt().
import { dialogChrome } from "./dialog.js";
import { factList } from "./detail.js";
import { el } from "./elements.js";

/**
 * Open a small dialog with a title, some content and the usual Cancel and submit. Resolves with what `result`
 * returns on submit, or null when it was cancelled or closed.
 * @template T
 * @param {{ title: string, action: string, danger?: boolean }} options action: the submit button's words, naming what will happen
 * @param {(Node | string)[]} content @param {() => T} result
 * @returns {Promise<T | null>}
 */
function ask({ title, action, danger = false }, content, result) {
  const dialog = el("dialog", undefined, "confirm");
  dialog.id = "ask";
  dialog.dataset.title = title;
  dialog.dataset.submit = action;
  const form = el("form");
  form.noValidate = true;
  form.append(...content);
  dialog.append(form);
  dialogChrome(dialog);
  if (danger) dialog.querySelector("#ask-submit")?.classList.add("danger-fill");
  document.body.append(dialog);
  return new Promise((resolve) => {
    /** @type {T | null} */
    let answer = null;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      answer = result();
      dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    dialog.showModal();
  });
}

/**
 * Ask before an action that can't be taken back or that reaches outside the site. Resolves true when confirmed.
 * @param {{ title: string, body: string, action: string, danger?: boolean, facts?: [string, (Node | string)[]][] }} options
 * title: the action as a question ("Delete Nightly?"); facts: what exactly it acts on, as labelled values to check,
 * above the body; body: what follows from it, in a sentence; action: the confirm button's words; danger: it destroys something
 */
export async function confirmAction({ body, facts = [], ...options }) {
  const list = factList();
  for (const [term, value] of facts) list.fact(term, value);
  return (await ask(options, [...(facts.length ? [list.facts] : []), el("p", body)], () => true)) === true;
}

/**
 * Ask for one value. Resolves with the trimmed text, or null when cancelled or left empty.
 * @param {{ title: string, label: string, action: string, inputMode?: string }} options
 */
export async function askFor({ label, inputMode = "text", ...options }) {
  const input = el("input");
  input.id = "ask-value";
  input.inputMode = inputMode;
  input.autocomplete = "off";
  input.setAttribute("data-1p-ignore", "");
  const name = el("label", label);
  name.htmlFor = input.id;
  const field = el("div", undefined, "field");
  field.append(name, input);
  return (await ask(options, [field], () => input.value.trim())) || null;
}
