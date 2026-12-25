import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
