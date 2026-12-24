import { SQL } from "bun";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Raw = Record<string, unknown>;
/** The rows of an answer, and how many it wrote. */
export type Rows = Raw[] & { count: number };

/**
 * A database a `Store` can be kept in. The store's SQL is the same for both kinds, with `?` or `?1` for a value; what
 * they do not both read, and how each lets one writer at a time in, is here.
 */
export interface Database {
  /** The connection, or the pool of them. */
  readonly db: SQL;
  /** For logs. */
  readonly kind: "SQLite" | "Postgres";
  /** The function that gives the largest of its arguments. */
  readonly greatest: string;
  /** The database's own time in milliseconds, which copies of Pipeline share where their clocks may differ. */
  readonly clock: string;
  /** Only one copy can use the database, so when one opens it any before it is gone. */
  readonly alone: boolean;
  /** A table of a JSON array's entries as text, in the column `value`. */
  entries(json: string): string;
  /** Where a new database starts, when it does not go through every migration. */
  readonly baseline?: { version: number; schema: string };
  /** The number of migrations the database has had. */
  version(sql: SQL): Promise<number>;
  /** Record that the database has now had this many. */
  migrated(sql: SQL, version: number): Promise<void>;
  /** Ready the database for use, or say why it can't be. */
  open(): Promise<void>;
  /** Send one statement on a connection a transaction has. */
  send(sql: SQL, text: string, values: unknown[]): Promise<Rows>;
  /** Run one statement on its own. */
  statement(text: string, values: unknown[]): Promise<Rows>;
  /** Run `work` in a transaction that is the only one writing. While `opening` it waits for as long as it takes. */
  transaction<T>(work: (sql: SQL) => Promise<T>, opening?: boolean): Promise<T>;
  /** Have every copy that listens hear `message` once the transaction `sql` is commits. */
  ring(sql: SQL, message: string): Promise<void>;
  /** Call `heard` with each message, and without one when some may have gone unheard: as it starts to listen, and again after losing its connection. */
  listen(heard: (message?: string) => void): Promise<void>;
  close(): Promise<void>;
}

/** The database can't be reached, or did not answer in time. Its message is fit for anyone to read. */
export class DatabaseUnavailable extends Error {
  constructor(readonly reason: string) {
    super("The database is unavailable");
  }
}

/** How long to wait for a turn: for another process to let go of an SQLite database, or for a Postgres connection or its lock. */
const WAIT_MS = 5_000;
const BUSY_RETRY_MS = 10;

export function sqlite(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new SQL({ adapter: "sqlite", filename: path });
  /** The statement or transaction that has, or waits last for, the connection. */
  let last: Promise<unknown> = Promise.resolve();

  /**
   * Run `work` once everything before it is done. There is one connection, and a statement sent to it while a
   * transaction is open would become part of that transaction, and be undone with it.
   */
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = last.then(async () => {
      for (const giveUpAt = performance.now() + WAIT_MS; ; await Bun.sleep(BUSY_RETRY_MS)) {
        try {
          return await work();
        } catch (err) {
          // Another process has the write lock. Nothing of this was kept, so it can be done again.
          if (!String((err as { code?: unknown }).code).startsWith("SQLITE_BUSY") || performance.now() > giveUpAt) throw err;
        }
      }
    });
    last = turn.catch(() => {});
    return turn;
  }

  const send = async (sql: SQL, text: string, values: unknown[] = []): Promise<Rows> => await sql.unsafe(text, values);
  return {
    db,
    kind: "SQLite",
    greatest: "MAX",
    clock: "CAST(unixepoch('subsec') * 1000 AS INTEGER)",
    alone: true,
    entries: (json) => `json_each(${json})`,
    async open() {
      // SQLite's own wait for a busy database would hold up everything else this process does; `inTurn` waits instead.
      for (const pragma of ["busy_timeout = 0", "journal_mode = WAL", "foreign_keys = ON"]) await inTurn(() => send(db, `PRAGMA ${pragma}`));
    },
    version: async (sql) => (await send(sql, "PRAGMA user_version"))[0]!.user_version as number,
    migrated: async (sql, version) => void (await send(sql, `PRAGMA user_version = ${version}`)),
    send,
    statement: (text, values) => inTurn(() => send(db, text, values)),
    transaction: (work) => inTurn(() => db.begin("immediate", work)),
    ring: async () => {},
    listen: async () => {},
    close: () => inTurn(() => db.close()),
  };
}

/** Connections one process opens at most: these for queries, and one that listens. */
const CONNECTIONS = 3;
/** What the copies ring and listen on. The change log says what the ring was about. */
const CHANNEL = "pipeline_changes";
const UNHEARD = "LISTEN gets no notifications over this connection, as through a pooler in transaction mode. Use a pooler in session mode, or connect to Postgres directly";
/** How long a statement or transaction may take. Past that the connection is taken for dead: a host that is gone says nothing. */
const ANSWER_MS = 15_000;
const OLDEST_POSTGRES = 16;
/** Names Pipeline's lock among those of the database. */
const LOCK = 7_473_669;
/**
 * The connection was lost or refused, or the server is starting, stopping, out of room, read-only after a failover,
 * or kept something waiting too long.
 */
const UNAVAILABLE = /^(ERR_POSTGRES_(CONNECTION|IDLE|LIFETIME)_|08|28|53|57P|55P03|25P03|25006)/;

/** At most `size` at once, in the order they came. One not let in after `WAIT_MS` fails without having started. */
function gate(size: number) {
  let free = size;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free) free--;
    else {
      await new Promise<void>((resolve, reject) => {
        const enter = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(enter), 1);
          reject(new DatabaseUnavailable("No connection came free in time"));
        }, WAIT_MS);
        waiting.push(enter);
      });
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

export function postgres(url: string): Database {
  // Bun gives a 64-bit integer as text unless asked for a BigInt, which `send` makes the number SQLite gives.
  const connect = (max = CONNECTIONS) => new SQL(url, { adapter: "postgres", max, connectionTimeout: WAIT_MS / 1000, bigint: true });
  let db = connect();
  /** Listens, on a connection of its own that Bun opens again whenever it is lost. */
  const bell = connect(1);
  const connection = gate(CONNECTIONS);
  /** Transactions wait for each other here, so that those waiting for the lock do not hold every connection. */
  const writer = gate(1);

  async function connected<T>(work: () => Promise<T>, opening = false): Promise<T> {
    return connection(async () => {
      const pool = db;
      // Closing the pool fails what waits on it. Others may have lost it too, and then the first to notice replaces it.
      const timer = opening ? undefined : setTimeout(() => {
        if (db === pool) db = connect();
        void pool.close({ timeout: 0 }).catch(() => {});
      }, ANSWER_MS);
      try {
        return await work();
      } catch (err) {
        const { code, errno, message } = err as { code?: unknown; errno?: unknown; message?: string };
        if (err instanceof SQL.SQLError && (UNAVAILABLE.test(String(code)) || UNAVAILABLE.test(String(errno)))) throw new DatabaseUnavailable(message ?? String(code));
        throw err;
      } finally {
        clearTimeout(timer);
      }
    });
  }

  async function send(sql: SQL, text: string, values: unknown[] = []): Promise<Rows> {
    let n = 0;
    // Postgres stores no NUL in a text.
    const rows: Rows = await sql.unsafe(text.replace(/\?(\d*)/g, (_, given) => `$${given || ++n}`), values.map((v) => (typeof v === "string" ? v.replaceAll("\0", "\ufffd") : v)));
    for (const row of rows) for (const key in row) if (typeof row[key] === "bigint") row[key] = Number(row[key]);
    return rows;
  }

  /** Refuse a connection that takes a LISTEN and then delivers nothing: only a ring that arrives tells. */
  async function hears(): Promise<void> {
    const { promise: answer, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => resolve(false), WAIT_MS);
    const channel = `${CHANNEL}_${crypto.randomUUID()}`;
    try {
      const listening = bell.listen(channel, () => resolve(true));
      const rung = listening.then(() => connected(() => db.notify(channel))).then(() => answer);
      if (!(await Promise.race([rung, answer]))) throw new Error(UNHEARD);
      await (await listening).unlisten();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get db() {
      return db;
    },
    kind: "Postgres",
    greatest: "GREATEST",
    clock: "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)",
    alone: false,
    entries: (json) => `jsonb_array_elements_text((${json})::text::jsonb)`,
    baseline: { version: 18, schema: POSTGRES_SCHEMA },
    async open() {
      const [row] = await connected(() => send(db, "SHOW server_version"), true);
      const version = String(row!.server_version);
      if (parseInt(version) < OLDEST_POSTGRES) throw new Error(`Postgres ${OLDEST_POSTGRES} or later is needed, and this is ${version}`);
      await hears();
    },
    async version(sql) {
      await send(sql, "CREATE TABLE IF NOT EXISTS migrations (version BIGINT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      return (await send(sql, "SELECT COALESCE(MAX(version), 0) AS version FROM migrations"))[0]!.version as number;
    },
    migrated: async (sql, version) => void (await send(sql, "INSERT INTO migrations (version) VALUES (?)", [version])),
    send,
    statement: (text, values) => connected(() => send(db, text, values)),
    transaction: (work, opening) => writer(() => connected(() => db.begin("read write", async (sql) => {
      // Another process that has the lock and is gone without a word loses it with its idle connection.
      const limits = opening ? "" : `SET LOCAL lock_timeout = ${WAIT_MS}; SET LOCAL idle_in_transaction_session_timeout = ${ANSWER_MS};`;
      await sql.unsafe(`${limits} SELECT pg_advisory_xact_lock(${LOCK})`);
      return work(sql);
    }), opening)),
    ring: async (sql, message) => void (await send(sql, "SELECT pg_notify(?, ?)", [CHANNEL, message])),
    listen: async (heard) => void (await bell.listen(CHANNEL, heard, () => heard())),
    async close() {
      await bell.close({ timeout: 0 });
      await db.close({ timeout: WAIT_MS / 1000 });
    },
  };
}

/**
 * What the store's first 18 migrations make of an SQLite database, for a new Postgres one. Text compares byte by byte,
 * as it does there, but for repository names, where case does not count.
 */
const POSTGRES_SCHEMA = `
CREATE COLLATION nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE TABLE api_tokens (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name TEXT COLLATE "C" NOT NULL,
  token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
  permissions TEXT NOT NULL,
  repositories TEXT,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at BIGINT,
  limits TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX api_tokens_active_name ON api_tokens (name) WHERE revoked_at IS NULL;
CREATE TABLE schedules (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name TEXT COLLATE "C" NOT NULL,
  repository TEXT COLLATE "C" NOT NULL,
  workflow TEXT COLLATE "C" NOT NULL,
  ref TEXT COLLATE "C" NOT NULL,
  inputs TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  enabled BIGINT NOT NULL,
  cursor_at BIGINT NOT NULL,
  next_run_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  created_by_token_id BIGINT REFERENCES api_tokens(id)
);
CREATE UNIQUE INDEX schedules_token_name ON schedules (created_by_token_id, name) WHERE created_by_token_id IS NOT NULL;
CREATE TABLE occurrences (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  schedule_id BIGINT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('scheduled', 'manual')),
  scheduled_at BIGINT NOT NULL,
  status TEXT COLLATE "C" NOT NULL CHECK (status IN ('claimed', 'attempted', 'skipped', 'missed')),
  retry_at BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE (schedule_id, kind, scheduled_at)
);
CREATE INDEX occurrences_status ON occurrences (status);
CREATE INDEX occurrences_recent ON occurrences (scheduled_at DESC, id DESC);
CREATE INDEX occurrences_schedule_recent ON occurrences (schedule_id, scheduled_at DESC, id DESC);
CREATE TABLE attempts (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  occurrence_id BIGINT NOT NULL REFERENCES occurrences(id) ON DELETE CASCADE,
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected', 'rate_limited', 'not_sent', 'unknown', 'abandoned')),
  request TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  finished_at BIGINT,
  http_status BIGINT,
  error TEXT,
  run_id BIGINT UNIQUE,
  run_url TEXT,
  html_url TEXT,
  workflow_status TEXT COLLATE "C",
  workflow_conclusion TEXT COLLATE "C",
  workflow_checked_at BIGINT,
  reconcile_count BIGINT NOT NULL DEFAULT 0,
  reconciled_at BIGINT
);
CREATE INDEX attempts_occurrence ON attempts (occurrence_id);
CREATE INDEX attempts_state ON attempts (state);
CREATE TABLE sessions (id_hash TEXT COLLATE "C" PRIMARY KEY, identity TEXT NOT NULL, expires_at BIGINT NOT NULL);
CREATE TABLE release_repositories (
  repository TEXT COLLATE nocase PRIMARY KEY,
  added_at BIGINT NOT NULL,
  patch_after_days BIGINT,
  patch_checked_at BIGINT,
  patch_cut_tag TEXT,
  patch_cut_at BIGINT
);
CREATE TABLE webhook (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  secret TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  delivered_at BIGINT,
  event TEXT,
  repository TEXT,
  catch_up TEXT
);
CREATE TABLE page_snapshots (
  kind TEXT COLLATE "C" NOT NULL,
  repository TEXT COLLATE nocase NOT NULL,
  source TEXT COLLATE "C" NOT NULL,
  answer TEXT NOT NULL,
  checked_at BIGINT NOT NULL DEFAULT 0,
  marked_at BIGINT NOT NULL DEFAULT 0,
  active BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, repository)
);
CREATE TABLE deployments (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  repository TEXT COLLATE nocase NOT NULL,
  workflow TEXT COLLATE "C" NOT NULL,
  title TEXT COLLATE "C" NOT NULL,
  run_id BIGINT,
  after_run BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  checks BIGINT NOT NULL DEFAULT 0,
  checked_at BIGINT
);
CREATE TABLE github_usage (
  hour BIGINT NOT NULL,
  cause TEXT COLLATE "C" NOT NULL,
  answer TEXT COLLATE "C" NOT NULL,
  n BIGINT NOT NULL,
  PRIMARY KEY (hour, cause, answer)
);
CREATE TABLE fixed_answers (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  repository TEXT COLLATE nocase NOT NULL,
  kind TEXT COLLATE "C" NOT NULL,
  key TEXT COLLATE "C" NOT NULL,
  source TEXT COLLATE "C" NOT NULL,
  answer TEXT NOT NULL,
  UNIQUE (repository, kind, key)
);
CREATE FUNCTION forget_repository() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  DELETE FROM page_snapshots WHERE kind = 'release' AND repository = OLD.repository;
  DELETE FROM fixed_answers WHERE repository = OLD.repository;
  RETURN OLD;
END $$;
CREATE TRIGGER forget_repository AFTER DELETE ON release_repositories FOR EACH ROW EXECUTE FUNCTION forget_repository();
CREATE TABLE changes (revision BIGINT PRIMARY KEY, change TEXT NOT NULL);
CREATE TABLE change_counter (id BIGINT PRIMARY KEY CHECK (id = 1), database TEXT NOT NULL, revision BIGINT NOT NULL);
INSERT INTO change_counter VALUES (1, gen_random_uuid()::text, 0);
`;
