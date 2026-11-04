export type Level = "debug" | "info" | "warn" | "error";
export type Sink = (line: string) => void;

const SENSITIVE_KEY = /token|authorization|secret|password|private.?key|jwt|cookie/i;
const REDACTED = "[redacted]";
/** The app keeps only hashes of API tokens, so it can't register their secrets; it recognizes them instead. */
const API_TOKEN_SECRET = /gsch_[A-Za-z0-9_-]{43}/g;

/**
 * JSON-lines logger. Every record passes through `redact`, the single chokepoint
 * that strips registered secret values, API token secrets and sensitive-looking keys.
 */
export class Logger {
  private secrets = new Set<string>();

  constructor(
    private sink: Sink = (line) => process.stdout.write(`${line}\n`),
    private now: () => number = Date.now,
  ) {}

  /** Register a secret value; it is scrubbed from every later log record. */
  addSecret(value: string | undefined): void {
    if (value && value.length >= 8) this.secrets.add(value);
  }

  redact(value: unknown): unknown {
    if (typeof value === "string") {
      let out = value.replace(API_TOKEN_SECRET, REDACTED);
      for (const secret of this.secrets) out = out.split(secret).join(REDACTED);
      return out;
    }
    if (value instanceof Error) return this.redact(value.message);
    if (Array.isArray(value)) return value.map((v) => this.redact(v));
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? REDACTED : this.redact(v)]),
      );
    }
    return value;
  }

  log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
    const record = this.redact({ ...fields, ts: new Date(this.now()).toISOString(), level, msg });
    this.sink(JSON.stringify(record));
  }

  info(msg: string, fields?: Record<string, unknown>) {
    this.log("info", msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>) {
    this.log("warn", msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>) {
    this.log("error", msg, fields);
  }
}
