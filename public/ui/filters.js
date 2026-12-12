// @ts-check
// The filters of a list: one small button that opens a panel of fields, chips naming what is narrowing the list,
// and the URL holding it all. Every list page makes one with `listFilters`; none builds filter controls itself.
import { button as iconButton, el, svgIcon } from "./elements.js";
import { attachPopover, markFilter } from "./popover.js";

/**
 * @typedef {{ value: string, label: string }} Choice
 * @typedef {{ group: string, options: Choice[] }} ChoiceGroup
 * @typedef {object} Field
 * @property {string} key the URL parameter, and the name in `values`
 * @property {string} label
 * @property {"select" | "search"} kind
 * @property {string} [any] a select's first option, meaning no filter, such as "All repositories"
 * @property {(Choice | ChoiceGroup)[]} [options] a select's choices; `setOptions` replaces them later
 * @property {string} [placeholder] a search box's hint
 */

/**
 * @param {object} options
 * @param {string} options.name prefixes the IDs: the button is `<name>-filter-button`, each field `<name>-<key>`
 * @param {string} options.label the button's name, such as "Filter runs"
 * @param {HTMLElement} options.mount where the button goes: an element in the page's `.page-head`
 * @param {Field[]} options.fields
 * @param {(values: Record<string, string>, key: string, fromHistory: boolean) => void} options.onChange a filter changed (`key` says which). From Back or Forward the URL already says so and the page's own history handling follows, so only what depends on the filter is to be updated.
 * @param {() => void} [options.sync] writes the URL; by default the filters replace their own parameters in it
 */
export function listFilters({ name, label, mount, fields, onChange, sync }) {
  const query = new URLSearchParams(location.search);
  /** @type {Record<string, string>} */
  const values = Object.fromEntries(fields.map((f) => [f.key, query.get(f.key) ?? ""]));
  /** @type {Record<string, HTMLSelectElement | HTMLInputElement>} */
  const controls = {};

  const button = el("button", undefined, "icon quiet");
  button.type = "button";
  button.id = `${name}-filter-button`;
  button.title = label;
  button.dataset.railTool = "filter";
  button.setAttribute("aria-label", label);
  button.append(svgIcon("list-filter"));
  const panel = el("div", undefined, "popover-panel");
  const close = iconButton("Close filters", "x", async () => panel.hidePopover(), "quiet filter-close");
  panel.append(close);
  panel.id = `${name}-filters`;
  const chips = el("div", undefined, "filter-chips");
  chips.setAttribute("aria-label", "Active filters");

  const filled = new WeakMap();
  /** @param {HTMLSelectElement} select @param {Field} field @param {(Choice | ChoiceGroup)[]} options */
  function fill(select, field, options) {
    const signature = JSON.stringify([options, values[field.key]]);
    if (filled.get(select) === signature) return;
    filled.set(select, signature);
    const option = (/** @type {Choice} */ c) => new Option(c.label, c.value);
    select.replaceChildren(
      new Option(field.any ?? "Any", ""),
      ...options.map((o) => {
        if (!("group" in o)) return option(o);
        const group = document.createElement("optgroup");
        group.label = o.group;
        group.append(...o.options.map(option));
        return group;
      }),
    );
    // A value from a link may not be among the choices, or not yet: it stays selected, as itself.
    const value = values[field.key] ?? "";
    if (value && ![...select.options].some((o) => o.value === value)) select.add(new Option(value, value));
    select.value = value;
  }

  for (const field of fields) {
    const control = field.kind === "select" ? el("select") : el("input");
    control.id = `${name}-${field.key}`;
    control.name = field.key;
    if (control instanceof HTMLSelectElement) fill(control, field, field.options ?? []);
    else {
      control.type = "search";
      control.placeholder = field.placeholder ?? "";
      control.autocomplete = "off";
      control.setAttribute("data-1p-ignore", "");
      control.value = values[field.key] ?? "";
    }
    control.addEventListener(field.kind === "select" ? "change" : "input", () => set(field.key, control.value));
    const wrap = el("div", undefined, "field");
    const fieldLabel = el("label", field.label);
    fieldLabel.htmlFor = control.id;
    wrap.append(fieldLabel, control);
    panel.append(wrap);
    controls[field.key] = control;
  }

  /** What each active filter is set to, in words. */
  const active = () =>
    fields.flatMap((f) => {
      const value = values[f.key];
      if (!value) return [];
      const control = controls[f.key];
      const text = control instanceof HTMLSelectElement ? (control.selectedOptions[0]?.text ?? value) : `“${value}”`;
      return [{ field: f, text }];
    });

  function show() {
    const on = active();
    button.dataset.filterCount = String(on.length);
    markFilter(button, on.map((a) => a.text));
    chips.hidden = !on.length;
    chips.replaceChildren(
      ...on.map(({ field, text }) => {
        const chip = el("button", undefined, "chip removable");
        chip.type = "button";
        chip.title = `Remove the ${field.label.toLowerCase()} filter`;
        chip.append(el("b", field.label), text, svgIcon("x"));
        chip.addEventListener("click", () => set(field.key, ""));
        return chip;
      }),
    );
  }

  /** Put the filters' parameters into `search`, leaving any others as they are. @param {URLSearchParams} search */
  function writeParams(search) {
    for (const f of fields) {
      if (values[f.key]) search.set(f.key, values[f.key] ?? "");
      else search.delete(f.key);
    }
    return search;
  }

  /** @param {string} key @param {string} value */
  function set(key, value) {
    if (values[key] === value) return;
    values[key] = value;
    const control = controls[key];
    if (control && control.value !== value) control.value = value;
    show();
    if (sync) sync();
    else {
      const url = new URL(location.href);
      writeParams(url.searchParams);
      history.replaceState(history.state, "", url);
    }
    onChange(values, key, false);
  }

  // Back and Forward bring the filters of the entry they land on.
  window.addEventListener("popstate", () => {
    const landed = new URLSearchParams(location.search);
    const moved = fields.filter((f) => (landed.get(f.key) ?? "") !== values[f.key]);
    for (const f of moved) {
      values[f.key] = landed.get(f.key) ?? "";
      const control = controls[f.key];
      if (control) control.value = values[f.key] ?? "";
    }
    show();
    for (const f of moved) onChange(values, f.key, true);
  });

  mount.append(button);
  document.body.append(panel);
  mount.closest(".page-head")?.after(chips);
  attachPopover(button, panel);
  show();

  return {
    /** The current value of each field by key; "" means not filtering on it. */
    values,
    set,
    /** The active filters as URL parameters, for a page that writes its own URL. */
    params: () => Object.fromEntries(writeParams(new URLSearchParams())),
    /** Replace a select's choices, keeping its value. @param {string} key @param {(Choice | ChoiceGroup)[]} options */
    setOptions(key, options) {
      const field = fields.find((f) => f.key === key);
      const control = controls[key];
      if (field && control instanceof HTMLSelectElement) fill(control, field, options);
      show();
    },
    /** Whether `text` holds the search text of field `key`, ignoring case. @param {string} text @param {string} [key] */
    matches: (text, key = "q") => !values[key] || text.toLowerCase().includes((values[key] ?? "").trim().toLowerCase()),
  };
}
