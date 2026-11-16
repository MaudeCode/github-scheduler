// @ts-check
import { api, refresh, start } from "./lib/api.js";
import { sameName, when } from "./lib/format.js";
import { formDialog } from "./ui/dialog.js";
import { $, button, checkbox, el, moment, showCount } from "./ui/elements.js";
import { notify } from "./ui/notify.js";
import { repositoryPicker } from "./ui/repositories.js";
import { cell, rowActions } from "./ui/table.js";

/** The permissions a token holds per schedule: none, own or all. `create` is a checkbox of its own. */
const SCOPED = { read: "Read", edit: "Edit", pause: "Pause and resume", trigger: "Trigger", delete: "Delete", attempts: "Resolve attempts" };
const SCOPED_KEYS = /** @type {(keyof typeof SCOPED)[]} */ (Object.keys(SCOPED));
/** The permissions no schedule scopes: one checkbox and one chip each. */
const FLAGS = { create: "Create schedules", runs: "Read workflow runs", release: "Cut releases" };
const FLAG_KEYS = /** @type {(keyof typeof FLAGS)[]} */ (Object.keys(FLAGS));

const count = (/** @type {number} */ n, /** @type {string} */ noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** The optional limits, each one number field and one line in the access summary. */
const LIMITS = {
  minIntervalMinutes: { label: "Minutes between runs", summary: (/** @type {number} */ n) => `Runs at least ${count(n, "minute")} apart` },
  maxSchedules: { label: "Schedules it can create", summary: (/** @type {number} */ n) => `Creates at most ${count(n, "schedule")}` },
  triggerCooldownMinutes: { label: "Minutes between triggers", summary: (/** @type {number} */ n) => `Triggers a schedule once every ${count(n, "minute")}` },
};
const LIMIT_KEYS = /** @type {(keyof typeof LIMITS)[]} */ (Object.keys(LIMITS));

/** @type {number | null} */
let editingId = null;
/** The repositories the App is installed on; null until GitHub has answered. @type {string[] | null} */
let installed = null;

/** The access a token holds, one chip per grant and per limit. @param {any} permissions @param {any} limits */
function accessChips(permissions, limits) {
  const chips = [];
  for (const scope of /** @type {const} */ (["all", "own"])) {
    const granted = SCOPED_KEYS.filter((k) => permissions[k] === scope);
    if (!granted.length) continue;
    const chip = el("span", undefined, "chip");
    chip.append(el("b", scope === "all" ? "All schedules" : "Own schedules"), granted.map((k) => SCOPED[k].toLowerCase()).join(", "));
    chips.push(chip);
  }
  for (const k of FLAG_KEYS) if (permissions[k]) chips.push(el("span", FLAGS[k], "chip"));
  if (!chips.length) chips.push(el("span", "No access", "chip muted"));
  for (const k of LIMIT_KEYS) if (limits[k]) chips.push(el("span", LIMITS[k].summary(limits[k]), "chip"));
  const wrap = el("div", undefined, "chips");
  wrap.append(...chips);
  return wrap;
}

/** @param {any[]} tokens */
function renderTokens(tokens) {
  const body = /** @type {HTMLTableSectionElement} */ ($("tokens").querySelector("tbody"));
  body.replaceChildren();
  $("tokens-empty").hidden = tokens.length > 0;
  showCount("tokens-count", tokens.length);
  for (const t of tokens) {
    const row = body.insertRow();
    const name = cell(row, el("span", t.name, "lead"), el("span", `Created ${when(t.createdAt)}`, "sub"));
    name.className = "wrap";
    cell(row, accessChips(t.permissions, t.limits));
    const repositories = cell(row, ...(t.repositories ?? ["All"]).map((/** @type {string} */ r) => el("div", r)));
    repositories.className = "wrap";
    cell(row, t.lastUsedAt ? moment(t.lastUsedAt) : el("span", "Never", "muted")).className = "nowrap";
    rowActions(
      row,
      button("Edit", "pencil", async () => openEditor(t)),
      button("Regenerate", "rotate-ccw", async () => {
        if (!confirm(`Regenerate “${t.name}”? Its current token stops working immediately.`)) return;
        const { token, secret } = await api("POST", `/api/tokens/${t.id}/regenerate`);
        showSecret(token.name, secret);
        await refresh();
      }),
      button(
        "Revoke",
        "ban",
        async () => {
          if (!confirm(`Revoke “${t.name}”? Its current token stops working immediately. Schedules it created keep running.`)) return;
          await api("DELETE", `/api/tokens/${t.id}`);
          notify(`Revoked ${t.name}`);
          await refresh();
        },
        "danger",
      ),
    );
  }
}

async function load() {
  renderTokens((await api("GET", "/api/tokens")).tokens);
}

/** The checkboxes under their organizations: every installed repository, plus any chosen one the App is no longer installed on. @param {string[]} chosen */
function renderRepositories(chosen) {
  const options = [...(installed ?? []), ...chosen.filter((r) => !installed?.some((i) => sameName(i, r)))];
  repositoryPicker($("repository-list"), options, chosen, installed);
}

/** Show the list only for Selected, and say how many each choice covers. @param {HTMLFormElement} form */
function syncRepositoryScope(form) {
  const data = new FormData(form);
  $("repository-list").hidden = data.get("scope") !== "selected";
  $("scope-all-label").textContent = installed ? `All installed repositories (${installed.length})` : "All installed repositories";
  const chosen = data.getAll("repositories").length;
  $("scope-selected-label").textContent = chosen ? `Selected (${chosen})` : "Selected";
}

/** A blank field sets no limit; an unreadable one sends null, so the API reports it. @param {HTMLFormElement} form */
function limitsFrom(form) {
  const inputs = LIMIT_KEYS.map((k) => /** @type {HTMLInputElement} */ (form.elements.namedItem(k)));
  return Object.fromEntries(inputs.filter((i) => i.value || i.validity.badInput).map((i) => [i.name, i.valueAsNumber]));
}

const editor = formDialog("editor", ["name", "permissions", "repositories", "limits"], async (form) => {
  const data = new FormData(form);
  const body = {
    name: data.get("name"),
    permissions: { ...Object.fromEntries(FLAG_KEYS.map((k) => [k, data.has(k)])), ...Object.fromEntries(SCOPED_KEYS.map((k) => [k, data.get(k)])) },
    repositories: data.get("scope") === "selected" ? data.getAll("repositories") : null,
    limits: limitsFrom(form),
  };
  if (editingId === null) {
    const { token, secret } = await api("POST", "/api/tokens", body);
    editor.close();
    showSecret(token.name, secret);
  } else {
    const { token } = await api("PUT", `/api/tokens/${editingId}`, body);
    editor.close();
    notify(`Saved ${token.name}`);
  }
  await refresh();
});

/** @param {any} [t] */
function openEditor(t) {
  editingId = t?.id ?? null;
  $("editor-heading").textContent = t ? `Edit ${t.name}` : "New token";
  editor.open((form) => {
    const field = (/** @type {string} */ name) => /** @type {any} */ (form.elements.namedItem(name));
    renderRepositories(t?.repositories ?? []);
    if (t) {
      field("name").value = t.name;
      for (const k of SCOPED_KEYS) field(k).value = t.permissions[k];
      for (const k of FLAG_KEYS) field(k).checked = t.permissions[k];
      field("scope").value = t.repositories ? "selected" : "all";
      for (const k of LIMIT_KEYS) field(k).value = t.limits[k] ?? "";
    }
    syncRepositoryScope(form);
  });
}

const secretDialog = /** @type {HTMLDialogElement} */ ($("secret"));
const secretValue = /** @type {HTMLInputElement} */ ($("secret-value"));

/** The one time a secret is on screen. It lives only in this field, until the dialog closes. @param {string} name @param {string} secret */
function showSecret(name, secret) {
  $("secret-heading").textContent = name;
  secretValue.value = secret;
  secretDialog.showModal();
  secretValue.select();
}

async function copySecret() {
  secretValue.select();
  let copied = false;
  try {
    // The async clipboard exists only on HTTPS and localhost; plain HTTP has the selection command.
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(secretValue.value);
      copied = true;
    } else copied = document.execCommand("copy");
  } catch {}
  $("copy-status").textContent = copied ? "Copied" : "Could not copy. Select the token and copy it by hand.";
}

renderTokens(start(load).tokens);
const form = /** @type {HTMLFormElement} */ ($("editor").querySelector("form"));
/** @type {HTMLTableSectionElement} */ ($("scoped-permissions").querySelector("tbody")).append(
  ...SCOPED_KEYS.map((key) => {
    const row = el("tr");
    row.append(el("th", SCOPED[key]));
    for (const [value, scope] of [["none", "none"], ["own", "own schedules"], ["all", "all schedules"]]) {
      const radio = el("input");
      radio.type = "radio";
      radio.name = key;
      radio.value = String(value);
      radio.setAttribute("aria-label", `${SCOPED[key]}: ${scope}`);
      radio.setAttribute("data-1p-ignore", "");
      if (value === "none") radio.defaultChecked = true; // Survives the form.reset() that opening the dialog does.
      const td = el("td");
      const label = el("label");
      label.append(radio);
      td.append(label);
      row.append(td);
    }
    return row;
  }),
);
$("permission-flags").append(
  ...FLAG_KEYS.map((key) => {
    const box = checkbox();
    box.name = key;
    const label = el("label", undefined, "check");
    label.append(box, ` ${FLAGS[key]}`);
    return label;
  }),
);
$("limits").append(
  ...LIMIT_KEYS.map((key) => {
    const label = el("label", LIMITS[key].label);
    label.htmlFor = `f-${key}`;
    const input = el("input");
    input.id = `f-${key}`;
    input.name = key;
    input.type = "number";
    input.min = "1";
    input.step = "1";
    input.autocomplete = "off";
    input.placeholder = "No limit";
    input.inputMode = "numeric";
    input.setAttribute("data-1p-ignore", "");
    const wrap = el("div", undefined, "field");
    wrap.append(label, input);
    return wrap;
  }),
);
for (const b of document.querySelectorAll("#new-token, [data-new-token]")) b.addEventListener("click", () => openEditor());
$("repository-scope").addEventListener("change", () => syncRepositoryScope(form));
$("copy-secret").addEventListener("click", () => void copySecret());
$("close-secret").addEventListener("click", () => secretDialog.close());
secretDialog.addEventListener("close", () => {
  secretValue.value = "";
  $("copy-status").textContent = "";
});
// The repository list comes from GitHub, so it loads after the first paint.
void api("GET", "/api/meta")
  .then((meta) => {
    if (meta.repositoriesError) return notify(meta.repositoriesError, true);
    installed = meta.repositories;
    renderRepositories(new FormData(form).getAll("repositories").map(String));
    syncRepositoryScope(form);
  })
  .catch((err) => notify(err.message, true));
