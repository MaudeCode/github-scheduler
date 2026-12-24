import type { SQL } from "bun";
import { Database as SqliteFile } from "bun:sqlite";
import { loadDatabaseUrl } from "./config";
import { DatabaseUnavailable, postgres, type Database } from "./database";
import { SCHEMA_VERSION, migrate } from "./store";

/** The tables that are copied. One that refers to another comes after it. */
export const COPIED = [
  "api_tokens", "schedules", "occurrences", "attempts", "sessions", "webhook", "release_repositories",
  "deployments", "starts", "page_snapshots", "fixed_answers", "github_usage", "rate_limits",
];
/**
 * The tables that are not. The change log goes on in both databases if someone goes back to the file, so the new one
 * keeps the log of its own that it was made with, and open pages read everything once. The copies of Pipeline that ran
 * on the file are gone, and an attempt one of them left pending becomes unknown. A sign-in under way lasts minutes.
 */
export const LEFT_OUT = ["changes", "change_counter", "migrations", "copies", "sign_ins"];
/** Of those, the ones that can have rows in a database nothing has been written to. */
const NEVER_EMPTY = ["change_counter", "migrations", "copies", "sign_ins"];

const ROWS_AT_ONCE = 100;

/** Why nothing was imported. Its message is fit for anyone to read. */
class Refused extends Error {}

/** Copy everything Pipeline keeps from an SQLite file into an empty Postgres database, or change neither. The rows of each table. */
async function importSqlite(file: string, url: string): Promise<[table: string, rows: number][]> {
  const source = openSource(file);
  const on = postgres(url);
  try {
    await on.open();
    return await on.transaction(async (sql) => {
      await refuseData(on, sql);
      await migrate(on, sql);
      const copied: [string, number][] = [];
      for (const table of COPIED) copied.push([table, await copy(source, on, sql, table)]);
      await continueIds(source, on, sql);
      return copied;
    }, true);
  } finally {
    source.close();
    await on.close();
  }
}

/** The file as it is now, whatever is written to it meanwhile. */
function openSource(file: string): SqliteFile {
  let source: SqliteFile | undefined;
  try {
    source = new SqliteFile(file, { readonly: true });
    source.run("BEGIN");
    const { user_version: version } = source.query("PRAGMA user_version").get() as { user_version: number };
    const sound = (source.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check === "ok";
    if (!sound) throw new Refused(`${file} is damaged: it fails SQLite's integrity check. Import a backup instead.`);
    if (!version) throw new Refused(`${file} is not a Pipeline database.`);
    if (version < SCHEMA_VERSION) throw new Refused(`${file} is from an older release (schema ${version}, and this release has ${SCHEMA_VERSION}). Start this release on it once without DATABASE_URL, stop it, and import again.`);
    if (version > SCHEMA_VERSION) throw new Refused(`${file} is from a newer release (schema ${version}, and this release has ${SCHEMA_VERSION}). Import it with that release.`);
    return source;
  } catch (err) {
    source?.close();
    if (err instanceof Refused) throw err;
    throw new Refused(`Could not read ${file}: ${(err as Error).message}`);
  }
}

async function refuseData(on: Database, sql: SQL): Promise<void> {
  for (const { name } of await on.send(sql, "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() ORDER BY name", [])) {
    if (NEVER_EMPTY.includes(name as string)) continue;
    if ((await on.send(sql, `SELECT 1 FROM "${name}" LIMIT 1`, [])).length) throw new Refused(`The Postgres database already holds data (in ${name}). Import into an empty one.`);
  }
}

async function copy(source: SqliteFile, on: Database, sql: SQL, table: string): Promise<number> {
  const columns = (source.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(({ name }) => `"${name}"`).join(", ");
  // Postgres stores no NUL in a text, and refuses one that is escaped in JSON.
  const json = (rows: unknown[]) => JSON.stringify(rows, (_, value) => (typeof value === "string" ? value.replaceAll("\0", "\ufffd") : value));
  const insert = (rows: unknown[]) => on.send(sql, `INSERT INTO "${table}" (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::"${table}", (?)::text::json)`, [json(rows)]);
  try {
    let batch: unknown[] = [];
    for (const row of source.query(`SELECT ${columns} FROM "${table}"`).iterate()) {
      if (batch.push(row) < ROWS_AT_ONCE) continue;
      await insert(batch);
      batch = [];
    }
    if (batch.length) await insert(batch);
  } catch (err) {
    // Not the message, which can quote the value that was refused.
    const { errno, code } = err as { errno?: unknown; code?: unknown };
    throw new Refused(`Could not copy ${table} (error ${errno ?? code}).`);
  }
  const { n } = source.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
  const arrived = (await on.send(sql, `SELECT COUNT(*) AS n FROM "${table}"`, []))[0]!.n;
  if (arrived !== n) throw new Refused(`Could not copy ${table}: it has ${n} rows, and ${arrived} arrived.`);
  return n;
}

/** Have each table number its next row above every one the file has had, so the ID of a deleted one is not given out again. */
async function continueIds(source: SqliteFile, on: Database, sql: SQL): Promise<void> {
  for (const { name } of await on.send(sql, "SELECT table_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND is_identity = 'YES' AND column_name = 'id'", [])) {
    if (!COPIED.includes(name as string)) continue;
    const { last } = source.query(`SELECT MAX(COALESCE((SELECT MAX(id) FROM "${name}"), 0), COALESCE((SELECT seq FROM sqlite_sequence WHERE name = ?), 0)) AS last`).get(name as string) as { last: number };
    await on.send(sql, `ALTER TABLE "${name}" ALTER COLUMN id RESTART WITH ${Number(last) + 1}`, []);
  }
}

if (import.meta.main) {
  try {
    const [file, ...rest] = process.argv.slice(2);
    if (!file || rest.length) throw new Refused("Usage: bun src/import-sqlite.ts <file>");
    const errors: string[] = [];
    const url = loadDatabaseUrl(process.env, errors);
    if (errors.length) throw new Refused(errors.join("\n"));
    if (!url) throw new Refused("Set DATABASE_URL (or DATABASE_URL_FILE) to the Postgres database to import into.");
    const copied = await importSqlite(file, url);
    for (const [table, rows] of copied) console.log(`${table.padEnd(22)}${rows}`);
    console.log(`Imported ${file} into Postgres. Every count matches.`);
  } catch (err) {
    console.error(`${err instanceof DatabaseUnavailable ? `Could not reach the Postgres database: ${err.reason}` : (err as Error).message}\nNothing was imported.`);
    process.exit(1);
  }
}
