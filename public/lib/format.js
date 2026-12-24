// @ts-check
// Text for values: moments, relative times, cron sentences, repository names, page titles. No DOM.

/** The browser tab's title: what is open, then the product, as the server writes it. @param {string[]} parts */
export const pageTitle = (...parts) => [...parts, "Pipeline"].join(" · ");

export const DATE_TIME = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const DATE_TIME_YEAR = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** A moment in the browser's zone: "Nov 4, 03:55 PM", with the year once it differs from this one. @param {string | null} iso */
export const when = (iso) => (iso ? (new Date(iso).getFullYear() === new Date().getFullYear() ? DATE_TIME : DATE_TIME_YEAR).format(new Date(iso)) : "—");

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "long" });

/**
 * How far `iso` is from now: "2 minutes ago", "yesterday", and for something still to come, "in 6 hours".
 * A moment that has happened is never shown ahead of now: this device's clock can run behind the server's, and
 * "last used in under a minute" is not a thing that can be true. Only `upcoming` moments, such as a next run, may be.
 * @param {string | null} iso @param {boolean} [upcoming] the moment is expected in the future
 */
export function relative(iso, upcoming = false) {
  if (!iso) return "—";
  const ahead = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  const seconds = upcoming ? ahead : Math.min(ahead, 0);
  /** @type {[Intl.RelativeTimeFormatUnit, number][]} */
  const units = [["year", 31_536_000], ["month", 2_592_000], ["week", 604_800], ["day", 86_400], ["hour", 3600], ["minute", 60]];
  for (const [unit, size] of units) if (Math.abs(seconds) >= size) return RELATIVE.format(Math.trunc(seconds / size), unit);
  return seconds <= 0 ? "just now" : "in under a minute";
}

/** A span of seconds in a few characters: "11m", "2h", "3d". Empty under a minute. @param {number} seconds */
function short(seconds) {
  /** @type {[string, number][]} */
  const units = [["y", 31_536_000], ["w", 604_800], ["d", 86_400], ["h", 3600], ["m", 60]];
  for (const [unit, size] of units) if (seconds >= size) return `${Math.trunc(seconds / size)}${unit}`;
  return "";
}

/** How long ago `iso` was, in a few characters ("11m"), for a narrow column. A moment still to come reads as now. @param {string} iso */
export const ago = (iso) => short(Math.round((Date.now() - new Date(iso).getTime()) / 1000)) || "now";

/** How long until `iso`, in a few characters ("in 11m"), for the end of a row. A moment that has passed reads as now. @param {string} iso */
export function until(iso) {
  const left = short(Math.round((new Date(iso).getTime() - Date.now()) / 1000));
  return left ? `in ${left}` : "now";
}

// The Repeat builder in the schedule editor writes one of these cron shapes; anything else is a custom expression.
export const CRON_SHAPES = /** @type {const} */ ({
  hourly: /^(\d{1,2}) \* \* \* \*$/,
  daily: /^(\d{1,2}) (\d{1,2}) \* \* \*$/,
  weekly: /^(\d{1,2}) (\d{1,2}) \* \* ([0-6])$/,
  monthly: /^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/,
});

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");

/** The builder shapes in words: "Daily at 03:00". Anything else is null. @param {string} cron */
export function describeCron(cron) {
  for (const [name, shape] of Object.entries(CRON_SHAPES)) {
    const m = cron.trim().match(shape);
    if (!m) continue;
    const [minute = 0, hour = 0, day = 0] = m.slice(1).map(Number);
    if (minute > 59 || (name !== "hourly" && hour > 23) || (name === "monthly" && (day < 1 || day > 28))) continue;
    const at = `${pad(hour)}:${pad(minute)}`;
    if (name === "hourly") return `Hourly at :${pad(minute)}`;
    if (name === "daily") return `Daily at ${at}`;
    if (name === "weekly") return `${WEEKDAYS[day]}s at ${at}`;
    const ordinal = day === 1 ? "1st" : day === 2 ? "2nd" : day === 3 ? "3rd" : day === 21 ? "21st" : day === 22 ? "22nd" : day === 23 ? "23rd" : `${day}th`;
    return `Monthly on the ${ordinal} at ${at}`;
  }
  return null;
}

/** GitHub spells owners and repositories case-insensitively. @param {string} a @param {string} b */
export const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The `owner` of `owner/name`. @param {string} repository */
export const repositoryOwner = (repository) => repository.slice(0, repository.indexOf("/"));

/** The part of `owner/name` a picker shows under its organization. @param {string} repository */
export const repositoryName = (repository) => repository.slice(repository.indexOf("/") + 1);

const byName = new Intl.Collator("en", { sensitivity: "accent" }).compare;

/**
 * Sort `owner/name` strings under their owners, keeping the full names. Owners differing only in case share one group.
 * @param {string[]} list
 * @returns {{ owner: string, repositories: string[] }[]}
 */
export function groupRepositories(list) {
  /** @type {Map<string, { owner: string, repositories: string[] }>} */
  const groups = new Map();
  for (const repository of list) {
    const owner = repositoryOwner(repository);
    const group = groups.get(owner.toLowerCase()) ?? { owner, repositories: [] };
    group.repositories.push(repository);
    groups.set(owner.toLowerCase(), group);
  }
  for (const group of groups.values()) group.repositories.sort(byName);
  return [...groups.values()].sort((a, b) => byName(a.owner, b.owner));
}

export const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

const DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });

/** "Today", "Yesterday" or the date, for grouping a timeline by day. @param {string} iso */
export function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const days = Math.round((Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) / 86_400_000);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : `${DAY.format(d)}${d.getFullYear() === today.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
}

/** The run in the site's own run view. @param {string} repository @param {number} id */
export const runHref = (repository, id) => `/runs?${new URLSearchParams({ repository, run: String(id) })}`;

/** "1 commit", "3 commits". @param {number} n @param {string} noun @param {string} [many] the plural when it is not noun + s */
export const plural = (n, noun, many = `${noun}s`) => `${n} ${n === 1 ? noun : many}`;

/** How long something took, or has taken so far: "45s", "3m 05s", "1h 12m". @param {string | null} from @param {string | null} [to] */
export function duration(from, to) {
  if (!from) return "";
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
