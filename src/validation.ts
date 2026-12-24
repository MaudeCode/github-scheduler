import type { Cron } from "croner";
import { isTimeZone, nextOccurrence, parseCron } from "./cron";
import { LIMIT_KEYS, NO_PERMISSIONS, type Permissions, type ScheduleFields, type TokenFields, type TokenLimits } from "./store";

export type FieldErrors<T = ScheduleFields> = Partial<Record<keyof T, string>>;
export type Validation<T = ScheduleFields> = { ok: true; value: T } | { ok: false; errors: FieldErrors<T> };

const WORKFLOW = /^(\d+|[A-Za-z0-9._-]+\.ya?ml)$/;
/** Git's ref-name rules (git check-ref-format), minus a leading "-" or "/". Non-ASCII names are allowed. */
const REF = /^(?![\/-])(?!.*(?:\.\.|\/\/|@\{|\.lock$|\/$|\.$|(?:^|\/)\.))[^\x00-\x20\x7f~^:?*[\\]{1,255}$/;

/** The value a schedule should store for a workflow: its file name when that validates, otherwise its numeric ID. */
export function workflowReference(file: string, id: number): string {
  return WORKFLOW.test(file) ? file : String(id);
}
const INPUT_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
const MAX_INPUTS = 25; // GitHub's documented limit for workflow_dispatch inputs.

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The cron and time zone checks, shared by schedule writes and the next-run preview. */
export function validateTiming(rawCron: unknown, rawTimezone: unknown) {
  const errors: FieldErrors = {};
  const timezone = text(rawTimezone);
  if (!isTimeZone(timezone)) errors.timezone = "Enter an IANA time zone such as Europe/Berlin";
  const cron = text(rawCron).replace(/\s+/g, " ");
  let parsed: Cron | undefined;
  try {
    parsed = parseCron(cron);
    if (nextOccurrence(parsed, errors.timezone ? "UTC" : timezone, Date.now()) === null) {
      errors.cron = "This expression never matches a date";
    }
  } catch (err) {
    errors.cron = `Invalid five-field cron expression: ${(err as Error).message.replace(/^CronPattern: /, "")}`;
  }
  return { cron, timezone, parsed, errors };
}

/**
 * The single validator for schedule writes (API and UI share it through the API).
 * `canonicalRepository` returns GitHub's spelling of a repository the App is installed on, or null.
 */
export function validateSchedule(body: unknown, canonicalRepository: (r: string) => string | null): Validation {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const errors: FieldErrors = {};

  const name = text(input.name);
  if (!name || name.length > 100) errors.name = "Enter a name of 1–100 characters";

  const repository = canonicalRepository(text(input.repository));
  if (!repository) errors.repository = "Choose a repository the GitHub App is installed on";

  const workflow = text(input.workflow);
  if (!WORKFLOW.test(workflow)) errors.workflow = "Enter a workflow ID or file name ending in .yml or .yaml";

  const ref = text(input.ref);
  if (!REF.test(ref)) errors.ref = "Enter a branch or tag name";

  const timing = validateTiming(input.cron, input.timezone);
  const { cron, timezone } = timing;
  Object.assign(errors, timing.errors);

  const inputs: Record<string, string | number | boolean> = {};
  const rawInputs = input.inputs ?? {};
  if (typeof rawInputs !== "object" || rawInputs === null || Array.isArray(rawInputs)) {
    errors.inputs = "Inputs must be a JSON object";
  } else {
    const entries = Object.entries(rawInputs);
    if (entries.length > MAX_INPUTS) errors.inputs = `GitHub accepts at most ${MAX_INPUTS} inputs`;
    for (const [key, value] of entries) {
      if (!INPUT_KEY.test(key)) errors.inputs ??= `Input name "${key.slice(0, 40)}" is not valid`;
      else if (!["string", "number", "boolean"].includes(typeof value)) errors.inputs ??= `Input "${key}" must be a string, number, or boolean`;
      else inputs[key] = value as string | number | boolean;
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, repository: repository!, workflow, ref, inputs, cron, timezone } };
}

/**
 * The single validator for API token writes. A permission left out means none. `repositories` must be
 * sent, so leaving it out of an edit can't widen a token to every repository. For the same reason,
 * leaving `limits` out keeps `currentLimits`.
 */
export function validateToken(
  body: unknown,
  nameTaken: (name: string) => boolean,
  canonicalRepository: (r: string) => string | null,
  currentLimits: TokenLimits = {},
): Validation<TokenFields> {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const errors: FieldErrors<TokenFields> = {};

  const name = text(input.name);
  if (!name || name.length > 100) errors.name = "Enter a name of 1–100 characters";
  else if (nameTaken(name)) errors.name = "Another active token has this name";

  const permissions: Permissions = { ...NO_PERMISSIONS };
  const rawPermissions = input.permissions ?? {};
  if (typeof rawPermissions !== "object" || Array.isArray(rawPermissions)) {
    errors.permissions = "Permissions must be a JSON object";
  } else {
    for (const [key, value] of Object.entries(rawPermissions)) {
      const known = Object.hasOwn(NO_PERMISSIONS, key);
      // Booleans are the permissions no schedule scopes (create, runs); the rest are none, own or all.
      const valid = typeof NO_PERMISSIONS[key as keyof Permissions] === "boolean" ? typeof value === "boolean" : value === "none" || value === "own" || value === "all";
      if (known && valid) Object.assign(permissions, { [key]: value });
      else errors.permissions ??= `"${key.slice(0, 40)}" is not a permission or has an unknown value`;
    }
  }

  let repositories: string[] | null = null;
  if (input.repositories !== null) {
    if (!Array.isArray(input.repositories)) {
      errors.repositories = "Send null for every repository the GitHub App is installed on, or a non-empty list";
    } else if (input.repositories.length === 0) {
      errors.repositories = "Choose at least one repository";
    } else {
      const canonical = input.repositories.map((r) => canonicalRepository(text(r)));
      if (canonical.includes(null)) errors.repositories = "Choose repositories the GitHub App is installed on";
      repositories = [...new Set(canonical as string[])];
    }
  }

  const limits = input.limits ?? currentLimits;
  if (input.limits === null || typeof limits !== "object" || Array.isArray(limits)) {
    errors.limits = "Limits must be a JSON object";
  } else {
    for (const [key, value] of Object.entries(limits)) {
      if (!(LIMIT_KEYS as readonly string[]).includes(key)) errors.limits ??= `"${key.slice(0, 40)}" is not a limit`;
      else if (!Number.isSafeInteger(value) || value <= 0) errors.limits ??= "Each limit must be a positive whole number";
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, permissions, repositories, limits: limits as TokenLimits } };
}

/** A release tag: `v`, a semantic version with an optional prerelease, and no build metadata. */
const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
/** A commit as a deployment's run title and the deployment routes name it. */
export const FULL_SHA = /^[0-9a-f]{40}$/;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type Version = { core: [number, number, number]; pre: string[] };

/** The version a release tag names, or null when the tag is not one. */
export function parseVersion(tag: string): Version | null {
  const m = tag.match(RELEASE_TAG);
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split(".") ?? [] } : null;
}

/** Semantic Versioning 2.0 precedence: negative when `a` comes first. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i]! - b.core[i]!;
  // A release follows its prereleases.
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i]!, b.pre[i]!];
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** The highest release tag among `tags`, or null. */
export function latestRelease(tags: string[], stableOnly = false): string | null {
  let best: { tag: string; v: Version } | null = null;
  for (const tag of tags) {
    const v = parseVersion(tag);
    if (v && (!stableOnly || !v.pre.length) && (!best || compareVersions(v, best.v) > 0)) best = { tag, v };
  }
  return best?.tag ?? null;
}

/** The next patch, minor and major tags after `latest`. A prerelease's patch is its own release. */
export function nextReleases(latest: string | null) {
  const v = latest ? parseVersion(latest) : null;
  if (!v) return { patch: "v0.0.1", minor: "v0.1.0", major: "v1.0.0" };
  const [major, minor, patch] = v.core;
  return { patch: `v${major}.${minor}.${v.pre.length ? patch : patch + 1}`, minor: `v${major}.${minor + 1}.0`, major: `v${major + 1}.0.0` };
}

export type Bump = "patch" | "minor" | "major";

/** What a commit message says it is, by Conventional Commits: breaking (`type!:` or a BREAKING CHANGE footer), a feature (`feat:`), or neither. */
function commitChange(message: string): "breaking" | "feature" | null {
  const m = message.match(/^(\w+)(?:\([^)\n]*\))?(!)?:\s/);
  if (m?.[2] || /^BREAKING[ -]CHANGE:\s/m.test(message)) return "breaking";
  return m && /^feat(ure)?$/i.test(m[1]!) ? "feature" : null;
}

/**
 * The bump the commits since `latest` call for, and why: major for a breaking change, minor for a feature, patch
 * otherwise. Before 1.0.0 a breaking change is a minor: going to 1.0.0 is a decision, not a guess. A prerelease's
 * patch is its own release. `total` is how many commits there are when `messages` could not list them all; then no
 * bump is suggested.
 */
export function suggestRelease(latest: string | null, messages: string[], total = messages.length): { bump: Bump | null; reason: string } {
  const v = latest ? parseVersion(latest) : null;
  if (!v) return { bump: "minor", reason: "First release" };
  if (v.pre.length) return { bump: "patch", reason: `Finishes ${latest}` };
  // More commits than were listed: what they hold is not known, so nothing is suggested, and the reason says why.
  if (total > messages.length) return { bump: null, reason: `${total} commits since ${latest}, too many to read` };
  if (!messages.length) return { bump: "patch", reason: `Nothing new since ${latest}` };
  const changes = messages.map(commitChange);
  const counted = (kind: "breaking" | "feature", noun: string) => {
    const n = changes.filter((c) => c === kind).length;
    return n ? `${n} ${noun}${n === 1 ? "" : "s"} since ${latest}` : null;
  };
  const breaking = counted("breaking", "breaking change");
  if (breaking) return { bump: v.core[0] === 0 ? "minor" : "major", reason: breaking };
  const features = counted("feature", "feature");
  if (features) return { bump: "minor", reason: features };
  return { bump: "patch", reason: `No features since ${latest}` };
}

export type ReleaseFields = { repository: string; tag: string; sha: string };

/** The longest an automatic patch release may wait, in days. */
export const PATCH_AFTER_MAX_DAYS = 3650;

/** How many days a repository may go without a release before a patch is cut: a whole number, or null for never. */
export function validatePatchAfterDays(body: unknown): Validation<{ patchAfterDays: number | null }> {
  const days = (body && typeof body === "object" ? (body as Record<string, unknown>) : {}).patchAfterDays;
  if (days === null) return { ok: true, value: { patchAfterDays: null } };
  if (typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= PATCH_AFTER_MAX_DAYS) return { ok: true, value: { patchAfterDays: days } };
  return { ok: false, errors: { patchAfterDays: `Enter a whole number of days from 1 to ${PATCH_AFTER_MAX_DAYS}, or turn it off` } };
}

/** The repository a release or deployment request names, and what is wrong with it. */
function repositoryTarget(body: unknown, canonicalRepository: (r: string) => string | null, errors: { repository?: string }) {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const repository = canonicalRepository(text(input.repository));
  if (!repository) errors.repository = "Choose a repository the GitHub App is installed on";
  return { input, repository: repository! };
}

/** The repository and version tag a release request names, and what is wrong with them. */
function releaseTarget(body: unknown, canonicalRepository: (r: string) => string | null, errors: FieldErrors<ReleaseFields>) {
  const { input, repository } = repositoryTarget(body, canonicalRepository, errors);
  const tag = text(input.tag);
  if (!parseVersion(tag)) errors.tag = "Enter a version tag such as v1.2.3 or v1.2.3-rc.1";
  return { input, repository, tag };
}

/** The shape of a release request; whether it is the head and a later version is checked against GitHub. */
export function validateRelease(body: unknown, canonicalRepository: (r: string) => string | null): Validation<ReleaseFields> {
  const errors: FieldErrors<ReleaseFields> = {};
  const { input, repository, tag } = releaseTarget(body, canonicalRepository, errors);
  const sha = text(input.sha).toLowerCase();
  if (!COMMIT.test(sha)) errors.sha = "Send the full commit SHA of the default branch head";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { repository, tag, sha } };
}

/** The shape of a request to make a release public; whether the tag exists is checked against GitHub. */
export function validatePromotion(body: unknown, canonicalRepository: (r: string) => string | null): Validation<Omit<ReleaseFields, "sha">> {
  const errors: FieldErrors<ReleaseFields> = {};
  const { repository, tag } = releaseTarget(body, canonicalRepository, errors);
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { repository, tag } };
}

export type DeploymentFields = { repository: string; /** Null when the request leaves the commit to the route. */ sha: string | null };

/** The shape of a staging or promotion request; whether the commit can be deployed is checked against GitHub. */
export function validateDeployment(body: unknown, canonicalRepository: (r: string) => string | null): Validation<DeploymentFields> {
  const errors: FieldErrors<DeploymentFields> = {};
  const { input, repository } = repositoryTarget(body, canonicalRepository, errors);
  const sha = input.sha === undefined || input.sha === null ? null : text(input.sha).toLowerCase();
  if (sha !== null && !FULL_SHA.test(sha)) errors.sha = "Send the full 40-character commit SHA, or leave it out";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { repository, sha } };
}
