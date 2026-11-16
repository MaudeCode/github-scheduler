// @ts-check
// A searchable dropdown.
import { $, el } from "./elements.js";

/** @typedef {{ value: string, label: string, detail?: string }} ComboOption */

/**
 * Searchable dropdown following the WAI-ARIA 1.2 combobox pattern. The visible input `f-<field>`
 * filters the listbox `l-<field>`; the hidden input `v-<field>` holds the submitted value.
 * Strict mode accepts only listed values; otherwise typed text is the value.
 */
export class Combobox {
  /** @param {string} field @param {(value: string) => void} [onChange] */
  constructor(field, onChange) {
    this.field = field;
    this.input = /** @type {HTMLInputElement} */ ($(`f-${field}`));
    this.hidden = /** @type {HTMLInputElement} */ ($(`v-${field}`));
    this.list = $(`l-${field}`);
    this.onChange = onChange;
    /** @type {ComboOption[]} */
    this.options = [];
    /** @type {ComboOption[]} */
    this.shown = [];
    this.strict = true;
    this.active = -1;
    this.input.addEventListener("focus", () => this.open(""));
    this.input.addEventListener("click", () => this.open(""));
    this.input.addEventListener("input", () => {
      if (!this.strict) this.hidden.value = this.input.value;
      this.open(this.input.value);
    });
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.input.addEventListener("blur", () => this.commit());
    // mousedown keeps focus in the input, so blur does not commit before the click selects.
    this.list.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const li = /** @type {HTMLElement} */ (e.target).closest("li[data-index]");
      if (li) this.choose(this.shown[Number(/** @type {HTMLElement} */ (li).dataset.index)]);
    });
  }

  get value() {
    return this.hidden.value;
  }

  set value(value) {
    this.hidden.value = value;
    this.input.value = this.options.find((o) => o.value === value)?.label ?? value;
  }

  /** @param {ComboOption[]} options @param {boolean} strict */
  setOptions(options, strict) {
    this.options = options;
    this.strict = strict;
    this.input.disabled = false;
    this.input.placeholder = strict ? `Search ${this.list.getAttribute("aria-label")?.toLowerCase()}` : "";
  }

  /** Empty and disabled, with `text` as the placeholder. @param {string} text */
  disable(text) {
    this.close();
    this.options = [];
    this.hidden.value = "";
    this.input.value = "";
    this.input.placeholder = text;
    this.input.disabled = true;
  }

  /** @param {string} query */
  open(query) {
    const q = query.trim().toLowerCase();
    // A query equal to the current label shows everything, so reopening is not pre-filtered.
    const current = this.options.find((o) => o.value === this.hidden.value)?.label.toLowerCase();
    this.shown = !q || q === current ? this.options : this.options.filter((o) => `${o.label} ${o.value}`.toLowerCase().includes(q));
    if (!this.options.length) return this.close();
    this.active = Math.max(0, this.shown.findIndex((o) => o.value === this.hidden.value));
    this.render();
    this.list.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
  }

  close() {
    this.list.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  render() {
    if (!this.shown.length) {
      this.list.replaceChildren(el("li", "No matches", "none"));
      this.input.removeAttribute("aria-activedescendant");
      return;
    }
    this.list.replaceChildren(
      ...this.shown.map((o, i) => {
        const li = el("li");
        li.id = `l-${this.field}-${i}`;
        li.setAttribute("role", "option");
        li.dataset.index = String(i);
        li.setAttribute("aria-selected", String(i === this.active));
        li.append(el("span", o.label));
        if (o.detail) li.append(el("span", o.detail, "detail"));
        return li;
      }),
    );
    const active = this.list.children[this.active];
    if (active) {
      this.input.setAttribute("aria-activedescendant", active.id);
      active.scrollIntoView({ block: "nearest" });
    }
  }

  /** @param {KeyboardEvent} e */
  key(e) {
    const isOpen = !this.list.hidden;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen) return this.open("");
      const step = e.key === "ArrowDown" ? 1 : -1;
      this.active = Math.min(Math.max(this.active + step, 0), this.shown.length - 1);
      this.render();
    } else if (e.key === "Enter" && isOpen) {
      e.preventDefault();
      if (this.shown[this.active]) this.choose(this.shown[this.active]);
    } else if (e.key === "Escape" && isOpen) {
      // Close the list without closing the dialog around it.
      e.preventDefault();
      e.stopPropagation();
      this.commit();
    }
  }

  /** @param {ComboOption | undefined} option */
  choose(option) {
    if (!option) return;
    const changed = option.value !== this.hidden.value;
    this.value = option.value;
    this.close();
    if (changed) this.onChange?.(option.value);
  }

  /** Leave the field showing a valid choice: an exact typed match is taken, anything else reverts. */
  commit() {
    this.close();
    if (!this.strict) return;
    const typed = this.input.value.trim().toLowerCase();
    // Text matching the current choice keeps it, so another option with the same label (two workflows
    // both named "Deploy") cannot take its place on blur or save.
    const current = this.options.find((o) => o.value === this.hidden.value);
    if (current && current.label.toLowerCase() === typed) return (this.value = this.hidden.value), undefined;
    const exact = this.options.find((o) => o.label.toLowerCase() === typed || o.value.toLowerCase() === typed);
    if (exact && exact.value !== this.hidden.value) this.choose(exact);
    else this.value = this.hidden.value;
  }
}
