import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dirname } from "node:path";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./private-files.ts";

/** Create a private SQLite file before an adapter opens it. Existing files keep their mode and bytes. */
export function createPrivateDatabaseFile(path: string): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
  try {
    writeFileSync(path, "", { flag: "wx", mode: PRIVATE_FILE_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Open a file whose path and format are governed by the calling adapter. */
export const openExistingDatabase = (path: string, readonly = false): Database =>
  new Database(path, { create: false, readonly, readwrite: !readonly, strict: true });

export class ReadonlyDatabaseChanged extends Error {
  constructor() {
    super("Database changed while opening a read-only snapshot. Retry the read.");
  }
}

/** Opens existing state for queries without initializing a database or changing its journal mode. */
export function openReadonlyDatabase(path: string, busyTimeoutMs = 5000): Database {
  const probe = (filename: string, readonly: boolean) => {
    const db = openExistingDatabase(filename, readonly);
    try {
      db.run("PRAGMA query_only = ON");
      db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      // Access the schema now so WAL/VFS errors are handled before returning the handle.
      db.query("PRAGMA schema_version").get();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };
  try {
    return probe(path, true);
  } catch (error) {
    if (!String((error as { code?: string }).code).startsWith("SQLITE_CANTOPEN")) throw error;
  }
  const wal = () => lstatSync(path + "-wal", { throwIfNoEntry: false });
  if (wal()?.size) return probe(path, false);

  // Some VFSes cannot open a checkpointed WAL header read-only after its sidecars are gone.
  const db = probe(pathToFileURL(path).href + "?immutable=1", true);
  try {
    if (wal()) throw new ReadonlyDatabaseChanged();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export const isSqliteBusy = (error: unknown): boolean => {
  const code = String((error as { code?: unknown }).code ?? "");
  return (
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is (locked|busy)/i.test((error as Error).message ?? "")
  );
};

/** Call after validation. SQLite can bypass busy_timeout during the journal-mode switch. */
export function enableSqliteWal(db: Database, timeoutMs: number): void {
  for (let deadline = Date.now() + timeoutMs; ; ) {
    try {
      if (
        db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal"
      )
        db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Bun.sleepSync(20);
    }
  }
}
