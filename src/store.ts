import type { SQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Database, Raw, Rows } from "./database";
import type { Answer, Cause } from "./github";

export type ScheduleFields = {
  name: string;
  repository: string;
  workflow: string;
  ref: string;
  inputs: Record<string, string | number | boolean>;
  cron: string;
  timezone: string;
};

export type ScheduleRow = ScheduleFields & {
  id: number;
  enabled: boolean;
  cursorAt: number;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Null means the operator created it. */
  createdByTokenId: number | null;
  createdByToken: { name: string; revoked: boolean } | null;
};

/** What a permission reaches: nothing, the schedules this token created, or every schedule in its repositories. */
export type Scope = "none" | "own" | "all";
export type Permissions = { read: Scope; create: boolean; edit: Scope; pause: Scope; trigger: Scope; delete: Scope; attempts: Scope; runs: boolean; release: boolean };
export const NO_PERMISSIONS: Permissions = { read: "none", create: false, edit: "none", pause: "none", trigger: "none", delete: "none", attempts: "none", runs: false, release: false };

export const LIMIT_KEYS = ["minIntervalMinutes", "maxSchedules", "triggerCooldownMinutes"] as const;
/** What the operator set for one token. An absent key means unlimited. */
export type TokenLimits = Partial<Record<(typeof LIMIT_KEYS)[number], number>>;

export type TokenFields = {
  name: string;
  permissions: Permissions;
  /** Null means every repository the GitHub App is installed on. */
  repositories: string[] | null;
  limits: TokenLimits;
};

/** An unrevoked API token. Its hash stays in the database and never enters a row. */
export type TokenRow = TokenFields & { id: number; createdAt: number; lastUsedAt: number | null };

export type DispatchRequest = Pick<ScheduleFields, "repository" | "workflow" | "ref" | "inputs">;

export type OccurrenceKind = "scheduled" | "manual";
/** claimed: owned, awaiting an attempt; attempted: an attempt exists; skipped/missed: never dispatched. */
export type OccurrenceStatus = "claimed" | "attempted" | "skipped" | "missed";
export type AttemptState = "pending" | "accepted" | "rejected" | "rate_limited" | "not_sent" | "unknown" | "abandoned";

export type OccurrenceRow = {
  id: number;
  scheduleId: number;
  scheduleName: string;
  /** The schedule's repository now; an attempt's own request says where it was dispatched. */
  repository: string;
  kind: OccurrenceKind;
  scheduledAt: number;
  status: OccurrenceStatus;
  retryAt: number | null;
  createdAt: number;
};

export type AttemptRow = {
  id: number;
  occurrenceId: number;
  state: AttemptState;
  request: DispatchRequest;
  createdAt: number;
  finishedAt: number | null;
  httpStatus: number | null;
  error: string | null;
  runId: number | null;
  runUrl: string | null;
  htmlUrl: string | null;
  workflowStatus: string | null;
  workflowConclusion: string | null;
  workflowCheckedAt: number | null;
  reconcileCount: number;
  reconciledAt: number | null;
};

export type ClaimedAttempt = { attemptId: number; occurrenceId: number; request: DispatchRequest };

export type AttemptOutcome = {
  state: Exclude<AttemptState, "pending" | "abandoned">;
  httpStatus?: number | null;
  error?: string | null;
  runId?: number | null;
  runUrl?: string | null;
  htmlUrl?: string | null;
  /** For rate_limited / not_sent: when the occurrence may be attempted again. */
  retryAt?: number;
};

/** Who and what an outcome is about, read from the schedule and the attempt's request. */
export type OutcomeSubject = { scheduleId: number; schedule: string; repository: string; workflow: string };

/** A state change someone should hear about. Successes and rate-limit re-queues are not outcomes. */
export type StoreOutcome = OutcomeSubject &
  (
    | { type: "dispatch_failed"; attemptId: number; occurrenceId: number; state: "rejected" | "not_sent"; error: string | null }
    | { type: "needs_review"; attemptId: number }
    | { type: "missed"; /** The newest missed occurrence. */ occurrenceId: number; count: number }
    | { type: "run_failed"; attemptId: number; conclusion: string | null; htmlUrl: string | null }
  );

/**
 * A deployment Pipeline started and still follows. `title` is its run's, which names the commit. `runId` is null until
 * the run is found when GitHub's answer to the start named none; it is newer than `afterRun`.
 */
export type DeploymentRow = { id: number; repository: string; workflow: string; title: string; runId: number | null; afterRun: number; createdAt: number };
/** Such a run ended without success. */
export type DeploymentOutcome = { type: "deployment_failed"; repository: string; workflow: string; title: string; runId: number; conclusion: string | null; htmlUrl: string };
export type Outcome = StoreOutcome | DeploymentOutcome;

/** The run a release start named, as the cut's answer carries it. */
export type ReleaseRun = { id: number; htmlUrl: string | null };
/** A release, promotion or deployment GitHub was asked to start: what it is of, and the tag's runs listed before it. */
export type StartFields = { workflow: string; tag: string; sha: string; known: number[] };
/** `run` is null while GitHub's answer is awaited, and when it was lost or named none. `at` is when that wait ended. */
export type StartRow = { sha: string; known: number[]; run: ReleaseRun | null; at: number };

/** Requests made to GitHub in the hour starting at `hour`, for one cause and with one kind of answer. */
export type UsageRow = { hour: number; cause: Cause; answer: Answer; n: number };

/** Conclusions of a completed run that are not failures. */
const QUIET_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

const SCHEMA = `
CREATE TABLE schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  repository TEXT NOT NULL,
  workflow TEXT NOT NULL,
  ref TEXT NOT NULL,
  inputs TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  cursor_at INTEGER NOT NULL,
  next_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual')),
  scheduled_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'attempted', 'skipped', 'missed')),
  retry_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (schedule_id, kind, scheduled_at)
);
CREATE INDEX occurrences_status ON occurrences (status);
CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurrence_id INTEGER NOT NULL REFERENCES occurrences(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected', 'rate_limited', 'not_sent', 'unknown', 'abandoned')),
  request TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  http_status INTEGER,
  error TEXT,
  run_id INTEGER UNIQUE,
  run_url TEXT,
  html_url TEXT,
  workflow_status TEXT,
  workflow_conclusion TEXT,
  workflow_checked_at INTEGER,
  reconcile_count INTEGER NOT NULL DEFAULT 0,
  reconciled_at INTEGER
);
CREATE INDEX attempts_occurrence ON attempts (occurrence_id);
CREATE INDEX attempts_state ON attempts (state);
`;

/** Lets the unique name index apply: a token's oldest schedule keeps a repeated name, and the others append their ID until the name is free. */
async function renameRepeatedTokenNames(sql: SQL): Promise<void> {
  const rows = (await sql.unsafe("SELECT id, name, created_by_token_id AS tokenId FROM schedules WHERE created_by_token_id IS NOT NULL ORDER BY id")) as { id: number; name: string; tokenId: number }[];
  const key = (tokenId: number, name: string) => JSON.stringify([tokenId, name]);
  const taken = new Set(rows.map((r) => key(r.tokenId, r.name)));
  const kept = new Set<string>();
  for (const { id, name, tokenId } of rows) {
    if (!kept.has(key(tokenId, name))) {
      kept.add(key(tokenId, name));
      continue;
    }
    let free = name;
    do free = `${free} (${id})`;
    while (taken.has(key(tokenId, free)));
    taken.add(key(tokenId, free));
    await sql.unsafe("UPDATE schedules SET name = ? WHERE id = ?", [free, id]);
  }
}

/**
 * Schema changes in order, as SQL or a function; the database records how many it has had. The first 18 are SQLite's
 * alone, and a Postgres database starts from what they make (its `baseline`). A later one runs on both, and adds: the
 * release before it goes on using the database while an update rolls out.
 */
const MIGRATIONS: (string | ((sql: SQL) => Promise<void>))[] = [
  SCHEMA,
  // UI sessions survive restarts. Only a hash of the cookie value is stored.
  `CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, identity TEXT NOT NULL, expires_at INTEGER NOT NULL);`,
  // API tokens. Only a hash of the secret is stored; revoking keeps the row, so schedules can still name their creator.
  `CREATE TABLE api_tokens (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     permissions TEXT NOT NULL,
     repositories TEXT,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     revoked_at INTEGER
   );
   CREATE UNIQUE INDEX api_tokens_active_name ON api_tokens (name) WHERE revoked_at IS NULL;
   ALTER TABLE schedules ADD COLUMN created_by_token_id INTEGER REFERENCES api_tokens(id);`,
  `ALTER TABLE api_tokens ADD COLUMN limits TEXT NOT NULL DEFAULT '{}';`,
  renameRepeatedTokenNames,
  // One name per creating token, so a retried create can find its schedule. The operator's names may repeat.
  `CREATE UNIQUE INDEX schedules_token_name ON schedules (created_by_token_id, name) WHERE created_by_token_id IS NOT NULL;`,
  // The repositories the operator put on the Releases page. Names differing only in case are one repository.
  `CREATE TABLE release_repositories (repository TEXT PRIMARY KEY COLLATE NOCASE, added_at INTEGER NOT NULL);`,
  // The GitHub App webhook's secret, which signs its deliveries, and the last delivery it signed. One row, or none while off.
  `CREATE TABLE webhook (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     secret TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     delivered_at INTEGER,
     event TEXT,
     repository TEXT
   );`,
  // A repository's automatic patch release: the days it may go without a release, when that was last checked, and
  // the last patch it cut and when.
  `ALTER TABLE release_repositories ADD COLUMN patch_after_days INTEGER;
   ALTER TABLE release_repositories ADD COLUMN patch_checked_at INTEGER;
   ALTER TABLE release_repositories ADD COLUMN patch_cut_tag TEXT;
   ALTER TABLE release_repositories ADD COLUMN patch_cut_at INTEGER;`,
  // Read newest first across all schedules or within one, including equal-time manual and scheduled runs.
  `CREATE INDEX IF NOT EXISTS occurrences_recent ON occurrences (scheduled_at DESC, id DESC);
   CREATE INDEX IF NOT EXISTS occurrences_schedule_recent ON occurrences (schedule_id, scheduled_at DESC, id DESC);`,
  // Display snapshots only. Drop or migrate these rows if the page payload changes incompatibly.
  `CREATE TABLE IF NOT EXISTS page_snapshots (
     kind TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE, source TEXT NOT NULL, answer TEXT NOT NULL,
     PRIMARY KEY (kind, repository)
   ) WITHOUT ROWID;
   CREATE TRIGGER IF NOT EXISTS forget_release AFTER DELETE ON release_repositories BEGIN
     DELETE FROM page_snapshots WHERE kind = 'release' AND repository = OLD.repository;
   END;`,
  // Staging and production runs Pipeline started that have not finished, so a failure is reported after a restart too.
  `CREATE TABLE IF NOT EXISTS deployments (
     id INTEGER PRIMARY KEY, repository TEXT NOT NULL COLLATE NOCASE, workflow TEXT NOT NULL, title TEXT NOT NULL,
     run_id INTEGER, after_run INTEGER NOT NULL, created_at INTEGER NOT NULL, checks INTEGER NOT NULL DEFAULT 0, checked_at INTEGER
   );`,
  // Hourly totals of the requests made to GitHub. No page shows them, so their writes are never published.
  `CREATE TABLE IF NOT EXISTS github_usage (
     hour INTEGER NOT NULL, cause TEXT NOT NULL, answer TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (hour, cause, answer)
   ) WITHOUT ROWID;`,
  // When each snapshot's GitHub read started. Those saved before this are the oldest, so any read replaces them.
  `ALTER TABLE page_snapshots ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;`,
  // When something last happened that an answer may not show yet, and whether anything in it was still running. The
  // list of all runs is put together from each repository's; its row only names them.
  `ALTER TABLE page_snapshots ADD COLUMN marked_at INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE page_snapshots ADD COLUMN active INTEGER NOT NULL DEFAULT 0;
   DELETE FROM page_snapshots WHERE kind = 'runs' AND repository = '';`,
  // Answers GitHub will never change, by the SHAs or run attempt they are about. The highest ID is the newest.
  `CREATE TABLE IF NOT EXISTS fixed_answers (
     id INTEGER PRIMARY KEY, repository TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL, answer TEXT NOT NULL,
     UNIQUE (repository, kind, key)
   );
   CREATE TRIGGER IF NOT EXISTS forget_fixed AFTER DELETE ON release_repositories BEGIN
     DELETE FROM fixed_answers WHERE repository = OLD.repository;
   END;`,
  // How the last look through GitHub's list of deliveries went, as JSON (`CatchUp`). A new secret starts without one.
  `ALTER TABLE webhook ADD COLUMN catch_up TEXT;`,
  // What changed, for open pages: each entry a `Change` as JSON, numbered from the one counter row in the transaction
  // that made it, so the numbers are in commit order without a gap. `database` names this log apart from any other's. A release from
  // before the log writes none, so a database that comes back from one starts a new log.
  `DROP TABLE IF EXISTS changes;
   DROP TABLE IF EXISTS change_counter;
   CREATE TABLE changes (revision INTEGER PRIMARY KEY, change TEXT NOT NULL);
   CREATE TABLE change_counter (id INTEGER PRIMARY KEY CHECK (id = 1), database TEXT NOT NULL, revision INTEGER NOT NULL);
   INSERT INTO change_counter VALUES (1, lower(hex(randomblob(12))), 0);`,
  // The running copies of Pipeline: until when each is taken to be alive, by the database's clock, and which one of
  // them does the background work (1, or null). An attempt names the copy that made it; one from before this names none.
  // Whether the App sends every event was known only to the process that asked GitHub, and copies share it.
  `CREATE TABLE IF NOT EXISTS copies (id TEXT PRIMARY KEY, expires_at BIGINT NOT NULL, lease BIGINT UNIQUE);
   ALTER TABLE attempts ADD COLUMN copy_id TEXT;
   ALTER TABLE webhook ADD COLUMN every_event BIGINT;`,
  // Sign-ins under way, each used once, and until when one process alone renews a session's provider tokens.
  `CREATE TABLE IF NOT EXISTS sign_ins (key_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, contents TEXT NOT NULL, expires_at BIGINT NOT NULL);
   ALTER TABLE sessions ADD COLUMN renewing_until BIGINT NOT NULL DEFAULT 0;`,
  // Releases, promotions and deployments started. While it has its repository's turn, of which there is one, a row names
  // the copy at work on it. `sha` and what comes with it are there from just before GitHub is asked, and the run once
  // GitHub named one. `number` orders a repository's starts, and `known` lists the runs GitHub had before this one.
  `CREATE TABLE IF NOT EXISTS starts (
     id TEXT PRIMARY KEY, repository TEXT COLLATE nocase NOT NULL, copy_id TEXT, started_at BIGINT NOT NULL,
     number BIGINT, workflow TEXT, tag TEXT, sha TEXT, known TEXT, run_id BIGINT, html_url TEXT
   );
   CREATE UNIQUE INDEX IF NOT EXISTS starts_turn ON starts (repository) WHERE copy_id IS NOT NULL;`,
  // Until when GitHub refuses an installation's requests, for every copy. Installation 0 is the App itself.
  `CREATE TABLE IF NOT EXISTS rate_limits (installation BIGINT PRIMARY KEY, ends_at BIGINT NOT NULL);`,
];

/** The number of migrations a database this release has opened has had. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** Give a database every migration it has not had. */
export async function migrate(on: Database, sql: SQL): Promise<void> {
  let version = await on.version(sql);
  if (!version && on.baseline) {
    await sql.unsafe(on.baseline.schema);
    await on.migrated(sql, (version = on.baseline.version));
  }
  // A database a later release has been at has had more than these, and keeps its number.
  while (version < SCHEMA_VERSION) {
    const migration = MIGRATIONS[version]!;
    await (typeof migration === "string" ? sql.unsafe(migration) : migration(sql));
    await on.migrated(sql, ++version);
  }
}

/** What a sign-in waits for: the provider's answer, or the app to redeem its hand-off. */
export type SignInKind = "login" | "handoff";

/** One look through GitHub's list of deliveries for those that failed. */
export type CatchUp = {
  at: number;
  /** The copy that looked. Missing from a look the release before copies made. */
  copy?: string;
  /** Why GitHub could not be asked, or null. */
  error: string | null;
  failed: number;
  /** Why every repository was read again: it was the first look, the list did not reach back to the last one, or a failed delivery was about a repository Pipeline does not know. */
  everything: "first" | "gap" | "unknown" | null;
  /** The newest delivery listed when the list was last read, and when that was. A look that failed keeps those before it. */
  seen: string | null;
  reachedAt: number | null;
};
/**
 * `caughtUp` says the copy that does the background work has looked through the deliveries, which it does first: while
 * none did that work, some may have failed. `everyEvent` is whether the App sends every event, null before GitHub was asked.
 */
export type WebhookRow = { secret: string; createdAt: number; deliveredAt: number | null; event: string | null; repository: string | null; catchUp: CatchUp | null; caughtUp: boolean; everyEvent: boolean | null };

const SCHEDULE_SELECT = `SELECT s.id, s.name, s.repository, s.workflow, s.ref, s.inputs, s.cron, s.timezone, s.enabled,
  s.cursor_at AS "cursorAt", s.next_run_at AS "nextRunAt", s.created_at AS "createdAt", s.updated_at AS "updatedAt",
  s.created_by_token_id AS "createdByTokenId", t.name AS "creatorName", t.revoked_at AS "creatorRevokedAt"
  FROM schedules s LEFT JOIN api_tokens t ON t.id = s.created_by_token_id`;
const TOKEN_COLUMNS = `id, name, permissions, repositories, limits, created_at AS "createdAt", last_used_at AS "lastUsedAt"`;
const OCCURRENCE_COLUMNS = `o.id, o.schedule_id AS "scheduleId", s.name AS "scheduleName", s.repository, o.kind, o.scheduled_at AS "scheduledAt",
  o.status, o.retry_at AS "retryAt", o.created_at AS "createdAt"`;
const ATTEMPT_COLUMNS = `a.id, a.occurrence_id AS "occurrenceId", a.state, a.request, a.created_at AS "createdAt",
  a.finished_at AS "finishedAt", a.http_status AS "httpStatus", a.error, a.run_id AS "runId", a.run_url AS "runUrl",
  a.html_url AS "htmlUrl", a.workflow_status AS "workflowStatus", a.workflow_conclusion AS "workflowConclusion",
  a.workflow_checked_at AS "workflowCheckedAt", a.reconcile_count AS "reconcileCount", a.reconciled_at AS "reconciledAt"`;

/** What a page shows of a token: itself, and its name on the schedules it created. With its ID, the token's open streams end. */
const tokenAndCreator = (id: number): Change[] => [{ resource: "tokens", id }, { resource: "schedules" }];

function schedule({ creatorName, creatorRevokedAt, ...raw }: Raw): ScheduleRow {
  return {
    ...(raw as ScheduleRow),
    inputs: JSON.parse(raw.inputs as string),
    enabled: raw.enabled === 1,
    createdByToken: creatorName === null ? null : { name: creatorName as string, revoked: creatorRevokedAt !== null },
  };
}
function token(raw: Raw): TokenRow {
  return {
    ...(raw as TokenRow),
    permissions: { ...NO_PERMISSIONS, ...JSON.parse(raw.permissions as string) },
    repositories: raw.repositories === null ? null : JSON.parse(raw.repositories as string),
    limits: JSON.parse(raw.limits as string),
  };
}
const DEPLOYMENT_COLUMNS = `id, repository, workflow, title, run_id AS "runId", after_run AS "afterRun", created_at AS "createdAt"`;

function attempt(raw: Raw): AttemptRow {
  return { ...(raw as AttemptRow), request: JSON.parse(raw.request as string) };
}

/**
 * `seen` is the event stream's revision after what happened: an answer whose request arrived no earlier shows it already.
 * An entry with `by` is news from the copy it names for the others, and pages are not told of it.
 */
export type Change = { resource: string; repository?: string; id?: number; seen?: string; by?: string };

/** The answers about a repository that are saved: its newest runs, and its release view. A `Change` names them the same. */
export const SAVED_KINDS = ["runs", "release"] as const;
export type SavedKind = (typeof SAVED_KINDS)[number];
/** The answers about a repository that cannot change: the commits between two, a tag object's commit and date, and whether a finished run deployed. */
export type FixedKind = "comparison" | "tag" | "deployment";
/** How many of each kind are kept per repository. */
const FIXED_KEPT = 20;
/** How long a saved answer is given out before GitHub is asked again: while something in it runs, and otherwise. */
const ACTIVE_ANSWER_MS = 10_000;
export const IDLE_ANSWER_MS = 60_000;
/** The second of those while webhooks are working, and so say when one no longer stands. */
export const WEBHOOK_ANSWER_MS = 10 * 60_000;
/** The answer of a row that so far only carries a mark. */
const UNREAD = "null";

/** How long a start is kept. Its run can go on for 35 days, and be run again up to 30 days after it was made. */
const START_KEPT_MS = 90 * 24 * 60 * 60_000;

/** The time a copy that has its database to itself is alive until. */
const FOREVER = Number.MAX_SAFE_INTEGER;

/** How many of the log's entries are kept. A page that last heard of an older one reads everything. */
export const CHANGES_KEPT = 10_000;

/** A transaction under way. `open` ends with it, so work it left behind does not take it for its own. */
type Transaction = { sql: SQL; open: boolean; /** What it changed, each once. */ changes: Map<string, Change>; /** What to tell the listener. */ outcomes: Outcome[] };

/**
 * Persistence through Bun's SQL client, on SQLite or Postgres. Every state transition that guards against duplicate dispatch is a
 * single guarded write. A write that open pages show enters the change log in its own transaction.
 */
export class Store {
  /** Hears each outcome once, after its write commits. A throwing listener never fails the write. */
  onOutcome?: (outcome: Outcome) => void;
  private readonly transaction = new AsyncLocalStorage<Transaction>();

  /** Names this process among the copies of Pipeline that use the database. */
  readonly copy = randomUUID();
  /** The starts this process is at work on. */
  private readonly starting = new Set<string>();
  /** Names this database's change log, so its revisions are not compared with another's. */
  database = "";

  private constructor(private readonly on: Database) {}

  static async open(on: Database): Promise<Store> {
    try {
      return await Store.ready(on);
    } catch (err) {
      await on.close().catch(() => {});
      throw err;
    }
  }

  private static async ready(on: Database): Promise<Store> {
    await on.open();
    await on.transaction(async (sql) => {
      await migrate(on, sql);
      if (on.alone) await sql.unsafe("DELETE FROM copies");
    }, true);
    const store = new Store(on);
    store.database = ((await store.get("SELECT database FROM change_counter")) as { database: string }).database;
    return store;
  }

  /** The connection to the database, for tests. */
  get db(): SQL {
    return this.on.db;
  }

  /** Whether this is the only copy there can be. */
  get alone(): boolean {
    return this.on.alone;
  }

  /** Call `heard` when another copy has added to the change log, with its newest entry, or without when some of that may have gone unheard. */
  listen(heard: (revision?: number) => void): Promise<void> {
    return this.on.listen((message) => {
      const [revision, copy] = message?.split(" ") ?? [];
      if (copy !== this.copy) heard(revision === undefined ? undefined : Number(revision));
    });
  }

  /** This copy is gone from here on, and another need not wait to take over. If the database can't be told, it finds out in time. */
  async close(): Promise<void> {
    await this.run("DELETE FROM copies WHERE id = ?", this.copy).catch(() => {});
    await this.on.close();
  }

  /** One statement: part of the caller's transaction, or on its own. */
  query(text: string, values: unknown[]): Promise<Rows> {
    const tx = this.transaction.getStore();
    return tx?.open ? this.on.send(tx.sql, text, values) : this.on.statement(text, values);
  }

  private async all(text: string, ...values: unknown[]): Promise<Raw[]> {
    return [...(await this.query(text, values))];
  }

  private async get(text: string, ...values: unknown[]): Promise<Raw | null> {
    return (await this.query(text, values))[0] ?? null;
  }

  /** The number of rows it wrote. */
  private async run(text: string, ...values: unknown[]): Promise<number> {
    return (await this.query(text, values)).count;
  }

  /**
   * Run `fn` in a transaction holding the database's write lock, so concurrent ticks and processes serialize. Called
   * inside another, it is part of that one. Other writes wait meanwhile, so `fn` asks nothing of the network.
   */
  async locked<T>(fn: () => Promise<T>): Promise<T> {
    if (this.transaction.getStore()?.open) return fn();
    const { result, outcomes } = await this.on.transaction(async (sql) => {
      const tx: Transaction = { sql, open: true, changes: new Map(), outcomes: [] };
      try {
        return await this.transaction.run(tx, async () => {
          const result = await fn();
          await this.logChanges([...tx.changes.keys()]);
          return { result, outcomes: tx.outcomes };
        });
      } finally {
        tx.open = false;
      }
    });
    for (const outcome of outcomes) this.tell(outcome);
    return result;
  }

  // The change log

  /** Enter these in the log when the transaction commits. */
  private changed(...changes: Change[]): void {
    const tx = this.transaction.getStore()!;
    for (const change of changes) tx.changes.set(JSON.stringify(change), change);
  }

  /** One write that open pages show, and what they are to read again if it wrote anything. The number of rows it wrote. */
  private write(changes: Change[], text: string, ...values: unknown[]): Promise<number> {
    return this.locked(async () => {
      const count = await this.run(text, ...values);
      if (count) this.changed(...changes);
      return count;
    });
  }

  private async logChanges(entries: string[]): Promise<void> {
    if (!entries.length) return;
    const { revision } = (await this.get("UPDATE change_counter SET revision = revision + ? RETURNING revision", entries.length)) as { revision: number };
    for (const [i, entry] of entries.entries()) await this.run("INSERT INTO changes (revision, change) VALUES (?, ?)", revision - entries.length + 1 + i, entry);
    await this.run("DELETE FROM changes WHERE revision <= ?", revision - CHANGES_KEPT);
    await this.on.ring(this.transaction.getStore()!.sql, `${revision} ${this.copy}`);
  }

  /** Log something that happened without a write that says so, such as a delivery or a run's progress. */
  async record(changes: Change[]): Promise<void> {
    if (changes.length) await this.locked(async () => this.changed(...changes));
  }

  /** The number of the log's newest entry. */
  async revision(): Promise<number> {
    return ((await this.get("SELECT revision FROM change_counter")) as { revision: number }).revision;
  }

  /** The log's entries after `since` up to `through`, oldest first and each once; null when it does not have them all, or never had that `since`. */
  async changesBetween(since: number, through: number): Promise<Change[] | null> {
    if (since === through) return [];
    const rows = await this.all("SELECT change FROM changes WHERE revision > ? AND revision <= ? ORDER BY revision", since, through);
    return rows.length === through - since ? [...new Set(rows.map((r) => r.change as string))].map((change) => JSON.parse(change)) : null;
  }

  // Copies

  /**
   * Say that this copy is alive for another `lifeMs`, and clear up after those that are not: their rows go, one of the
   * others takes over the background work, and that one marks the attempts they left pending unknown, for they may or
   * may not have reached GitHub. How many it marked, and whether the background work is this copy's. The turns they had
   * at starting a release end as well, and so do this copy's own that the database could not be told the end of.
   */
  renew(lifeMs: number, now: number): Promise<{ leads: boolean; abandoned: number }> {
    return this.locked(async () => {
      const { time } = (await this.get(`SELECT ${this.on.clock} AS time`)) as { time: number };
      // Alone it never expires, so a tick with nothing to do writes nothing.
      const [until, before] = this.on.alone ? [FOREVER, FOREVER] : [time + lifeMs, time - lifeMs];
      await this.run("INSERT INTO copies (id, expires_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at WHERE copies.expires_at <> excluded.expires_at", this.copy, until);
      await this.run("DELETE FROM copies WHERE expires_at <= ?", time);
      await this.endTurns(now, `(copy_id NOT IN (SELECT id FROM copies) OR (copy_id = ? AND id NOT IN (SELECT value FROM ${this.on.entries("?")})))`, this.copy, JSON.stringify([...this.starting]));
      await this.run("UPDATE copies SET lease = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM copies WHERE lease = 1)", this.copy);
      if (!(await this.leads())) return { leads: false, abandoned: 0 };
      // One without a copy is from the release before copies, which may still be running and at work on a new one.
      const ids = (await this.all(
        `UPDATE attempts SET state = 'unknown', finished_at = ?,
           error = 'Service stopped before the dispatch outcome was recorded'
         WHERE state = 'pending' AND (copy_id NOT IN (SELECT id FROM copies) OR (copy_id IS NULL AND created_at <= ?)) RETURNING id`,
        now, before,
      )) as { id: number }[];
      for (const { id } of ids) {
        await this.attemptChanged(id);
        await this.emit(id, (subject) => ({ ...subject, type: "needs_review", attemptId: id }));
      }
      return { leads: true, abandoned: ids.length };
    });
  }

  /** Whether the background work is this copy's to do now. Asked before each piece of it: a copy that was paused, or cut off, may have lost it meanwhile. */
  async leads(): Promise<boolean> {
    return (await this.get(`SELECT 1 AS yes FROM copies WHERE id = ? AND lease = 1 AND expires_at > ${this.on.clock}`, this.copy)) !== null;
  }

  // Starts of releases, promotions and deployments

  /** Take the repository's turn for the start `id`, unless another start has it. */
  async takeTurn(id: string, repository: string, now: number): Promise<boolean> {
    this.starting.add(id);
    let taken = false;
    try {
      taken = (await this.run("INSERT INTO starts (id, repository, copy_id, started_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", id, repository, this.copy, now)) > 0;
      return taken;
    } finally {
      if (!taken) this.starting.delete(id);
    }
  }

  /** Save what GitHub is about to be asked to start. False when the turn is over, as this copy was taken for dead: then it is not to be asked. */
  async saveStart(id: string, { workflow, tag, sha, known }: StartFields, now: number): Promise<boolean> {
    return this.locked(async () => {
      await this.run("DELETE FROM starts WHERE copy_id IS NULL AND started_at < ?", now - START_KEPT_MS);
      return (await this.run(
        `UPDATE starts SET number = (SELECT COALESCE(MAX(s.number), 0) + 1 FROM starts s WHERE s.repository = starts.repository),
           workflow = ?, tag = ?, sha = ?, known = ?, started_at = ? WHERE id = ? AND copy_id IS NOT NULL`,
        workflow, tag, sha, JSON.stringify(known), now, id,
      )) > 0;
    });
  }

  /** The run GitHub named for it. Kept from a copy taken for dead too, whose start it still is. */
  async saveStartedRun(id: string, run: ReleaseRun): Promise<void> {
    await this.run("UPDATE starts SET run_id = ?, html_url = ? WHERE id = ?", run.id, run.htmlUrl, id);
  }

  /** GitHub started nothing. */
  async forgetStart(id: string): Promise<void> {
    await this.run("DELETE FROM starts WHERE id = ?", id);
  }

  /** The start is done with. If the database can't be told, the next `renew` ends its turn. */
  async endTurn(id: string, now: number): Promise<void> {
    this.starting.delete(id);
    await this.locked(() => this.endTurns(now, "id = ?", id));
  }

  /** Whether GitHub started what it may have been asked to is told by its list, which from now on is given time to show it. */
  private async endTurns(now: number, which: string, ...values: unknown[]): Promise<void> {
    await this.run(`DELETE FROM starts WHERE sha IS NULL AND copy_id IS NOT NULL AND ${which}`, ...values);
    await this.run(`UPDATE starts SET copy_id = NULL, started_at = ? WHERE copy_id IS NOT NULL AND ${which}`, now, ...values);
  }

  /** What was started for a tag of a workflow, newest first. */
  async startsOf(repository: string, workflow: string, tag: string): Promise<StartRow[]> {
    const rows = await this.all(`SELECT sha, known, run_id AS "runId", html_url AS "htmlUrl", started_at AS at FROM starts WHERE repository = ? AND workflow = ? AND tag = ? ORDER BY number DESC`, repository, workflow, tag);
    return rows.map(({ sha, known, runId, htmlUrl, at }) => ({ sha, known: JSON.parse(known as string), run: runId === null ? null : { id: runId, htmlUrl }, at }) as StartRow);
  }

  // GitHub usage

  /** GitHub refuses an installation's requests until `endsAt`. The latest such time stands. */
  async limit(installation: number, endsAt: number): Promise<void> {
    await this.write([{ resource: "limits", by: this.copy }], `INSERT INTO rate_limits (installation, ends_at) VALUES (?, ?)
      ON CONFLICT (installation) DO UPDATE SET ends_at = excluded.ends_at WHERE rate_limits.ends_at < excluded.ends_at`, installation, endsAt);
  }

  /** The limits in effect. */
  async limits(now: number): Promise<{ installation: number; endsAt: number }[]> {
    return await this.all(`SELECT installation, ends_at AS "endsAt" FROM rate_limits WHERE ends_at > ?`, now) as { installation: number; endsAt: number }[];
  }

  /** Add counts to their hours' totals, and drop the hours before `keepSince`. */
  async addUsage(rows: Iterable<UsageRow>, keepSince: number): Promise<void> {
    await this.locked(async () => {
      for (const { hour, cause, answer, n } of rows) {
        await this.run("INSERT INTO github_usage (hour, cause, answer, n) VALUES (?, ?, ?, ?) ON CONFLICT (hour, cause, answer) DO UPDATE SET n = github_usage.n + excluded.n", hour, cause, answer, n);
      }
      await this.run("DELETE FROM github_usage WHERE hour < ?", keepSince);
    });
  }

  /** The totals of the hours that start after `after`, oldest first. */
  async usageSince(after: number): Promise<UsageRow[]> {
    return await this.all("SELECT hour, cause, answer, n FROM github_usage WHERE hour > ? ORDER BY hour, cause, answer", after) as UsageRow[];
  }

  // Sign-ins and sessions

  /** Drop the sessions and sign-ins that have expired. */
  async dropExpired(now: number): Promise<void> {
    await this.run("DELETE FROM sessions WHERE expires_at <= ?", now);
    await this.run("DELETE FROM sign_ins WHERE expires_at <= ?", now);
  }

  /** Keep a sign-in until it is taken or expires, in place of the oldest of its kind past `most`. */
  async saveSignIn(kind: SignInKind, keyHash: string, contents: string, expiresAt: number, now: number, most: number): Promise<void> {
    await this.locked(async () => {
      await this.dropExpired(now);
      await this.run(`DELETE FROM sign_ins WHERE kind = ?1 AND key_hash NOT IN (
        SELECT key_hash FROM sign_ins WHERE kind = ?1 ORDER BY expires_at DESC LIMIT ?2)`, kind, most - 1);
      await this.run("INSERT INTO sign_ins (key_hash, kind, contents, expires_at) VALUES (?, ?, ?, ?)", keyHash, kind, contents, expiresAt);
    });
  }

  /** The contents of a sign-in, which nobody gets again; null when there is none, or it expired. */
  async takeSignIn(kind: SignInKind, keyHash: string, now: number): Promise<string | null> {
    const row = await this.get(`DELETE FROM sign_ins WHERE key_hash = ? AND kind = ? RETURNING contents, expires_at AS "expiresAt"`, keyHash, kind) as { contents: string; expiresAt: number } | null;
    return row && row.expiresAt > now ? row.contents : null;
  }

  /** Stores a session and drops expired ones. */
  async insertSession(idHash: string, identity: string, expiresAt: number, now: number): Promise<void> {
    await this.dropExpired(now);
    await this.run("INSERT INTO sessions (id_hash, identity, expires_at) VALUES (?, ?, ?)", idHash, identity, expiresAt);
  }

  /** The session's identity JSON, or null when it is unknown or expired. */
  async getSession(idHash: string, now: number): Promise<string | null> {
    const row = await this.get("SELECT identity FROM sessions WHERE id_hash = ? AND expires_at > ?", idHash, now) as { identity: string } | null;
    return row?.identity ?? null;
  }

  /** Replace a live session's identity JSON, only while it is still `was` when that is given. True when it did. */
  async updateSessionIdentity(idHash: string, identity: string, now: number, was: string | null = null): Promise<boolean> {
    return (await this.run("UPDATE sessions SET identity = ?1 WHERE id_hash = ?2 AND expires_at > ?3 AND identity = COALESCE(?4, identity)", identity, idHash, now, was)) === 1;
  }

  /** Be the one to renew a session's provider tokens until `until`. False when another is, or the session is no longer `was`. */
  async claimRenewal(idHash: string, was: string, now: number, until: number): Promise<boolean> {
    return (await this.run("UPDATE sessions SET renewing_until = ? WHERE id_hash = ? AND identity = ? AND expires_at > ? AND renewing_until <= ?", until, idHash, was, now, now)) === 1;
  }

  /** Give up the claim made `until` then, so the next request need not wait for it. */
  async releaseRenewal(idHash: string, until: number): Promise<void> {
    await this.run("UPDATE sessions SET renewing_until = 0 WHERE id_hash = ? AND renewing_until = ?", idHash, until);
  }

  /** End a session the provider refused, unless it is no longer `was` or is being renewed. True when it ended. */
  async endRefusedSession(idHash: string, was: string, now: number): Promise<boolean> {
    return (await this.run("DELETE FROM sessions WHERE id_hash = ? AND identity = ? AND renewing_until <= ?", idHash, was, now)) === 1;
  }

  /** Move a live session's expiry out to `expiresAt`, unless it already runs past `unless`. True when it moved. */
  async renewSession(idHash: string, now: number, expiresAt: number, unless: number): Promise<boolean> {
    return (await this.run("UPDATE sessions SET expires_at = ? WHERE id_hash = ? AND expires_at > ? AND expires_at <= ?", expiresAt, idHash, now, unless)) === 1;
  }

  async deleteSession(idHash: string): Promise<void> {
    await this.run("DELETE FROM sessions WHERE id_hash = ?", idHash);
  }

  // API tokens: every read and write below sees only unrevoked tokens.

  async listTokens(): Promise<TokenRow[]> {
    return (await this.all(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE revoked_at IS NULL ORDER BY name, id`)).map((r) => token(r));
  }

  async getToken(id: number): Promise<TokenRow | null> {
    const raw = await this.get(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE id = ? AND revoked_at IS NULL`, id);
    return raw ? token(raw) : null;
  }

  async tokenByHash(hash: string): Promise<TokenRow | null> {
    const raw = await this.get(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL`, hash);
    return raw ? token(raw) : null;
  }

  async insertToken(f: TokenFields, hash: string, now: number): Promise<TokenRow> {
    return this.locked(async () => {
      const raw = await this.get(
        `INSERT INTO api_tokens (name, token_hash, permissions, repositories, limits, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${TOKEN_COLUMNS}`,
        f.name, hash, JSON.stringify(f.permissions), f.repositories && JSON.stringify(f.repositories), JSON.stringify(f.limits), now,
      );
      this.changed({ resource: "tokens" });
      return token(raw!);
    });
  }

  async updateToken(id: number, f: TokenFields): Promise<void> {
    await this.write(tokenAndCreator(id),
      "UPDATE api_tokens SET name = ?, permissions = ?, repositories = ?, limits = ? WHERE id = ? AND revoked_at IS NULL",
      f.name, JSON.stringify(f.permissions), f.repositories && JSON.stringify(f.repositories), JSON.stringify(f.limits), id,
    );
  }

  async setTokenHash(id: number, hash: string): Promise<void> {
    await this.write([{ resource: "tokens", id }], "UPDATE api_tokens SET token_hash = ? WHERE id = ? AND revoked_at IS NULL", hash, id);
  }

  /**
   * The time to give a GitHub read that starts now: after whatever is saved, so that its answer replaces that, and
   * after the mark it answers. Usually it is just `now`.
   */
  async readStart(kind: SavedKind, repository: string, now: number): Promise<number> {
    const row = await this.get(`SELECT ${this.on.greatest}(checked_at, marked_at + 1) AS after FROM page_snapshots WHERE kind = ? AND repository = ?`, kind, repository) as { after: number } | null;
    return Math.max(now, row?.after ?? 0);
  }

  /**
   * Save an answer unless one whose GitHub read (`checkedAt`) started later is there: reads can finish out of order.
   * `active` says something in it is still running. `outdated` saves it marked, for a read overtaken by a change.
   * A release view is saved only for a repository on the Releases page.
   */
  async remember(source: string, kind: SavedKind, repository: string, answer: { checkedAt: string }, { active, outdated }: { active: boolean; outdated: boolean }): Promise<void> {
    const checkedAt = Date.parse(answer.checkedAt);
    // In a transaction, so the repository does not leave the page between its being looked for and the answer's being saved.
    await this.locked(() => this.run(`INSERT INTO page_snapshots (kind, repository, source, answer, checked_at, active, marked_at)
      SELECT ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ? = 'runs' OR EXISTS (SELECT 1 FROM release_repositories WHERE repository = ?)
      ON CONFLICT (kind, repository) DO UPDATE SET source = excluded.source, answer = excluded.answer, checked_at = excluded.checked_at,
        active = excluded.active, marked_at = ${this.on.greatest}(page_snapshots.marked_at, excluded.marked_at)
      WHERE page_snapshots.checked_at <= excluded.checked_at`, kind, repository, source, JSON.stringify(answer), checkedAt, active ? 1 : 0, outdated ? checkedAt : 0, kind, repository));
  }

  /**
   * Something happened in a repository: these of its saved answers need reading again, and so does its release view if
   * it is on the Releases page and has none yet. The mark is later than any read that has started, so only one after it clears it.
   */
  async markSaved(source: string, kinds: SavedKind[], repository: string, now: number): Promise<void> {
    await this.locked(async () => {
      this.changed(...kinds.map((resource) => ({ resource, repository, by: this.copy })));
      if (kinds.includes("release")) await this.run(`INSERT INTO page_snapshots (kind, repository, source, answer)
        SELECT 'release', repository, ?, ? FROM release_repositories WHERE repository = ? ON CONFLICT DO NOTHING`, source, UNREAD, repository);
      await this.run(`UPDATE page_snapshots SET marked_at = ${this.on.greatest}(?, checked_at, marked_at + 1) WHERE repository = ? AND kind IN (SELECT value FROM ${this.on.entries("?")})`, now, repository, JSON.stringify(kinds));
    });
  }

  /** The saved answers marked since their read started. */
  async markedAnswers(source: string): Promise<{ kind: SavedKind; repository: string }[]> {
    return await this.all("SELECT kind, repository FROM page_snapshots WHERE source = ? AND marked_at > 0 AND marked_at >= checked_at", source) as { kind: SavedKind; repository: string }[];
  }

  /** The repositories something is saved of, and those on the Releases page. */
  async knownRepositories(source: string): Promise<string[]> {
    return (await this.all("SELECT repository FROM release_repositories UNION SELECT repository FROM page_snapshots WHERE source = ? AND repository <> ''", source) as { repository: string }[]).map((r) => r.repository);
  }

  /** Nothing of this repository is to be read again. */
  async unmark(repository: string): Promise<void> {
    await this.run("UPDATE page_snapshots SET marked_at = 0 WHERE repository = ?", repository);
  }

  /** A saved answer that may stand for reading GitHub: nothing marked it since, and it is young enough, `idleMs` with nothing in it running. */
  async currentAnswer(source: string, kind: SavedKind, repository: string, now: number, idleMs: number): Promise<unknown> {
    const row = await this.get(`SELECT answer, checked_at AS "checkedAt", active FROM page_snapshots WHERE kind = ? AND repository = ? AND source = ? AND checked_at > marked_at`, kind, repository, source) as { answer: string; checkedAt: number; active: number } | null;
    // Dated further ahead than its lifetime, it was read before the clock was set back, and its age is unknown.
    return row && Math.abs(now - row.checkedAt) < (row.active ? ACTIVE_ANSWER_MS : idleMs) ? JSON.parse(row.answer) : null;
  }

  /** The saved run lists, however old: one repository's, or those of every repository `rememberAllRuns` named. */
  async savedRuns(source: string, repository: string): Promise<unknown[]> {
    const rows = await this.all(`SELECT answer FROM page_snapshots WHERE kind = 'runs' AND source = ?1 AND repository <> '' AND (repository = ?2 OR (?2 = '' AND repository IN (
        SELECT value FROM page_snapshots a, ${this.on.entries("a.answer")} WHERE a.kind = 'runs' AND a.repository = '' AND a.source = ?1)))`, source, repository) as { answer: string }[];
    return rows.map((row) => JSON.parse(row.answer));
  }

  /** Every one of these repositories has a saved run list, and together they are the list of all runs. */
  async rememberAllRuns(source: string, repositories: string[]): Promise<void> {
    await this.run(`INSERT INTO page_snapshots (kind, repository, source, answer) VALUES ('runs', '', ?, ?)
      ON CONFLICT (kind, repository) DO UPDATE SET source = excluded.source, answer = excluded.answer
      WHERE page_snapshots.source <> excluded.source OR page_snapshots.answer <> excluded.answer`, source, JSON.stringify(repositories));
  }

  /** A repository's saved release view, however old; null without one. */
  async savedRelease(source: string, repository: string): Promise<unknown> {
    const row = await this.get("SELECT answer FROM page_snapshots WHERE kind = 'release' AND repository = ? AND source = ?", repository, source) as { answer: string } | null;
    return row && JSON.parse(row.answer);
  }

  /** The Releases page's repositories and the saved view of each that has one, however old. */
  async releasePage(source: string): Promise<{ repositories: string[]; known: Record<string, unknown> }> {
    const rows = await this.all(`SELECT r.repository, s.answer FROM release_repositories r
      LEFT JOIN page_snapshots s ON s.kind = 'release' AND s.repository = r.repository AND s.source = ? AND s.answer <> ?
      ORDER BY r.repository`, source, UNREAD) as { repository: string; answer: string | null }[];
    return {
      repositories: rows.map((r) => r.repository),
      known: Object.fromEntries(rows.flatMap((r) => r.answer ? [[r.repository, JSON.parse(r.answer)]] : [])),
    };
  }

  /** A saved answer that cannot change, or undefined. */
  async fixedAnswer(source: string, kind: FixedKind, repository: string, key: string): Promise<unknown> {
    const row = await this.get("SELECT answer FROM fixed_answers WHERE repository = ? AND kind = ? AND key = ? AND source = ?", repository, kind, key, source) as { answer: string } | null;
    return row ? JSON.parse(row.answer) : undefined;
  }

  /** Save an answer that cannot change, for a repository on the Releases page, in place of the oldest past the limit. */
  async keepFixed(source: string, kind: FixedKind, repository: string, key: string, answer: unknown): Promise<void> {
    await this.locked(async () => {
      await this.run("DELETE FROM fixed_answers WHERE repository = ? AND kind = ? AND key = ?", repository, kind, key);
      await this.run(`INSERT INTO fixed_answers (repository, kind, key, source, answer)
        SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM release_repositories WHERE repository = ?1)`, repository, kind, key, source, JSON.stringify(answer));
      await this.run(`DELETE FROM fixed_answers WHERE repository = ?1 AND kind = ?2 AND id NOT IN (
        SELECT id FROM fixed_answers WHERE repository = ?1 AND kind = ?2 ORDER BY id DESC LIMIT ?3)`, repository, kind, FIXED_KEPT);
    });
  }

  /** Write one repository's row on the Releases page, logged as that row spells its name. False when there is none. */
  private releaseWrite(text: string, ...values: unknown[]): Promise<boolean> {
    return this.locked(async () => {
      const row = (await this.get(`${text} RETURNING repository`, ...values)) as { repository: string } | null;
      if (row) this.changed({ resource: "releases", repository: row.repository });
      return row !== null;
    });
  }

  /** The repositories on the Releases page, by name. */
  async listReleaseRepositories(): Promise<string[]> {
    return (await this.all("SELECT repository FROM release_repositories ORDER BY repository COLLATE NOCASE") as { repository: string }[]).map((r) => r.repository);
  }

  /** Adding one already there keeps it, with the spelling given now. */
  async addReleaseRepository(repository: string, now: number): Promise<void> {
    await this.releaseWrite("INSERT INTO release_repositories (repository, added_at) VALUES (?, ?) ON CONFLICT (repository) DO UPDATE SET repository = excluded.repository", repository, now);
  }

  async removeReleaseRepository(repository: string): Promise<boolean> {
    return this.releaseWrite("DELETE FROM release_repositories WHERE repository = ?", repository);
  }

  /** The days a repository on the Releases page may go without a release before a patch is cut; null when off. */
  async patchAfterDays(repository: string): Promise<number | null> {
    return (await this.get("SELECT patch_after_days AS days FROM release_repositories WHERE repository = ?", repository) as { days: number | null } | null)?.days ?? null;
  }

  /** Changing the days has the next tick check again. False when the repository is not on the page. */
  async setPatchAfterDays(repository: string, days: number | null): Promise<boolean> {
    return this.releaseWrite("UPDATE release_repositories SET patch_after_days = ?, patch_checked_at = NULL WHERE repository = ?", days, repository);
  }

  /** The automatic patch last cut for a repository and when, or null. */
  async patchCut(repository: string): Promise<{ tag: string; at: number } | null> {
    const row = await this.get("SELECT patch_cut_tag AS tag, patch_cut_at AS at FROM release_repositories WHERE repository = ?", repository) as { tag: string | null; at: number | null } | null;
    return row?.tag && row.at !== null ? { tag: row.tag, at: row.at } : null;
  }

  async recordPatchCut(repository: string, tag: string, at: number): Promise<void> {
    await this.releaseWrite("UPDATE release_repositories SET patch_cut_tag = ?, patch_cut_at = ? WHERE repository = ?", tag, at, repository);
  }

  /** The next repository with an automatic patch release last checked at or before `before`, now marked checked at `now`; null when there is none. */
  async claimPatchCheck(before: number, now: number): Promise<{ repository: string; days: number } | null> {
    return await this.get(`UPDATE release_repositories SET patch_checked_at = ? WHERE repository = (SELECT MIN(repository) FROM release_repositories
      WHERE patch_after_days IS NOT NULL AND (patch_checked_at IS NULL OR patch_checked_at <= ?)) RETURNING repository, patch_after_days AS days`, now, before) as { repository: string; days: number } | null;
  }

  /** The webhook's secret, its last delivery and the last catch-up; null while it is off. */
  async getWebhook(): Promise<WebhookRow | null> {
    const row = await this.get(`SELECT secret, created_at AS "createdAt", delivered_at AS "deliveredAt", event, repository, catch_up AS "catchUp", every_event AS "everyEvent",
      (SELECT id FROM copies WHERE lease = 1) AS leader FROM webhook`) as Raw | null;
    if (!row) return null;
    const { leader, everyEvent, ...rest } = row;
    const catchUp = JSON.parse((row.catchUp as string | null) ?? "null") as CatchUp | null;
    return { ...rest, catchUp, caughtUp: leader !== null && catchUp?.copy === leader, everyEvent: everyEvent === null ? null : everyEvent === 1 } as WebhookRow;
  }

  async deleteWebhook(): Promise<void> {
    await this.write([{ resource: "webhook" }], "DELETE FROM webhook");
  }

  /** What a look for the webhook with this secret found. One turned off or given a new secret meanwhile is another, which it says nothing of. Nor is it kept once another copy looks. */
  async recordCatchUp(secret: string, catchUp: CatchUp): Promise<void> {
    await this.locked(async () => {
      if (await this.leads()) await this.write([{ resource: "webhook" }], "UPDATE webhook SET catch_up = ? WHERE secret = ?", JSON.stringify(catchUp), secret);
    });
  }

  /** Whether the App sends every event, as GitHub just said. */
  async recordEveryEvent(every: boolean): Promise<void> {
    await this.write([{ resource: "webhook" }], "UPDATE webhook SET every_event = ?1 WHERE every_event IS DISTINCT FROM ?1", every ? 1 : 0);
  }

  /** A new secret replaces the old one, and with it the record of deliveries signed by the old one. */
  async setWebhookSecret(secret: string, now: number): Promise<void> {
    await this.locked(async () => {
      await this.deleteWebhook();
      await this.write([{ resource: "webhook" }], "INSERT INTO webhook (id, secret, created_at) VALUES (1, ?, ?)", secret, now);
    });
  }

  async recordDelivery(event: string, repository: string | null, now: number): Promise<void> {
    await this.write([{ resource: "webhook" }, ...(repository ? [{ resource: "reads", repository, by: this.copy }] : [])], "UPDATE webhook SET delivered_at = ?, event = ?, repository = ?", now, event, repository);
  }

  async revokeToken(id: number, now: number): Promise<boolean> {
    return (await this.write(tokenAndCreator(id), "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now, id)) === 1;
  }

  /** Record a use, unless one was recorded within the interval. Most uses were, and then nothing waits for the write lock. */
  async touchToken({ id, lastUsedAt }: Pick<TokenRow, "id" | "lastUsedAt">, now: number, minIntervalMs: number): Promise<void> {
    if (lastUsedAt !== null && lastUsedAt > now - minIntervalMs) return;
    await this.write([{ resource: "tokens" }], "UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)", now, id, now - minIntervalMs);
  }

  // Schedules

  async listSchedules(): Promise<ScheduleRow[]> {
    return (await this.all(`${SCHEDULE_SELECT} ORDER BY s.name, s.id`)).map((r) => schedule(r));
  }

  /** Include missing next times so advance can recompute them under the schedule lock. */
  async enabledScheduleIds(through: number): Promise<number[]> {
    return (await this.all("SELECT id FROM schedules WHERE enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)", through) as { id: number }[]).map((r) => r.id);
  }

  async getSchedule(id: number): Promise<ScheduleRow | null> {
    const raw = await this.get(`${SCHEDULE_SELECT} WHERE s.id = ?`, id);
    return raw ? schedule(raw) : null;
  }

  /** The schedule this token created under this name; the index allows at most one. */
  async tokenScheduleNamed(tokenId: number, name: string): Promise<ScheduleRow | null> {
    const raw = await this.get(`${SCHEDULE_SELECT} WHERE s.created_by_token_id = ? AND s.name = ?`, tokenId, name);
    return raw ? schedule(raw) : null;
  }

  async countTokenSchedules(tokenId: number): Promise<number> {
    return (await this.get("SELECT COUNT(*) AS n FROM schedules WHERE created_by_token_id = ?", tokenId) as { n: number }).n;
  }

  insertSchedule(f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number, createdByTokenId: number | null): Promise<number> {
    return this.locked(async () => {
      const { id } = (await this.get(
        `INSERT INTO schedules (name, repository, workflow, ref, inputs, cron, timezone, enabled, cursor_at, next_run_at, created_at, updated_at, created_by_token_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?) RETURNING id`,
        f.name, f.repository, f.workflow, f.ref, JSON.stringify(f.inputs), f.cron, f.timezone, cursorAt, nextRunAt, now, now, createdByTokenId,
      )) as { id: number };
      this.changed({ resource: "schedules", id });
      return id;
    });
  }

  async updateSchedule(id: number, f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number): Promise<void> {
    await this.write([{ resource: "schedules", id }],
      `UPDATE schedules SET name = ?, repository = ?, workflow = ?, ref = ?, inputs = ?, cron = ?, timezone = ?,
         cursor_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      f.name, f.repository, f.workflow, f.ref, JSON.stringify(f.inputs), f.cron, f.timezone, cursorAt, nextRunAt, now, id,
    );
  }

  async setEnabled(id: number, enabled: boolean, cursorAt: number, nextRunAt: number | null, now: number): Promise<void> {
    await this.write([{ resource: "schedules", id }], "UPDATE schedules SET enabled = ?, cursor_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?", enabled ? 1 : 0, cursorAt, nextRunAt, now, id);
  }

  async advanceCursor(id: number, cursorAt: number, nextRunAt: number | null): Promise<void> {
    await this.write([{ resource: "schedules", id }], "UPDATE schedules SET cursor_at = ?, next_run_at = ? WHERE id = ?", cursorAt, nextRunAt, id);
  }

  async deleteSchedule(id: number): Promise<boolean> {
    return (await this.write([{ resource: "schedules", id }], "DELETE FROM schedules WHERE id = ?", id)) === 1;
  }

  // Occurrences

  /** Insert an occurrence identified by (schedule, kind, instant). Returns null if it already exists. */
  insertOccurrence(scheduleId: number, kind: OccurrenceKind, at: number, status: OccurrenceStatus, now: number): Promise<number | null> {
    return this.locked(async () => {
      const row = (await this.get(
        `INSERT INTO occurrences (schedule_id, kind, scheduled_at, status, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (schedule_id, kind, scheduled_at) DO NOTHING RETURNING id`,
        scheduleId, kind, at, status, now,
      )) as { id: number } | null;
      if (row) this.changed({ resource: "attempts", id: scheduleId });
      return row?.id ?? null;
    });
  }

  async latestManualAt(scheduleId: number): Promise<number | null> {
    return (await this.get("SELECT MAX(scheduled_at) AS at FROM occurrences WHERE schedule_id = ? AND kind = 'manual'", scheduleId) as { at: number | null }).at;
  }

  /**
   * Atomically move a claimed occurrence to attempted and persist the outbound attempt intent,
   * snapshotting the schedule's current request. Returns null when the occurrence is not claimable.
   */
  async beginAttempt(occurrenceId: number, now: number): Promise<ClaimedAttempt | null> {
    return this.locked(async () => {
      const moved = await this.run(
        `UPDATE occurrences SET status = 'attempted', retry_at = NULL
         WHERE id = ? AND status = 'claimed' AND (retry_at IS NULL OR retry_at <= ?)`,
        occurrenceId, now,
      );
      if (moved !== 1) return null;
      const s = (await this.get("SELECT s.repository, s.workflow, s.ref, s.inputs FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?", occurrenceId))!;
      const request: DispatchRequest = {
        repository: s.repository as string,
        workflow: s.workflow as string,
        ref: s.ref as string,
        inputs: JSON.parse(s.inputs as string),
      };
      const { id } = (await this.get("INSERT INTO attempts (occurrence_id, state, request, created_at, copy_id) VALUES (?, 'pending', ?, ?, ?) RETURNING id", occurrenceId, JSON.stringify(request), now, this.copy)) as { id: number };
      await this.attemptChanged(id);
      return { attemptId: id, occurrenceId, request };
    });
  }

  /**
   * Record the dispatch outcome. A retryable outcome hands the occurrence back for a later attempt. False, and nothing
   * is changed, when the attempt is no longer this copy's and pending: it was recorded, or this copy was taken for dead.
   */
  finishAttempt(attemptId: number, outcome: AttemptOutcome, now: number): Promise<boolean> {
    return this.locked(async () => {
      const finished = await this.run(
        `UPDATE attempts SET state = ?, http_status = ?, error = ?, run_id = ?, run_url = ?, html_url = ?, finished_at = ?
         WHERE id = ? AND state = 'pending' AND copy_id = ?`,
        outcome.state, outcome.httpStatus ?? null, outcome.error ?? null, outcome.runId ?? null, outcome.runUrl ?? null, outcome.htmlUrl ?? null, now, attemptId, this.copy,
      );
      if (!finished) return false;
      if (outcome.retryAt !== undefined) await this.run("UPDATE occurrences SET status = 'claimed', retry_at = ? WHERE id = (SELECT occurrence_id FROM attempts WHERE id = ?)", outcome.retryAt, attemptId);
      await this.attemptChanged(attemptId, true);
      const { state } = outcome;
      if (state === "rejected" || state === "not_sent") {
        await this.emit(attemptId, (subject, occurrenceId) => ({ ...subject, type: "dispatch_failed", attemptId, occurrenceId, state, error: outcome.error ?? null }));
      } else if (state === "unknown") {
        await this.emit(attemptId, (subject) => ({ ...subject, type: "needs_review", attemptId }));
      }
      return true;
    });
  }

  /** Enter an attempt in the log. With `linked` it may have gained its run, which its repository's run list then shows. */
  private async attemptChanged(attemptId: number, linked = false): Promise<void> {
    const row = await this.get(`SELECT o.schedule_id AS "scheduleId", a.state, a.request FROM attempts a JOIN occurrences o ON o.id = a.occurrence_id WHERE a.id = ?`, attemptId);
    if (!row) return;
    this.changed({ resource: "attempts", id: row.scheduleId as number });
    if (linked && row.state === "accepted") this.changed({ resource: "runs", repository: JSON.parse(row.request as string).repository });
  }

  /** Tell the listener about an attempt's outcome, built from the attempt's subject. */
  private async emit(attemptId: number, build: (subject: OutcomeSubject, occurrenceId: number) => StoreOutcome): Promise<void> {
    if (!this.onOutcome) return;
    const row = (await this.get(
      `SELECT o.schedule_id AS "scheduleId", s.name AS schedule, a.request, a.occurrence_id AS "occurrenceId"
       FROM attempts a JOIN occurrences o ON o.id = a.occurrence_id JOIN schedules s ON s.id = o.schedule_id WHERE a.id = ?`,
      attemptId,
    )) as { scheduleId: number; schedule: string; request: string; occurrenceId: number } | null;
    if (!row) return;
    const { scheduleId, schedule, occurrenceId } = row;
    const { repository, workflow } = JSON.parse(row.request) as DispatchRequest;
    this.tell(build({ scheduleId, schedule, repository, workflow }, occurrenceId));
  }

  private tell(outcome: Outcome): void {
    const tx = this.transaction.getStore();
    if (tx?.open) return void tx.outcomes.push(outcome);
    try {
      this.onOutcome?.(outcome);
    } catch {
      // A listener's failure is its own; the write it heard about stands.
    }
  }

  async retryableOccurrences(now: number): Promise<OccurrenceRow[]> {
    return await this.all(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id
         WHERE o.status = 'claimed' AND (o.retry_at IS NULL OR o.retry_at <= ?) AND (o.kind = 'manual' OR s.enabled = 1)`, now) as OccurrenceRow[];
  }

  /** Scheduled occurrences still awaiting a retry are dropped when a paused schedule resumes. */
  async skipClaimedScheduled(scheduleId: number): Promise<void> {
    await this.write([{ resource: "attempts", id: scheduleId }], "UPDATE occurrences SET status = 'skipped', retry_at = NULL WHERE schedule_id = ? AND kind = 'scheduled' AND status = 'claimed'", scheduleId);
  }

  async markMissed(occurrenceId: number): Promise<void> {
    await this.locked(async () => {
      if ((await this.run("UPDATE occurrences SET status = 'missed', retry_at = NULL WHERE id = ? AND status = 'claimed'", occurrenceId)) !== 1) return;
      const subject = (await this.get(
        `SELECT s.id AS "scheduleId", s.name AS schedule, s.repository, s.workflow FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?`,
        occurrenceId,
      )) as OutcomeSubject;
      this.changed({ resource: "attempts", id: subject.scheduleId });
      this.tell({ ...subject, type: "missed", occurrenceId, count: 1 });
    });
  }

  /**
   * Record due occurrences that were never dispatched (the service was down past their catch-up window). `total`
   * counts every one, including those older than the ones recorded.
   */
  async skipOccurrences(scheduleId: number, times: number[], total: number, now: number): Promise<void> {
    await this.locked(async () => {
      let newest: number | null = null;
      for (const t of times) newest = (await this.insertOccurrence(scheduleId, "scheduled", t, "skipped", now)) ?? newest;
      if (newest === null || !this.onOutcome) return;
      const s = await this.getSchedule(scheduleId);
      if (s) this.tell({ scheduleId, schedule: s.name, repository: s.repository, workflow: s.workflow, type: "missed", occurrenceId: newest, count: total });
    });
  }

  /** Use the per-schedule time index to seek one row per visible schedule, even for long histories. */
  async latestOccurrences(scheduleIds: number[]): Promise<OccurrenceRow[]> {
    return await this.all(`SELECT ${OCCURRENCE_COLUMNS} FROM schedules s JOIN occurrences o ON o.id = (
           SELECT id FROM occurrences WHERE schedule_id = s.id ORDER BY scheduled_at DESC, id DESC LIMIT 1
         ) WHERE s.id IN (SELECT CAST(value AS BIGINT) FROM ${this.on.entries("?")})`, JSON.stringify(scheduleIds)) as OccurrenceRow[];
  }

  async listOccurrences(opts: { scheduleIds?: number[]; limit: number }): Promise<OccurrenceRow[]> {
    if (opts.scheduleIds?.length === 0) return [];
    const where = opts.scheduleIds ? `WHERE o.schedule_id IN (${opts.scheduleIds.map(() => "?").join(",")})` : "";
    return await this.all(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id ${where}
         ORDER BY o.scheduled_at DESC, o.id DESC LIMIT ?`, ...(opts.scheduleIds ?? []), opts.limit) as OccurrenceRow[];
  }

  async getOccurrence(id: number): Promise<OccurrenceRow | null> {
    return (await this.get(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?`, id) ?? null) as OccurrenceRow | null;
  }

  // Attempts

  async attemptsFor(occurrenceIds: number[]): Promise<AttemptRow[]> {
    if (occurrenceIds.length === 0) return [];
    return (await this.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.occurrence_id IN (${occurrenceIds.map(() => "?").join(",")}) ORDER BY a.id`, ...occurrenceIds))
      .map((r) => attempt(r));
  }

  async getAttempt(id: number): Promise<AttemptRow | null> {
    const raw = await this.get(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.id = ?`, id);
    return raw ? attempt(raw) : null;
  }

  /** Attempts whose GitHub run is not yet linked: unknown outcomes, and accepted dispatches without run details. */
  async unlinkedAttempts(now: number, minIntervalMs: number, maxChecks: number, limit: number): Promise<AttemptRow[]> {
    return (await this.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.run_id IS NULL AND a.state IN ('unknown', 'accepted')
           AND a.reconcile_count < ? AND (a.reconciled_at IS NULL OR a.reconciled_at <= ?)
         ORDER BY a.id LIMIT ?`, maxChecks, now - minIntervalMs, limit))
      .map((r) => attempt(r));
  }

  /** How many attempts wait for someone to say whether GitHub created a run. */
  async countAttemptsNeedingReview(): Promise<number> {
    return (await this.get("SELECT COUNT(*) AS n FROM attempts WHERE state = 'unknown'") as { n: number }).n;
  }

  /** Every attempt linked to a GitHub run. */
  async attemptsWithRuns(): Promise<AttemptRow[]> {
    return (await this.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.run_id IS NOT NULL ORDER BY a.id`)).map((r) => attempt(r));
  }

  async linkedRunIds(): Promise<Set<number>> {
    return new Set((await this.all("SELECT run_id FROM attempts WHERE run_id IS NOT NULL") as { run_id: number }[]).map((r) => r.run_id));
  }

  /** Record a reconciliation pass; with a run, the attempt becomes accepted and linked. */
  async recordReconcile(attemptId: number, now: number, run?: { id: number; url: string; htmlUrl: string }): Promise<boolean> {
    if (!run) {
      await this.run("UPDATE attempts SET reconcile_count = reconcile_count + 1, reconciled_at = ? WHERE id = ?", now, attemptId);
      return false;
    }
    return this.settleAttempt(attemptId,
      `UPDATE attempts SET state = 'accepted', run_id = ?, run_url = ?, html_url = ?,
         reconcile_count = reconcile_count + 1, reconciled_at = ?
       WHERE id = ? AND run_id IS NULL AND state IN ('unknown', 'accepted')`,
      run.id, run.url, run.htmlUrl, now, attemptId,
    );
  }

  /** Write what became of an attempt, and log it. False when it no longer was one to write. */
  private settleAttempt(attemptId: number, text: string, ...values: unknown[]): Promise<boolean> {
    return this.locked(async () => {
      const settled = (await this.run(text, ...values)) === 1;
      if (settled) await this.attemptChanged(attemptId, true);
      return settled;
    });
  }

  /** Operator resolution of an unknown attempt. */
  resolveAttempt(attemptId: number, now: number, resolution: { runId: number; runUrl: string; htmlUrl: string } | null): Promise<boolean> {
    if (resolution === null) {
      return this.settleAttempt(attemptId,
        `UPDATE attempts SET state = 'abandoned', finished_at = ?,
           error = 'Operator confirmed the dispatch did not create a run' WHERE id = ? AND state = 'unknown'`,
        now, attemptId,
      );
    }
    return this.settleAttempt(attemptId,
      `UPDATE attempts SET state = 'accepted', run_id = ?, run_url = ?, html_url = ?, reconciled_at = ?
       WHERE id = ? AND state = 'unknown'`,
      resolution.runId, resolution.runUrl, resolution.htmlUrl, now, attemptId,
    );
  }

  /** Follow a deployment just started until its run finishes. */
  async followDeployment(d: Omit<DeploymentRow, "id" | "createdAt">, now: number): Promise<void> {
    await this.run("INSERT INTO deployments (repository, workflow, title, run_id, after_run, created_at) VALUES (?, ?, ?, ?, ?, ?)", d.repository, d.workflow, d.title, d.runId, d.afterRun, now);
  }

  async openDeployment(repository: string, runId: number): Promise<DeploymentRow | null> {
    return await this.get(`SELECT ${DEPLOYMENT_COLUMNS} FROM deployments WHERE run_id = ? AND repository = ?`, runId, repository) as DeploymentRow | null;
  }

  /** Deployments recent enough to poll, as `runsToPoll` picks a schedule's runs. One whose run is not found is looked up `maxLookups` times. */
  async deploymentsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, maxLookups: number, limit: number): Promise<DeploymentRow[]> {
    return await this.all(`SELECT ${DEPLOYMENT_COLUMNS} FROM deployments
         WHERE created_at >= ? AND (checked_at IS NULL OR checked_at <= ?) AND (run_id IS NOT NULL OR checks < ?)
         ORDER BY checked_at IS NOT NULL, checked_at, id LIMIT ?`, now - maxAgeMs, now - minIntervalMs, maxLookups, limit) as DeploymentRow[];
  }

  /** What a check of a followed deployment found; null when it found no run. A finished run is followed no longer, and told once if it did not succeed. */
  async recordDeploymentStatus(d: DeploymentRow, run: { id: number; status: string; conclusion: string | null; htmlUrl: string } | null, now: number): Promise<void> {
    if (run?.status !== "completed") return void await this.run("UPDATE deployments SET run_id = COALESCE(run_id, ?), checks = checks + 1, checked_at = ? WHERE id = ?", run?.id ?? null, now, d.id);
    if (!(await this.run("DELETE FROM deployments WHERE id = ?", d.id)) || QUIET_CONCLUSIONS.has(run.conclusion ?? "")) return;
    this.tell({ type: "deployment_failed", repository: d.repository, workflow: d.workflow, title: d.title, runId: run.id, conclusion: run.conclusion, htmlUrl: run.htmlUrl });
  }

  /** Match the immutable dispatch request, even if its schedule has since changed repositories. */
  async openRun(repository: string, runId: number): Promise<AttemptRow | null> {
    const row = await this.get(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.run_id = ? AND a.workflow_status IS DISTINCT FROM 'completed'`, runId);
    if (!row) return null;
    const linked = attempt(row);
    return linked.request.repository.toLowerCase() === repository.toLowerCase() ? linked : null;
  }

  /** Runs whose workflow status is still open and recent enough to poll. */
  async runsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, limit: number): Promise<AttemptRow[]> {
    return (await this.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.run_id IS NOT NULL AND (a.workflow_status IS NULL OR a.workflow_status != 'completed')
           AND a.created_at >= ? AND (a.workflow_checked_at IS NULL OR a.workflow_checked_at <= ?)
         ORDER BY a.workflow_checked_at IS NOT NULL, a.workflow_checked_at, a.id LIMIT ?`, now - maxAgeMs, now - minIntervalMs, limit))
      .map((r) => attempt(r));
  }

  /** A null status records a failed check: the last known status stays, the check time advances. */
  async recordWorkflowStatus(attemptId: number, status: string | null, conclusion: string | null, now: number): Promise<void> {
    await this.locked(async () => {
      const before = (await this.get(`SELECT workflow_status AS status, html_url AS "htmlUrl" FROM attempts WHERE id = ?`, attemptId)) as
        | { status: string | null; htmlUrl: string | null }
        | null;
      // A slower periodic read may arrive after a webhook already recorded completion.
      if (!before || before.status === "completed") return;
      if (status === null) await this.run("UPDATE attempts SET workflow_checked_at = ? WHERE id = ?", now, attemptId);
      else await this.run("UPDATE attempts SET workflow_status = ?, workflow_conclusion = ?, workflow_checked_at = ? WHERE id = ?", status, conclusion, now, attemptId);
      await this.attemptChanged(attemptId);
      if (status === "completed" && !QUIET_CONCLUSIONS.has(conclusion ?? "")) {
        await this.emit(attemptId, (subject) => ({ ...subject, type: "run_failed", attemptId, conclusion, htmlUrl: before.htmlUrl }));
      }
    });
  }
}
