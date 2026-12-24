// @ts-check
// How old an answer on screen is, and whether it could be read again.
import { when } from "../lib/format.js";
import { markEl, relativeEl, show } from "./elements.js";

/** @param {string} checkedAt */
const checked = (checkedAt) => ["Checked ", relativeEl(checkedAt)];

/**
 * Say in a `.checked` line how old the answer on screen is: "Checking…" while it is from before this visit and
 * nothing has confirmed it, then "Checked 4 minutes ago", counted from when GitHub was asked. Empty while there is
 * no answer on screen. It is plain text, not a live region, so a screen reader is not told each time it moves on.
 * @param {HTMLElement} node @param {string | undefined} checkedAt @param {boolean} checking
 */
export function showChecked(node, checkedAt, checking) {
  show(node, [checkedAt, checking], () => (!checkedAt ? [] : checking ? ["Checking…"] : checked(checkedAt)));
  node.title = checkedAt ? `Checked ${when(checkedAt)}` : "";
}

/** The warning on a row that could not be read again: why, and how old what it shows is. @param {string} error @param {string} checkedAt */
export const staleMark = (error, checkedAt) => markEl("triangle-alert", [`${error} · `, ...checked(checkedAt)], "warn");
