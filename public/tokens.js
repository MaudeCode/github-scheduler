// @ts-check
import { $, api, button, cell, el, formDialog, notify, refresh, start, when } from "./common.js";

/** The permissions a token holds per schedule: none, own or all. `create` is a checkbox of its own. */
const SCOPED = { read: "Read", edit: "Edit", pause: "Pause and resume", trigger: "Trigger", delete: "Delete", attempts: "Resolve attempts" };
const SCOPED_KEYS = /** @type {(keyof typeof SCOPED)[]} */ (Object.keys(SCOPED));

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

/** @param {any} permissions @param {any} limits */
function accessLines(permissions, limits) {
  const granted = (/** @type {string} */ scope) => SCOPED_KEYS.filter((k) => permissions[k] === scope).map((k) => SCOPED[k].toLowerCase()).join(", ");
  const lines = [];
  if (granted("all")) lines.push(`All schedules: ${granted("all")}`);
  if (granted("own")) lines.push(`Own schedules: ${granted("own")}`);
  if (permissions.create) lines.push("Create schedules");
  if (!lines.length) lines.push("No access");
  for (const k of LIMIT_KEYS) if (limits[k]) lines.push(LIMITS[k].summary(limits[k]));
  return lines;
}

/** Wrapping text, so a long value can't push a row's actions out of view. @param {string[]} lines */
const wrapped = (lines) => lines.map((line) => el("div", line, "wrap"));

/** @param {any[]} tokens */
function renderTokens(tokens) {
  const body = /** @type {HTMLTableSectionElement} */ ($("tokens").querySelector("tbody"));
  body.replaceChildren();
  $("tokens-empty").hidden = tokens.length > 0;
  for (const t of tokens) {
    const row = body.insertRow();
    cell(row, ...wrapped([t.name]));
    cell(row, ...wrapped(accessLines(t.permissions, t.limits)));
    cell(row, ...wrapped(t.repositories ?? ["All"]));
    cell(row, when(t.createdAt));
    cell(row, when(t.lastUsedAt));
    const actions = cell(row);
    actions.className = "row-actions";
    actions.append(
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

/** The checkboxes: every installed repository, plus any chosen one the App is no longer installed on. @param {string[]} chosen */
function renderRepositories(chosen) {
  const same = (/** @type {string} */ a, /** @type {string} */ b) => a.toLowerCase() === b.toLowerCase();
  const isInstalled = (/** @type {string} */ r) => !installed || installed.some((i) => same(i, r));
  const options = [...(installed ?? []), ...chosen.filter((r) => !installed?.some((i) => same(i, r)))];
  $("repository-list").replaceChildren(
    ...options.map((r) => {
      const box = el("input");
      box.type = "checkbox";
      box.name = "repositories";
      box.value = r;
      box.checked = chosen.some((c) => same(c, r));
      box.setAttribute("data-1p-ignore", "");
      const label = el("label", undefined, "check");
      label.append(box, isInstalled(r) ? r : `${r} (not installed)`);
      return label;
    }),
  );
  if (!options.length) $("repository-list").append(el("p", "No repositories to choose from", "field-hint"));
}

/** @param {HTMLFormElement} form */
function syncRepositoryScope(form) {
  $("repository-list").hidden = new FormData(form).get("scope") !== "selected";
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
    permissions: { create: data.has("create"), ...Object.fromEntries(SCOPED_KEYS.map((k) => [k, data.get(k)])) },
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
      field("create").checked = t.permissions.create;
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
$("scoped-permissions").append(
  ...SCOPED_KEYS.map((key) => {
    const label = el("label", SCOPED[key]);
    label.htmlFor = `f-${key}`;
    const select = el("select");
    select.id = `f-${key}`;
    select.name = key;
    select.append(new Option("None", "none"), new Option("Own schedules", "own"), new Option("All schedules", "all"));
    const wrap = el("div");
    wrap.append(label, select);
    return wrap;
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
    input.setAttribute("data-1p-ignore", "");
    const wrap = el("div");
    wrap.append(label, input);
    return wrap;
  }),
);
$("new-token").addEventListener("click", () => openEditor());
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
  })
  .catch((err) => notify(err.message, true));
