import type { Cron } from "croner";
import { isTimeZone, nextOccurrence, parseCron } from "./cron";
import type { ScheduleFields } from "./store";

export type FieldErrors = Partial<Record<keyof ScheduleFields, string>>;
export type Validation = { ok: true; value: ScheduleFields } | { ok: false; errors: FieldErrors };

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
