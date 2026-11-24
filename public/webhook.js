// @ts-check
// The GitHub App's webhook: the URL and secret to give the App, the events it sends, and its last delivery. A
// delivery tells every open page to read GitHub again, so a job starting or a release finishing shows at once.
import { confirmAction } from "./ui/confirm.js";
import { factList, hero } from "./ui/detail.js";
import { api, start } from "./lib/api.js";
import { $, badge, button, copyValue, el, relativeEl, show } from "./ui/elements.js";
import { notify } from "./ui/notify.js";
import { repositoryLink } from "./ui/repositories.js";

/** @type {{ badge: { label: string, tone: string }, events: string[], secret: string | null, delivery: { at: string, event: string, repository: string | null } | null }} */
let webhook;

/** A read-only value with a button that copies it. @param {string} label @param {string} value */
function copyField(label, value) {
  const input = el("input", undefined, "mono");
  input.readOnly = true;
  input.value = value;
  input.spellcheck = false;
  input.setAttribute("aria-label", label);
  input.setAttribute("data-1p-ignore", "");
  const wrap = el("div", undefined, "copy-field");
  wrap.append(input, button(`Copy ${label.toLowerCase()}`, "copy", async () => {
    if (await copyValue(input)) notify(`Copied the ${label.toLowerCase()}`);
    else notify("Could not copy. Select it and copy it by hand.", true);
  }));
  return wrap;
}

function render() {
  const on = webhook.secret !== null;
  $("webhook-off").hidden = on;
  $("webhook").hidden = !on;
  $("new-secret").hidden = !on;
  if (!on) return;
  const { delivery } = webhook;
  show($("w-hero"), [delivery], () =>
    hero(
      "Last delivery",
      delivery ? relativeEl(delivery.at) : "None yet",
      delivery ? [delivery.event, ...(delivery.repository ? [" from ", repositoryLink(delivery.repository)] : [])] : "Give the GitHub App this URL and secret",
      { off: !delivery },
    ),
  );
  show($("w-facts"), [webhook.secret, webhook.badge, webhook.events], () => {
    const { facts, fact } = factList();
    fact("Status", [badge(webhook.badge)]);
    fact("Content type", [el("code", "application/json")]);
    fact("Payload URL", [copyField("Payload URL", `${location.origin}${first.path}`)], "wide");
    fact("Secret", [copyField("Secret", webhook.secret ?? "")], "wide");
    const events = el("span", undefined, "chips");
    events.append(...webhook.events.map((e) => el("span", e, "chip")));
    fact("Events", [events], "wide");
    return [facts];
  });
}

/** Make the first secret, or replace the one GitHub has, after asking. */
async function newSecret() {
  if (webhook.secret && !(await confirmAction({ title: "Make a new secret?", body: "Deliveries signed with the current one are refused until the App's webhook has the new one.", action: "Make secret", danger: true }))) return;
  webhook = await api("POST", "/api/webhook");
  render();
  notify("Give the GitHub App's webhook this secret");
}

const first = start(async () => {
  webhook = await api("GET", "/api/webhook");
  render();
});
webhook = first.webhook;
render();
for (const b of document.querySelectorAll("#new-secret, [data-new-secret]")) b.addEventListener("click", () => void newSecret().catch((err) => notify(err.message, true)));
