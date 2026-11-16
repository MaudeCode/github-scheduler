// @ts-check
// Table cells and row actions.
import { el } from "./elements.js";

/** @param {HTMLTableRowElement} row @param {...(Node | string)} content */
export function cell(row, ...content) {
  const td = row.insertCell();
  const table = row.closest("table");
  td.dataset.label = table?.tHead?.rows[0]?.cells[td.cellIndex]?.textContent ?? "";
  td.append(...content);
  return td;
}

/** The buttons of a row, grouped so they stay together. @param {HTMLTableRowElement} row @param {...HTMLElement} buttons */
export function rowActions(row, ...buttons) {
  const td = cell(row, Object.assign(el("div", undefined, "row-action-group"), { role: "group" }));
  td.className = "row-actions";
  td.firstElementChild?.append(...buttons);
  return td;
}
