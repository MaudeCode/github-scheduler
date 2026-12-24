// @ts-check
// The GitHub App's webhook: whether it is working, the URL and secret to give the App, the events it sends, its last
// delivery and the last look for ones that were missed. A delivery tells every open page to read GitHub again, so a
// job starting or a release finishing shows at once.
import { confirmAction } from "./ui/confirm.js";
import { block, factList, hero } from "./ui/detail.js";
import { api, start } from "./lib/api.js";
import { $, badge, bone, button, copyValue, el, externalLink, relativeEl, show } from "./ui/elements.js";
import { notify } from "./ui/notify.js";
import { repositoryLink } from "./ui/repositories.js";

/** @type {{ badge: { label: string, tone: string }, events: string[], secret: string | null, delivery: { at: string, event: string, repository: string | null } | null, catchUp: { at: string, found: string } | null }} */
let webhook;
/**
 * Which events the App sends and where on GitHub to turn on the rest, or why GitHub could not be asked. Null until it has answered.
 * @type {{ events: { name: string, badge: { label: string, tone: string }, late: string | null }[], settingsUrl: string } | { error: string } | null}
 */
let subscribed = null;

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
  $("new-secret").hidden = $("turn-off").hidden = !on;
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
  show($("w-facts"), [webhook.secret, webhook.badge, webhook.catchUp], () => {
    const { facts, fact } = factList();
    fact("Status", [badge(webhook.badge)]);
    if (webhook.catchUp) fact("Last catch-up", [relativeEl(webhook.catchUp.at), el("span", webhook.catchUp.found, "sub")]);
    fact("Content type", [el("code", "application/json")]);
    fact("Payload URL", [copyField("Payload URL", `${location.origin}${first.path}`)], "wide");
    fact("Secret", [copyField("Secret", webhook.secret ?? "")], "wide");
    return [facts];
  });
  show($("w-events"), subscribed, () => {
    const checked = subscribed && "events" in subscribed ? subscribed : null;
    const error = subscribed && "error" in subscribed ? subscribed.error : null;
    const rows = el("ol", undefined, "rows");
    rows.ariaBusy = String(!subscribed);
    rows.append(...webhook.events.map((name, i) => {
      const event = checked?.events[i];
      const label = el("span", name);
      if (event?.late) label.append(el("span", event.late, "sub"));
      const state = el("span");
      state.append(...(event ? [badge(event.badge)] : error ? [] : [bone("w1")]));
      const li = el("li");
      li.append(label, state);
      return li;
    }));
    const missing = checked?.events.some((e) => e.late);
    return [
      ...block("Events", missing ? externalLink(checked?.settingsUrl ?? "", "Turn on in the App's settings") : undefined).children,
      ...(error ? [el("p", error, "muted small")] : []),
      rows,
    ];
  });
}

/** Ask GitHub which events the App sends. The page stands without the answer. */
async function checkEvents() {
  if (webhook.secret === null) return;
  subscribed = await api("GET", "/api/webhook/events").catch((err) => ({ error: err.message }));
  render();
}

/** Make the first secret, or replace the one GitHub has, after asking. */
async function newSecret() {
  if (webhook.secret && !(await confirmAction({ title: "Make a new secret?", body: "Deliveries signed with the current one are refused until the App's webhook has the new one.", action: "Make secret", danger: true }))) return;
  webhook = await api("POST", "/api/webhook");
  render();
  notify("Give the GitHub App's webhook this secret");
  await checkEvents();
}

async function turnOff() {
  if (!(await confirmAction({ title: "Turn off the webhook?", body: "Its secret is deleted and deliveries are refused. GitHub is checked every minute instead.", action: "Turn off", danger: true }))) return;
  webhook = await api("DELETE", "/api/webhook");
  subscribed = null;
  render();
  notify("Webhook off");
}

// A delivery says nothing of what the App is subscribed to; someone coming back from its settings may have changed that.
const first = start(async (changes) => {
  webhook = await api("GET", "/api/webhook");
  render();
  if (!changes) await checkEvents();
});
webhook = first.webhook;
render();
void checkEvents();
$("turn-off").addEventListener("click", () => void turnOff().catch((err) => notify(err.message, true)));
for (const b of document.querySelectorAll("#new-secret, [data-new-secret]")) b.addEventListener("click", () => void newSecret().catch((err) => notify(err.message, true)));
