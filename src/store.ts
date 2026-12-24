import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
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
 * A deployment Scheduler started and still follows. `title` is its run's, which names the commit. `runId` is null until
 * the run is found when GitHub's answer to the start named none; it is newer than `afterRun`.
 */
export type DeploymentRow = { id: number; repository: string; workflow: string; title: string; runId: number | null; afterRun: number; createdAt: number };
/** Such a run ended without success. */
export type DeploymentOutcome = { type: "deployment_failed"; repository: string; workflow: string; title: string; runId: number; conclusion: string | null; htmlUrl: string };
export type Outcome = StoreOutcome | DeploymentOutcome;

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
function renameRepeatedTokenNames(db: Database): void {
  const rows = db.query("SELECT id, name, created_by_token_id AS tokenId FROM schedules WHERE created_by_token_id IS NOT NULL ORDER BY id").all() as { id: number; name: string; tokenId: number }[];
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
    db.query("UPDATE schedules SET name = ? WHERE id = ?").run(free, id);
  }
}

/** Schema changes in order, as SQL or a function; user_version counts how many have run. */
const MIGRATIONS: (string | ((db: Database) => void))[] = [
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
  // Staging and production runs Scheduler started that have not finished, so a failure is reported after a restart too.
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
];

/** One look through GitHub's list of deliveries for those that failed. */
export type CatchUp = {
  at: number;
  /** Why GitHub could not be asked, or null. */
  error: string | null;
  failed: number;
  /** Why every repository was read again: it was the first look, the list did not reach back to the last one, or a failed delivery was about a repository Scheduler does not know. */
  everything: "first" | "gap" | "unknown" | null;
  /** The newest delivery listed when the list was last read, and when that was. A look that failed keeps those before it. */
  seen: string | null;
  reachedAt: number | null;
};
export type WebhookRow = { secret: string; createdAt: number; deliveredAt: number | null; event: string | null; repository: string | null; catchUp: CatchUp | null };

const SCHEDULE_SELECT = `SELECT s.id, s.name, s.repository, s.workflow, s.ref, s.inputs, s.cron, s.timezone, s.enabled,
  s.cursor_at AS cursorAt, s.next_run_at AS nextRunAt, s.created_at AS createdAt, s.updated_at AS updatedAt,
  s.created_by_token_id AS createdByTokenId, t.name AS creatorName, t.revoked_at AS creatorRevokedAt
  FROM schedules s LEFT JOIN api_tokens t ON t.id = s.created_by_token_id`;
const TOKEN_COLUMNS = `id, name, permissions, repositories, limits, created_at AS createdAt, last_used_at AS lastUsedAt`;
const OCCURRENCE_COLUMNS = `o.id, o.schedule_id AS scheduleId, s.name AS scheduleName, s.repository, o.kind, o.scheduled_at AS scheduledAt,
  o.status, o.retry_at AS retryAt, o.created_at AS createdAt`;
const ATTEMPT_COLUMNS = `a.id, a.occurrence_id AS occurrenceId, a.state, a.request, a.created_at AS createdAt,
  a.finished_at AS finishedAt, a.http_status AS httpStatus, a.error, a.run_id AS runId, a.run_url AS runUrl,
  a.html_url AS htmlUrl, a.workflow_status AS workflowStatus, a.workflow_conclusion AS workflowConclusion,
  a.workflow_checked_at AS workflowCheckedAt, a.reconcile_count AS reconcileCount, a.reconciled_at AS reconciledAt`;

type Raw = Record<string, unknown>;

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
const DEPLOYMENT_COLUMNS = "id, repository, workflow, title, run_id AS runId, after_run AS afterRun, created_at AS createdAt";

function attempt(raw: Raw): AttemptRow {
  return { ...(raw as AttemptRow), request: JSON.parse(raw.request as string) };
}

/** `seen` is the event stream's revision after what happened: an answer whose request arrived no earlier shows it already. */
export type Change = { resource: string; repository?: string; id?: number; seen?: string };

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

/** SQLite persistence. Every state transition that guards against duplicate dispatch is a single guarded write. */

export class Store {
  readonly db: Database;
  /** Hears each outcome once, after its write commits. A throwing listener never fails the write. */
  onOutcome?: (outcome: Outcome) => void;
  /** Outcomes told inside a transaction, heard once the outermost one commits. */
  private heldOutcomes: Outcome[] = [];
  private tokenUsed = false;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.locked(() => {
      const { user_version } = this.db.query("PRAGMA user_version").get() as { user_version: number };
      for (const migration of MIGRATIONS.slice(user_version)) typeof migration === "string" ? this.db.exec(migration) : migration(this.db);
      this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
    // Connection-local invalidations commit and roll back with their writes, including MCP and scheduler writes.
    this.db.exec("CREATE TEMP TABLE dirty(resource TEXT, repository TEXT, id INTEGER)");
    const track = (table: string, operations: string[], resource: string, repository = "NULL", id = "NULL", when = "") => {
      for (const operation of operations) {
        const name = operation.split(" ")[0];
        this.db.exec(`CREATE TEMP TRIGGER dirty_${table}_${resource}_${name} AFTER ${operation} ON main.${table}
          ${when} BEGIN INSERT INTO dirty VALUES ('${resource}', ${repository}, ${id}); END`);
      }
    };
    track("schedules", ["INSERT", "UPDATE"], "schedules", "NULL", "NEW.id");
    track("schedules", ["DELETE"], "schedules", "NULL", "OLD.id");
    track("occurrences", ["INSERT", "UPDATE"], "attempts", "NULL", "NEW.schedule_id");
    track("attempts", ["INSERT", "UPDATE OF state, run_id, workflow_status, workflow_conclusion"], "attempts", "NULL",
      "(SELECT schedule_id FROM occurrences WHERE id = NEW.occurrence_id)");
    track("attempts", ["UPDATE OF state, run_id"], "runs", "json_extract(NEW.request, '$.repository')", "NULL", "WHEN NEW.state = 'accepted'");
    track("api_tokens", ["INSERT", "UPDATE OF name, revoked_at, token_hash, permissions, repositories, limits"], "tokens");
    track("api_tokens", ["UPDATE OF name, revoked_at"], "schedules");
    track("release_repositories", ["INSERT", "UPDATE OF repository, patch_after_days, patch_cut_at"], "releases", "NEW.repository");
    track("release_repositories", ["DELETE"], "releases", "OLD.repository");
    track("webhook", ["INSERT", "UPDATE", "DELETE"], "webhook");
  }

  takeChanges(): Change[] {
    const rows = this.db.query("SELECT DISTINCT resource, repository, id FROM dirty").all() as Change[];
    if (rows.length) this.db.run("DELETE FROM dirty");
    if (this.tokenUsed && !rows.some((row) => row.resource === "tokens")) rows.push({ resource: "tokens" });
    this.tokenUsed = false;
    return rows.map(({ resource, repository, id }) => ({ resource, ...(repository && { repository }), ...(id && { id }) }));
  }

  close(): void {
    this.db.close();
  }

  /** Run `fn` holding SQLite's write lock, so concurrent ticks and processes serialize. */
  locked<T>(fn: () => T): T {
    if (this.db.inTransaction) return this.db.transaction(fn).immediate();
    let result: T;
    try {
      result = this.db.transaction(fn).immediate();
    } catch (err) {
      this.heldOutcomes = [];
      throw err;
    }
    const held = this.heldOutcomes;
    this.heldOutcomes = [];
    for (const outcome of held) this.tell(outcome);
    return result;
  }

  /** Rows written through this connection since it opened; it grows whenever anything changes. */
  changes(): number {
    return (this.db.query("SELECT total_changes() AS n").get() as { n: number }).n;
  }

  ping(): boolean {
    return this.db.query("SELECT 1 AS ok").get() !== null;
  }

  // GitHub usage

  /** Add counts to their hours' totals, and drop the hours before `keepSince`. */
  addUsage(rows: Iterable<UsageRow>, keepSince: number): void {
    this.locked(() => {
      const add = this.db.query("INSERT INTO github_usage (hour, cause, answer, n) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n");
      for (const { hour, cause, answer, n } of rows) add.run(hour, cause, answer, n);
      this.db.query("DELETE FROM github_usage WHERE hour < ?").run(keepSince);
    });
  }

  /** The totals of the hours that start after `after`, oldest first. */
  usageSince(after: number): UsageRow[] {
    return this.db.query("SELECT hour, cause, answer, n FROM github_usage WHERE hour > ? ORDER BY hour, cause, answer").all(after) as UsageRow[];
  }

  // Sessions

  /** Stores a session and drops expired ones. */
  insertSession(idHash: string, identity: string, expiresAt: number, now: number): void {
    this.db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.db.query("INSERT INTO sessions (id_hash, identity, expires_at) VALUES (?, ?, ?)").run(idHash, identity, expiresAt);
  }

  /** The session's identity JSON, or null when it is unknown or expired. */
  getSession(idHash: string, now: number): string | null {
    const row = this.db.query("SELECT identity FROM sessions WHERE id_hash = ? AND expires_at > ?").get(idHash, now) as { identity: string } | null;
    return row?.identity ?? null;
  }

  updateSessionIdentity(idHash: string, identity: string, now: number): boolean {
    return this.db.query("UPDATE sessions SET identity = ? WHERE id_hash = ? AND expires_at > ?").run(identity, idHash, now).changes === 1;
  }

  /** Move a live session's expiry out to `expiresAt`, unless it already runs past `unless`. True when it moved. */
  renewSession(idHash: string, now: number, expiresAt: number, unless: number): boolean {
    return this.db.query("UPDATE sessions SET expires_at = ? WHERE id_hash = ? AND expires_at > ? AND expires_at <= ?").run(expiresAt, idHash, now, unless).changes === 1;
  }

  deleteSession(idHash: string): void {
    this.db.query("DELETE FROM sessions WHERE id_hash = ?").run(idHash);
  }

  // API tokens: every read and write below sees only unrevoked tokens.

  listTokens(): TokenRow[] {
    return this.db.query(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE revoked_at IS NULL ORDER BY name, id`).all().map((r) => token(r as Raw));
  }

  getToken(id: number): TokenRow | null {
    const raw = this.db.query(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE id = ? AND revoked_at IS NULL`).get(id);
    return raw ? token(raw as Raw) : null;
  }

  tokenByHash(hash: string): TokenRow | null {
    const raw = this.db.query(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL`).get(hash);
    return raw ? token(raw as Raw) : null;
  }

  insertToken(f: TokenFields, hash: string, now: number): TokenRow {
    const raw = this.db
      .query(`INSERT INTO api_tokens (name, token_hash, permissions, repositories, limits, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${TOKEN_COLUMNS}`)
      .get(f.name, hash, JSON.stringify(f.permissions), f.repositories && JSON.stringify(f.repositories), JSON.stringify(f.limits), now);
    return token(raw as Raw);
  }

  updateToken(id: number, f: TokenFields): void {
    this.db
      .query("UPDATE api_tokens SET name = ?, permissions = ?, repositories = ?, limits = ? WHERE id = ? AND revoked_at IS NULL")
      .run(f.name, JSON.stringify(f.permissions), f.repositories && JSON.stringify(f.repositories), JSON.stringify(f.limits), id);
  }

  setTokenHash(id: number, hash: string): void {
    this.db.query("UPDATE api_tokens SET token_hash = ? WHERE id = ? AND revoked_at IS NULL").run(hash, id);
  }

  /**
   * The time to give a GitHub read that starts now: after whatever is saved, so that its answer replaces that, and
   * after the mark it answers. Usually it is just `now`.
   */
  readStart(kind: SavedKind, repository: string, now: number): number {
    const row = this.db.query("SELECT MAX(checked_at, marked_at + 1) AS after FROM page_snapshots WHERE kind = ? AND repository = ?").get(kind, repository) as { after: number } | null;
    return Math.max(now, row?.after ?? 0);
  }

  /**
   * Save an answer unless one whose GitHub read (`checkedAt`) started later is there: reads can finish out of order.
   * `active` says something in it is still running. `outdated` saves it marked, for a read overtaken by a change.
   * A release view is saved only for a repository on the Releases page.
   */
  remember(source: string, kind: SavedKind, repository: string, answer: { checkedAt: string }, { active, outdated }: { active: boolean; outdated: boolean }): void {
    const checkedAt = Date.parse(answer.checkedAt);
    this.db.query(`INSERT INTO page_snapshots (kind, repository, source, answer, checked_at, active, marked_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? = 'runs' OR EXISTS (SELECT 1 FROM release_repositories WHERE repository = ?)
      ON CONFLICT (kind, repository) DO UPDATE SET source = excluded.source, answer = excluded.answer, checked_at = excluded.checked_at,
        active = excluded.active, marked_at = MAX(marked_at, excluded.marked_at)
      WHERE checked_at <= excluded.checked_at`)
      .run(kind, repository, source, JSON.stringify(answer), checkedAt, active ? 1 : 0, outdated ? checkedAt : 0, kind, repository);
  }

  /**
   * Something happened in a repository: these of its saved answers need reading again, and so does its release view if
   * it is on the Releases page and has none yet. The mark is later than any read that has started, so only one after it clears it.
   */
  markSaved(source: string, kinds: SavedKind[], repository: string, now: number): void {
    this.locked(() => {
      if (kinds.includes("release")) this.db.query(`INSERT INTO page_snapshots (kind, repository, source, answer)
        SELECT 'release', repository, ?, ? FROM release_repositories WHERE repository = ? ON CONFLICT DO NOTHING`).run(source, UNREAD, repository);
      this.db.query("UPDATE page_snapshots SET marked_at = MAX(?, checked_at, marked_at + 1) WHERE repository = ? AND kind IN (SELECT value FROM json_each(?))").run(now, repository, JSON.stringify(kinds));
    });
  }

  /** The saved answers marked since their read started. */
  markedAnswers(source: string): { kind: SavedKind; repository: string }[] {
    return this.db.query("SELECT kind, repository FROM page_snapshots WHERE source = ? AND marked_at > 0 AND marked_at >= checked_at").all(source) as { kind: SavedKind; repository: string }[];
  }

  /** The repositories something is saved of, and those on the Releases page. */
  knownRepositories(source: string): string[] {
    return (this.db.query("SELECT repository FROM release_repositories UNION SELECT repository FROM page_snapshots WHERE source = ? AND repository <> ''").all(source) as { repository: string }[]).map((r) => r.repository);
  }

  /** Nothing of this repository is to be read again. */
  unmark(repository: string): void {
    this.db.query("UPDATE page_snapshots SET marked_at = 0 WHERE repository = ?").run(repository);
  }

  /** A saved answer that may stand for reading GitHub: nothing marked it since, and it is young enough, `idleMs` with nothing in it running. */
  currentAnswer(source: string, kind: SavedKind, repository: string, now: number, idleMs: number): unknown {
    const row = this.db.query("SELECT answer, checked_at AS checkedAt, active FROM page_snapshots WHERE kind = ? AND repository = ? AND source = ? AND checked_at > marked_at")
      .get(kind, repository, source) as { answer: string; checkedAt: number; active: number } | null;
    // Dated further ahead than its lifetime, it was read before the clock was set back, and its age is unknown.
    return row && Math.abs(now - row.checkedAt) < (row.active ? ACTIVE_ANSWER_MS : idleMs) ? JSON.parse(row.answer) : null;
  }

  /** The saved run lists, however old: one repository's, or those of every repository `rememberAllRuns` named. */
  savedRuns(source: string, repository: string): unknown[] {
    const rows = this.db.query(`SELECT answer FROM page_snapshots WHERE kind = 'runs' AND source = ?1 AND repository <> '' AND (repository = ?2 OR (?2 = '' AND repository IN (
        SELECT value FROM page_snapshots a, json_each(a.answer) WHERE a.kind = 'runs' AND a.repository = '' AND a.source = ?1)))`)
      .all(source, repository) as { answer: string }[];
    return rows.map((row) => JSON.parse(row.answer));
  }

  /** Every one of these repositories has a saved run list, and together they are the list of all runs. */
  rememberAllRuns(source: string, repositories: string[]): void {
    this.db.query(`INSERT INTO page_snapshots (kind, repository, source, answer) VALUES ('runs', '', ?, ?)
      ON CONFLICT (kind, repository) DO UPDATE SET source = excluded.source, answer = excluded.answer
      WHERE source <> excluded.source OR answer <> excluded.answer`).run(source, JSON.stringify(repositories));
  }

  /** A repository's saved release view, however old; null without one. */
  savedRelease(source: string, repository: string): unknown {
    const row = this.db.query("SELECT answer FROM page_snapshots WHERE kind = 'release' AND repository = ? AND source = ?").get(repository, source) as { answer: string } | null;
    return row && JSON.parse(row.answer);
  }

  /** The Releases page's repositories and the saved view of each that has one, however old. */
  releasePage(source: string): { repositories: string[]; known: Record<string, unknown> } {
    const rows = this.db.query(`SELECT r.repository, s.answer FROM release_repositories r
      LEFT JOIN page_snapshots s ON s.kind = 'release' AND s.repository = r.repository AND s.source = ? AND s.answer <> ?
      ORDER BY r.repository`).all(source, UNREAD) as { repository: string; answer: string | null }[];
    return {
      repositories: rows.map((r) => r.repository),
      known: Object.fromEntries(rows.flatMap((r) => r.answer ? [[r.repository, JSON.parse(r.answer)]] : [])),
    };
  }

  /** A saved answer that cannot change, or undefined. */
  fixedAnswer(source: string, kind: FixedKind, repository: string, key: string): unknown {
    const row = this.db.query("SELECT answer FROM fixed_answers WHERE repository = ? AND kind = ? AND key = ? AND source = ?").get(repository, kind, key, source) as { answer: string } | null;
    return row ? JSON.parse(row.answer) : undefined;
  }

  /** Save an answer that cannot change, for a repository on the Releases page, in place of the oldest past the limit. */
  keepFixed(source: string, kind: FixedKind, repository: string, key: string, answer: unknown): void {
    this.locked(() => {
      this.db.query(`INSERT OR REPLACE INTO fixed_answers (repository, kind, key, source, answer)
        SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM release_repositories WHERE repository = ?1)`).run(repository, kind, key, source, JSON.stringify(answer));
      this.db.query(`DELETE FROM fixed_answers WHERE repository = ?1 AND kind = ?2 AND id NOT IN (
        SELECT id FROM fixed_answers WHERE repository = ?1 AND kind = ?2 ORDER BY id DESC LIMIT ?3)`).run(repository, kind, FIXED_KEPT);
    });
  }

  /** The repositories on the Releases page, by name. */
  listReleaseRepositories(): string[] {
    return (this.db.query("SELECT repository FROM release_repositories ORDER BY repository COLLATE NOCASE").all() as { repository: string }[]).map((r) => r.repository);
  }

  /** Adding one already there keeps it, with the spelling given now. */
  addReleaseRepository(repository: string, now: number): void {
    this.db.query("INSERT INTO release_repositories (repository, added_at) VALUES (?, ?) ON CONFLICT (repository) DO UPDATE SET repository = excluded.repository").run(repository, now);
  }

  removeReleaseRepository(repository: string): boolean {
    return this.db.query("DELETE FROM release_repositories WHERE repository = ?").run(repository).changes === 1;
  }

  /** The days a repository on the Releases page may go without a release before a patch is cut; null when off. */
  patchAfterDays(repository: string): number | null {
    return (this.db.query("SELECT patch_after_days AS days FROM release_repositories WHERE repository = ?").get(repository) as { days: number | null } | null)?.days ?? null;
  }

  /** Changing the days has the next tick check again. False when the repository is not on the page. */
  setPatchAfterDays(repository: string, days: number | null): boolean {
    return this.db.query("UPDATE release_repositories SET patch_after_days = ?, patch_checked_at = NULL WHERE repository = ?").run(days, repository).changes === 1;
  }

  /** The automatic patch last cut for a repository and when, or null. */
  patchCut(repository: string): { tag: string; at: number } | null {
    const row = this.db.query("SELECT patch_cut_tag AS tag, patch_cut_at AS at FROM release_repositories WHERE repository = ?").get(repository) as { tag: string | null; at: number | null } | null;
    return row?.tag && row.at !== null ? { tag: row.tag, at: row.at } : null;
  }

  recordPatchCut(repository: string, tag: string, at: number): void {
    this.db.query("UPDATE release_repositories SET patch_cut_tag = ?, patch_cut_at = ? WHERE repository = ?").run(tag, at, repository);
  }

  /** Repositories with an automatic patch release last checked at or before `before`, now marked checked at `now`. */
  claimPatchChecks(before: number, now: number): { repository: string; days: number }[] {
    return this.locked(() => {
      const due = this.db
        .query("SELECT repository, patch_after_days AS days FROM release_repositories WHERE patch_after_days IS NOT NULL AND (patch_checked_at IS NULL OR patch_checked_at <= ?)")
        .all(before) as { repository: string; days: number }[];
      for (const r of due) this.db.query("UPDATE release_repositories SET patch_checked_at = ? WHERE repository = ?").run(now, r.repository);
      return due;
    });
  }

  /** The webhook's secret, its last delivery and the last catch-up; null while it is off. */
  getWebhook(): WebhookRow | null {
    const row = this.db.query("SELECT secret, created_at AS createdAt, delivered_at AS deliveredAt, event, repository, catch_up AS catchUp FROM webhook").get() as Raw | null;
    return row && ({ ...row, catchUp: JSON.parse((row.catchUp as string | null) ?? "null") } as WebhookRow);
  }

  deleteWebhook(): void {
    this.db.query("DELETE FROM webhook").run();
  }

  recordCatchUp(catchUp: CatchUp): void {
    this.db.query("UPDATE webhook SET catch_up = ?").run(JSON.stringify(catchUp));
  }

  /** A new secret replaces the old one, and with it the record of deliveries signed by the old one. */
  setWebhookSecret(secret: string, now: number): void {
    this.db.query("INSERT OR REPLACE INTO webhook (id, secret, created_at) VALUES (1, ?, ?)").run(secret, now);
  }

  recordDelivery(event: string, repository: string | null, now: number): void {
    this.db.query("UPDATE webhook SET delivered_at = ?, event = ?, repository = ?").run(now, event, repository);
  }

  revokeToken(id: number, now: number): boolean {
    return this.db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id).changes === 1;
  }

  /** Record a use, unless one was recorded within the interval. */
  touchToken(id: number, now: number, minIntervalMs: number): void {
    // Ordinary reads keep the single throttled write. Coalesce that signal in memory until the next tick.
    const result = this.db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)").run(now, id, now - minIntervalMs);
    if (result.changes) this.tokenUsed = true;
  }

  // Schedules

  listSchedules(): ScheduleRow[] {
    return this.db.query(`${SCHEDULE_SELECT} ORDER BY s.name, s.id`).all().map((r) => schedule(r as Raw));
  }

  /** Include missing next times so advance can recompute them under the schedule lock. */
  enabledScheduleIds(through: number): number[] {
    return (this.db.query("SELECT id FROM schedules WHERE enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)").all(through) as { id: number }[]).map((r) => r.id);
  }

  getSchedule(id: number): ScheduleRow | null {
    const raw = this.db.query(`${SCHEDULE_SELECT} WHERE s.id = ?`).get(id);
    return raw ? schedule(raw as Raw) : null;
  }

  /** The schedule this token created under this name; the index allows at most one. */
  tokenScheduleNamed(tokenId: number, name: string): ScheduleRow | null {
    const raw = this.db.query(`${SCHEDULE_SELECT} WHERE s.created_by_token_id = ? AND s.name = ?`).get(tokenId, name);
    return raw ? schedule(raw as Raw) : null;
  }

  countTokenSchedules(tokenId: number): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM schedules WHERE created_by_token_id = ?").get(tokenId) as { n: number }).n;
  }

  insertSchedule(f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number, createdByTokenId: number | null): number {
    const row = this.db
      .query(
        `INSERT INTO schedules (name, repository, workflow, ref, inputs, cron, timezone, enabled, cursor_at, next_run_at, created_at, updated_at, created_by_token_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(f.name, f.repository, f.workflow, f.ref, JSON.stringify(f.inputs), f.cron, f.timezone, cursorAt, nextRunAt, now, now, createdByTokenId) as {
      id: number;
    };
    return row.id;
  }

  updateSchedule(id: number, f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number): void {
    this.db
      .query(
        `UPDATE schedules SET name = ?, repository = ?, workflow = ?, ref = ?, inputs = ?, cron = ?, timezone = ?,
           cursor_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(f.name, f.repository, f.workflow, f.ref, JSON.stringify(f.inputs), f.cron, f.timezone, cursorAt, nextRunAt, now, id);
  }

  setEnabled(id: number, enabled: boolean, cursorAt: number, nextRunAt: number | null, now: number): void {
    this.db
      .query("UPDATE schedules SET enabled = ?, cursor_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, cursorAt, nextRunAt, now, id);
  }

  advanceCursor(id: number, cursorAt: number, nextRunAt: number | null): void {
    this.db.query("UPDATE schedules SET cursor_at = ?, next_run_at = ? WHERE id = ?").run(cursorAt, nextRunAt, id);
  }

  deleteSchedule(id: number): boolean {
    return this.db.query("DELETE FROM schedules WHERE id = ?").run(id).changes === 1;
  }

  // Occurrences

  /** Insert an occurrence identified by (schedule, kind, instant). Returns null if it already exists. */
  insertOccurrence(scheduleId: number, kind: OccurrenceKind, at: number, status: OccurrenceStatus, now: number): number | null {
    const row = this.db
      .query(
        `INSERT INTO occurrences (schedule_id, kind, scheduled_at, status, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (schedule_id, kind, scheduled_at) DO NOTHING RETURNING id`,
      )
      .get(scheduleId, kind, at, status, now) as { id: number } | null;
    return row?.id ?? null;
  }

  latestManualAt(scheduleId: number): number | null {
    return (this.db.query("SELECT MAX(scheduled_at) AS at FROM occurrences WHERE schedule_id = ? AND kind = 'manual'").get(scheduleId) as { at: number | null }).at;
  }

  /**
   * Atomically move a claimed occurrence to attempted and persist the outbound attempt intent,
   * snapshotting the schedule's current request. Returns null when the occurrence is not claimable.
   */
  beginAttempt(occurrenceId: number, now: number): ClaimedAttempt | null {
    return this.locked(() => {
      const moved = this.db
        .query(
          `UPDATE occurrences SET status = 'attempted', retry_at = NULL
           WHERE id = ? AND status = 'claimed' AND (retry_at IS NULL OR retry_at <= ?)`,
        )
        .run(occurrenceId, now);
      if (moved.changes !== 1) return null;
      const s = this.db
        .query("SELECT s.repository, s.workflow, s.ref, s.inputs FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?")
        .get(occurrenceId) as Raw;
      const request: DispatchRequest = {
        repository: s.repository as string,
        workflow: s.workflow as string,
        ref: s.ref as string,
        inputs: JSON.parse(s.inputs as string),
      };
      const { id } = this.db
        .query("INSERT INTO attempts (occurrence_id, state, request, created_at) VALUES (?, 'pending', ?, ?) RETURNING id")
        .get(occurrenceId, JSON.stringify(request), now) as { id: number };
      return { attemptId: id, occurrenceId, request };
    });
  }

  /** Record the dispatch outcome. A retryable outcome hands the occurrence back for a later attempt. */
  finishAttempt(attemptId: number, outcome: AttemptOutcome, now: number): void {
    const changed = this.locked(() => {
      const finished = this.db
        .query(
          `UPDATE attempts SET state = ?, http_status = ?, error = ?, run_id = ?, run_url = ?, html_url = ?, finished_at = ?
           WHERE id = ? AND state = 'pending'`,
        )
        .run(
          outcome.state,
          outcome.httpStatus ?? null,
          outcome.error ?? null,
          outcome.runId ?? null,
          outcome.runUrl ?? null,
          outcome.htmlUrl ?? null,
          now,
          attemptId,
        ).changes === 1;
      if (outcome.retryAt !== undefined) {
        this.db
          .query(
            "UPDATE occurrences SET status = 'claimed', retry_at = ? WHERE id = (SELECT occurrence_id FROM attempts WHERE id = ?)",
          )
          .run(outcome.retryAt, attemptId);
      }
      return finished;
    });
    if (!changed) return;
    const { state } = outcome;
    if (state === "rejected" || state === "not_sent") {
      this.emit(attemptId, (subject, occurrenceId) => ({ ...subject, type: "dispatch_failed", attemptId, occurrenceId, state, error: outcome.error ?? null }));
    } else if (state === "unknown") {
      this.emit(attemptId, (subject) => ({ ...subject, type: "needs_review", attemptId }));
    }
  }

  /** Tell the listener about an attempt's outcome, built from the attempt's subject. */
  private emit(attemptId: number, build: (subject: OutcomeSubject, occurrenceId: number) => StoreOutcome): void {
    if (!this.onOutcome) return;
    const row = this.db
      .query(
        `SELECT o.schedule_id AS scheduleId, s.name AS schedule, json_extract(a.request, '$.repository') AS repository,
           json_extract(a.request, '$.workflow') AS workflow, a.occurrence_id AS occurrenceId
         FROM attempts a JOIN occurrences o ON o.id = a.occurrence_id JOIN schedules s ON s.id = o.schedule_id WHERE a.id = ?`,
      )
      .get(attemptId) as (OutcomeSubject & { occurrenceId: number }) | null;
    if (!row) return;
    const { occurrenceId, ...subject } = row;
    this.tell(build(subject, occurrenceId));
  }

  private tell(outcome: Outcome): void {
    if (this.db.inTransaction) {
      this.heldOutcomes.push(outcome);
      return;
    }
    try {
      this.onOutcome?.(outcome);
    } catch {
      // A listener's failure is its own; the write it heard about stands.
    }
  }

  /** After a restart nothing is in flight: a pending attempt may or may not have reached GitHub. */
  markPendingUnknown(now: number): number {
    const ids = this.db
      .query(
        `UPDATE attempts SET state = 'unknown', finished_at = ?,
           error = 'Service stopped before the dispatch outcome was recorded' WHERE state = 'pending' RETURNING id`,
      )
      .all(now) as { id: number }[];
    for (const { id } of ids) this.emit(id, (subject) => ({ ...subject, type: "needs_review", attemptId: id }));
    return ids.length;
  }

  retryableOccurrences(now: number): OccurrenceRow[] {
    return this.db
      .query(
        `SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id
         WHERE o.status = 'claimed' AND (o.retry_at IS NULL OR o.retry_at <= ?) AND (o.kind = 'manual' OR s.enabled = 1)`,
      )
      .all(now) as OccurrenceRow[];
  }

  /** Scheduled occurrences still awaiting a retry are dropped when a paused schedule resumes. */
  skipClaimedScheduled(scheduleId: number): void {
    this.db
      .query("UPDATE occurrences SET status = 'skipped', retry_at = NULL WHERE schedule_id = ? AND kind = 'scheduled' AND status = 'claimed'")
      .run(scheduleId);
  }

  markMissed(occurrenceId: number): void {
    if (this.db.query("UPDATE occurrences SET status = 'missed', retry_at = NULL WHERE id = ? AND status = 'claimed'").run(occurrenceId).changes !== 1) return;
    if (!this.onOutcome) return;
    const subject = this.db
      .query("SELECT s.id AS scheduleId, s.name AS schedule, s.repository, s.workflow FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?")
      .get(occurrenceId) as OutcomeSubject | null;
    if (subject) this.tell({ ...subject, type: "missed", occurrenceId, count: 1 });
  }

  /**
   * Record due occurrences that were never dispatched (the service was down past their catch-up window). `total`
   * counts every one, including those older than the ones recorded.
   */
  skipOccurrences(scheduleId: number, times: number[], total: number, now: number): void {
    let newest: number | null = null;
    for (const t of times) newest = this.insertOccurrence(scheduleId, "scheduled", t, "skipped", now) ?? newest;
    if (newest === null || !this.onOutcome) return;
    const s = this.getSchedule(scheduleId);
    if (s) this.tell({ scheduleId, schedule: s.name, repository: s.repository, workflow: s.workflow, type: "missed", occurrenceId: newest, count: total });
  }

  /** Use the per-schedule time index to seek one row per visible schedule, even for long histories. */
  latestOccurrences(scheduleIds: number[]): OccurrenceRow[] {
    return this.db
      .query(
        `SELECT ${OCCURRENCE_COLUMNS} FROM schedules s JOIN occurrences o ON o.id = (
           SELECT id FROM occurrences WHERE schedule_id = s.id ORDER BY scheduled_at DESC, id DESC LIMIT 1
         ) WHERE s.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(scheduleIds)) as OccurrenceRow[];
  }

  listOccurrences(opts: { scheduleIds?: number[]; limit: number }): OccurrenceRow[] {
    const where = opts.scheduleIds ? `WHERE o.schedule_id IN (${opts.scheduleIds.map(() => "?").join(",")})` : "";
    return this.db
      .query(
        `SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id ${where}
         ORDER BY o.scheduled_at DESC, o.id DESC LIMIT ?`,
      )
      .all(...(opts.scheduleIds ?? []), opts.limit) as OccurrenceRow[];
  }

  getOccurrence(id: number): OccurrenceRow | null {
    return (this.db
      .query(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?`)
      .get(id) ?? null) as OccurrenceRow | null;
  }

  // Attempts

  attemptsFor(occurrenceIds: number[]): AttemptRow[] {
    if (occurrenceIds.length === 0) return [];
    return this.db
      .query(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.occurrence_id IN (${occurrenceIds.map(() => "?").join(",")}) ORDER BY a.id`)
      .all(...occurrenceIds)
      .map((r) => attempt(r as Raw));
  }

  getAttempt(id: number): AttemptRow | null {
    const raw = this.db.query(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.id = ?`).get(id);
    return raw ? attempt(raw as Raw) : null;
  }

  /** Attempts whose GitHub run is not yet linked: unknown outcomes, and accepted dispatches without run details. */
  unlinkedAttempts(now: number, minIntervalMs: number, maxChecks: number, limit: number): AttemptRow[] {
    return this.db
      .query(
        `SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.run_id IS NULL AND a.state IN ('unknown', 'accepted')
           AND a.reconcile_count < ? AND (a.reconciled_at IS NULL OR a.reconciled_at <= ?)
         ORDER BY a.id LIMIT ?`,
      )
      .all(maxChecks, now - minIntervalMs, limit)
      .map((r) => attempt(r as Raw));
  }

  /** How many attempts wait for someone to say whether GitHub created a run. */
  countAttemptsNeedingReview(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM attempts WHERE state = 'unknown'").get() as { n: number }).n;
  }

  /** Every attempt linked to a GitHub run. */
  attemptsWithRuns(): AttemptRow[] {
    return this.db.query(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.run_id IS NOT NULL ORDER BY a.id`).all().map((r) => attempt(r as Raw));
  }

  linkedRunIds(): Set<number> {
    return new Set((this.db.query("SELECT run_id FROM attempts WHERE run_id IS NOT NULL").all() as { run_id: number }[]).map((r) => r.run_id));
  }

  /** Record a reconciliation pass; with a run, the attempt becomes accepted and linked. */
  recordReconcile(attemptId: number, now: number, run?: { id: number; url: string; htmlUrl: string }): boolean {
    if (!run) {
      this.db.query("UPDATE attempts SET reconcile_count = reconcile_count + 1, reconciled_at = ? WHERE id = ?").run(now, attemptId);
      return false;
    }
    return (
      this.db
        .query(
          `UPDATE attempts SET state = 'accepted', run_id = ?, run_url = ?, html_url = ?,
             reconcile_count = reconcile_count + 1, reconciled_at = ?
           WHERE id = ? AND run_id IS NULL AND state IN ('unknown', 'accepted')`,
        )
        .run(run.id, run.url, run.htmlUrl, now, attemptId).changes === 1
    );
  }

  /** Operator resolution of an unknown attempt. */
  resolveAttempt(attemptId: number, now: number, resolution: { runId: number; runUrl: string; htmlUrl: string } | null): boolean {
    if (resolution === null) {
      return (
        this.db
          .query(
            `UPDATE attempts SET state = 'abandoned', finished_at = ?,
               error = 'Operator confirmed the dispatch did not create a run' WHERE id = ? AND state = 'unknown'`,
          )
          .run(now, attemptId).changes === 1
      );
    }
    return (
      this.db
        .query(
          `UPDATE attempts SET state = 'accepted', run_id = ?, run_url = ?, html_url = ?, reconciled_at = ?
           WHERE id = ? AND state = 'unknown'`,
        )
        .run(resolution.runId, resolution.runUrl, resolution.htmlUrl, now, attemptId).changes === 1
    );
  }

  /** Follow a deployment just started until its run finishes. */
  followDeployment(d: Omit<DeploymentRow, "id" | "createdAt">, now: number): void {
    this.db.query("INSERT INTO deployments (repository, workflow, title, run_id, after_run, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(d.repository, d.workflow, d.title, d.runId, d.afterRun, now);
  }

  openDeployment(repository: string, runId: number): DeploymentRow | null {
    return this.db.query(`SELECT ${DEPLOYMENT_COLUMNS} FROM deployments WHERE run_id = ? AND repository = ?`).get(runId, repository) as DeploymentRow | null;
  }

  /** Deployments recent enough to poll, as `runsToPoll` picks a schedule's runs. One whose run is not found is looked up `maxLookups` times. */
  deploymentsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, maxLookups: number, limit: number): DeploymentRow[] {
    return this.db
      .query(
        `SELECT ${DEPLOYMENT_COLUMNS} FROM deployments
         WHERE created_at >= ? AND (checked_at IS NULL OR checked_at <= ?) AND (run_id IS NOT NULL OR checks < ?)
         ORDER BY checked_at IS NOT NULL, checked_at, id LIMIT ?`,
      )
      .all(now - maxAgeMs, now - minIntervalMs, maxLookups, limit) as DeploymentRow[];
  }

  /** What a check of a followed deployment found; null when it found no run. A finished run is followed no longer, and told once if it did not succeed. */
  recordDeploymentStatus(d: DeploymentRow, run: { id: number; status: string; conclusion: string | null; htmlUrl: string } | null, now: number): void {
    if (run?.status !== "completed") return void this.db.query("UPDATE deployments SET run_id = COALESCE(run_id, ?), checks = checks + 1, checked_at = ? WHERE id = ?").run(run?.id ?? null, now, d.id);
    if (!this.db.query("DELETE FROM deployments WHERE id = ?").run(d.id).changes || QUIET_CONCLUSIONS.has(run.conclusion ?? "")) return;
    this.tell({ type: "deployment_failed", repository: d.repository, workflow: d.workflow, title: d.title, runId: run.id, conclusion: run.conclusion, htmlUrl: run.htmlUrl });
  }

  /** Match the immutable dispatch request, even if its schedule has since changed repositories. */
  openRun(repository: string, runId: number): AttemptRow | null {
    const row = this.db.query(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.run_id = ? AND a.workflow_status IS NOT 'completed'`).get(runId);
    if (!row) return null;
    const linked = attempt(row as Raw);
    return linked.request.repository.toLowerCase() === repository.toLowerCase() ? linked : null;
  }

  /** Runs whose workflow status is still open and recent enough to poll. */
  runsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, limit: number): AttemptRow[] {
    return this.db
      .query(
        `SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.run_id IS NOT NULL AND (a.workflow_status IS NULL OR a.workflow_status != 'completed')
           AND a.created_at >= ? AND (a.workflow_checked_at IS NULL OR a.workflow_checked_at <= ?)
         ORDER BY a.workflow_checked_at IS NOT NULL, a.workflow_checked_at, a.id LIMIT ?`,
      )
      .all(now - maxAgeMs, now - minIntervalMs, limit)
      .map((r) => attempt(r as Raw));
  }

  /** A null status records a failed check: the last known status stays, the check time advances. */
  recordWorkflowStatus(attemptId: number, status: string | null, conclusion: string | null, now: number): void {
    const completed = this.locked(() => {
      const before = this.db.query("SELECT workflow_status AS status, html_url AS htmlUrl FROM attempts WHERE id = ?").get(attemptId) as
        | { status: string | null; htmlUrl: string | null }
        | null;
      // A slower periodic read may arrive after a webhook already recorded completion.
      if (!before || before.status === "completed") return null;
      this.db
        .query(
          `UPDATE attempts SET workflow_status = COALESCE(?1, workflow_status),
             workflow_conclusion = CASE WHEN ?1 IS NULL THEN workflow_conclusion ELSE ?2 END, workflow_checked_at = ?3
           WHERE id = ?4`,
        )
        .run(status, conclusion, now, attemptId);
      return status === "completed" ? before : null;
    });
    if (completed && !QUIET_CONCLUSIONS.has(conclusion ?? "")) {
      this.emit(attemptId, (subject) => ({ ...subject, type: "run_failed", attemptId, conclusion, htmlUrl: completed.htmlUrl }));
    }
  }
}
