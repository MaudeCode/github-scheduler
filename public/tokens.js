// @ts-check
import { confirmAction } from "./ui/confirm.js";
import { block, detailHead, hero } from "./ui/detail.js";
import { pickItem } from "./ui/list.js";
import { splitPage } from "./ui/split.js";
import { listFilters } from "./ui/filters.js";
import { api, refresh, start } from "./lib/api.js";
import { plural, sameName, when } from "./lib/format.js";
import { dialogChrome, formDialog } from "./ui/dialog.js";
import { $, button, checkbox, el, relativeEl, showCount } from "./ui/elements.js";
import { notify } from "./ui/notify.js";
import { repositoryChoices, repositoryLink, repositoryPicker } from "./ui/repositories.js";

/** The permissions a token holds per schedule: none, own or all. `create` is a checkbox of its own. */
const SCOPED = { read: "Read", edit: "Edit", pause: "Pause and resume", trigger: "Trigger", delete: "Delete", attempts: "Resolve attempts" };
const SCOPED_KEYS = /** @type {(keyof typeof SCOPED)[]} */ (Object.keys(SCOPED));
/** The permissions no schedule scopes: one checkbox and one chip each. */
const FLAGS = { create: "Create schedules", runs: "Read workflow runs", release: "Cut releases" };
const FLAG_KEYS = /** @type {(keyof typeof FLAGS)[]} */ (Object.keys(FLAGS));

/** The optional limits, each one number field and one line in the access summary. */
const LIMITS = {
  minIntervalMinutes: { label: "Minutes between runs", summary: (/** @type {number} */ n) => `Runs at least ${plural(n, "minute")} apart` },
  maxSchedules: { label: "Schedules it can create", summary: (/** @type {number} */ n) => `Creates at most ${plural(n, "schedule")}` },
  triggerCooldownMinutes: { label: "Minutes between triggers", summary: (/** @type {number} */ n) => `Triggers a schedule once every ${plural(n, "minute")}` },
};
const LIMIT_KEYS = /** @type {(keyof typeof LIMITS)[]} */ (Object.keys(LIMITS));

/** @type {number | null} */
let editingId = null;
/** The repositories the App is installed on; null until GitHub has answered. @type {string[] | null} */
let installed = null;

/** @type {any[]} */
let tokens = [];

const filters = listFilters({
  name: "token",
  label: "Filter tokens",
  mount: $("token-filter-mount"),
  fields: [
    { key: "repository", label: "Can reach", kind: "select", any: "Any repository" },
    { key: "q", label: "Search", kind: "search", placeholder: "Token name" },
  ],
  sync: () => split.syncUrl(),
  onChange: () => renderTokens(),
});
const split = splitPage({ param: "token", back: "Back to tokens", render, params: () => filters.params() });

/** The tokens that can reach the chosen repository and whose name contains the search text. */
const shown = () => tokens.filter((t) => (!filters.values.repository || !t.repositories || t.repositories.some((/** @type {string} */ r) => sameName(r, filters.values.repository ?? ""))) && filters.matches(t.name));

/** What a token may do, in a few words, for its line in the list. @param {any} t */
function summary(t) {
  const granted = [...SCOPED_KEYS.filter((k) => t.permissions[k] !== "none"), ...FLAG_KEYS.filter((k) => t.permissions[k])].length;
  return `${granted ? plural(granted, "permission") : "No access"} · ${t.repositories ? plural(t.repositories.length, "repository", "repositories") : "all repositories"}`;
}

function render() {
  const listed = shown();
  $("tokens-empty").hidden = tokens.length > 0;
  $("tokens-none").hidden = !tokens.length || listed.length > 0;
  showCount("tokens-count", tokens.length);
  $("token-list").replaceChildren(
    ...listed.map((t) => {
      const { li, a } = pickItem({
        status: t.lastUsedAt ? { label: "In use", tone: "ok" } : { label: "Never used", tone: "neutral" },
        name: t.name,
        sub: summary(t),
        lead: t.lastUsedAt ? relativeEl(t.lastUsedAt) : "Never used",
        off: !t.lastUsedAt,
      });
      split.link(a, t.id);
      return li;
    }),
  );
  renderDetail();
}

/** A titled block of `.rows`: what is on the left of each, and what on the right. @param {string} title @param {[string, string][]} lines @param {string} none what to say when there are none */
function lines(title, lines, none) {
  const rows = el("ol", undefined, "rows");
  rows.append(
    ...lines.map(([left, right]) => {
      const li = el("li");
      li.append(el("span", left, "label"), el("span", right));
      return li;
    }),
  );
  return block(title, undefined, lines.length ? rows : el("p", none, "muted small"));
}

function renderDetail() {
  const pane = $("detail");
  const t = tokens.find((x) => String(x.id) === split.selected);
  pane.className = t ? "detail-pane" : "detail-pane idle";
  document.title = t ? `${t.name} · Tokens · GitHub Scheduler` : "Tokens · GitHub Scheduler";
  if (!t) return pane.replaceChildren(el("p", tokens.length ? "Choose a token" : ""));
  const actions = [
    button("Edit", "pencil", async () => openEditor(t)),
    button("Regenerate", "rotate-ccw", async () => {
      if (!(await confirmAction({ title: `Regenerate ${t.name}?`, body: "Its current secret stops working at once. The new one is shown once.", action: "Regenerate", danger: true }))) return;
      const { token, secret } = await api("POST", `/api/tokens/${t.id}/regenerate`);
      showSecret(token.name, secret);
      await refresh();
    }),
    button(
      "Revoke",
      "ban",
      async () => {
        if (!(await confirmAction({ title: `Revoke ${t.name}?`, body: "Its secret stops working at once. Schedules it created keep running.", action: "Revoke", danger: true }))) return;
        await api("DELETE", `/api/tokens/${t.id}`);
        notify(`Revoked ${t.name}`);
        split.choose(null);
        await refresh();
      },
      "danger",
    ),
  ];
  const used = el("div", undefined, "hero");
  used.append(...hero("Last used", t.lastUsedAt ? relativeEl(t.lastUsedAt) : "Never", t.lastUsedAt ? when(t.lastUsedAt) : "No request has been made with this token.", { off: !t.lastUsedAt }));

  const SCOPE = { own: "Own schedules", all: "All schedules" };
  const access = /** @type {[string, string][]} */ ([
    ...SCOPED_KEYS.filter((k) => t.permissions[k] !== "none").map((k) => [SCOPED[k], SCOPE[/** @type {"own" | "all"} */ (t.permissions[k])]]),
    ...FLAG_KEYS.filter((k) => t.permissions[k]).map((k) => [FLAGS[k], "Allowed"]),
  ]);
  const repositories = block("Repositories");
  if (t.repositories) {
    const rows = el("ol", undefined, "rows");
    rows.append(
      ...t.repositories.map((/** @type {string} */ r) => {
        const li = el("li");
        li.append(repositoryLink(r));
        return li;
      }),
    );
    repositories.append(rows);
  } else repositories.append(el("p", "Every repository the GitHub App is installed on", "muted small"));

  pane.replaceChildren(
    split.backButton(),
    detailHead(t.name, `Created ${when(t.createdAt)}`, ...actions),
    used,
    lines("Access", access, "No access. Edit the token to grant some."),
    repositories,
    lines("Limits", LIMIT_KEYS.filter((k) => t.limits[k]).map((k) => [LIMITS[k].label, String(t.limits[k])]), "No limits"),
  );
}

/** Keep the choice among what is shown, then draw. */
function renderTokens() {
  filters.setOptions("repository", repositoryChoices([...new Set([...(installed ?? []), ...tokens.flatMap((t) => t.repositories ?? [])])]));
  split.settle(shown().map((t) => t.id));
  split.render();
}

async function load() {
  ({ tokens } = await api("GET", "/api/tokens"));
  renderTokens();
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
    split.choose(token.id);
  } else {
    const { token } = await api("PUT", `/api/tokens/${editingId}`, body);
    editor.close();
    notify(`Saved ${token.name}`);
    split.choose(token.id);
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
dialogChrome(secretDialog);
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

tokens = start(load).tokens;
renderTokens();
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
    const wrap = el("div", undefined, "limit-field");
    wrap.append(label, input);
    return wrap;
  }),
);
for (const b of document.querySelectorAll("#new-token, [data-new-token]")) b.addEventListener("click", () => openEditor());
$("repository-scope").addEventListener("change", () => syncRepositoryScope(form));
$("copy-secret").addEventListener("click", () => void copySecret());
secretDialog.addEventListener("close", () => {
  secretValue.value = "";
  $("copy-status").textContent = "";
});
// The repository list comes from GitHub, so it loads after the first paint.
void api("GET", "/api/meta")
  .then((meta) => {
    if (meta.repositoriesError) return notify(meta.repositoriesError, true);
    installed = meta.repositories;
    renderTokens();
    renderRepositories(new FormData(form).getAll("repositories").map(String));
    syncRepositoryScope(form);
  })
  .catch((err) => notify(err.message, true));
