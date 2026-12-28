import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { nameProblem } from "@gettomo/core";
import { createPrivateDatabaseFile, openExistingDatabase } from "@gettomo/platform";

export function canonicalCwd(cwd: string): string {
  const absolute = resolve(cwd);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

export const validCwd = (cwd: unknown) =>
  cwd === null || (typeof cwd === "string" && isAbsolute(cwd) && !/\p{Cc}/u.test(cwd));

export function privateDatabase(file: string) {
  createPrivateDatabaseFile(file);
  const db = openExistingDatabase(file);
  db.run("PRAGMA busy_timeout=3000");
  return db;
}

// SQLite releases an uncommitted write lock on process death. The active bridge
// listener holds this lock on its own file so status probes never wait for scans.
export function acquire(home: string, busyTimeoutMs = 100) {
  const db = privateDatabase(join(home, "coordinator.lock"));
  try {
    db.run("PRAGMA busy_timeout=" + busyTimeoutMs);
    db.run("BEGIN IMMEDIATE");
    return () => db.close();
  } catch (e) {
    db.close();
    if ((e as { code?: string }).code === "SQLITE_BUSY") return null;
    throw e;
  }
}

interface Control {
  id: number;
  instance: string | null;
  pid: number | null;
  cwd: string | null;
  groupName?: string | null;
  stopped: number;
  started: number | null;
  checked: number | null;
  problem: string | null;
}

export interface BridgeStatus {
  readonly running: boolean;
  readonly cwd: string | null;
  readonly pid: number | null;
  readonly started: number | null;
  readonly lastScan: number | null;
  readonly problem: string | null;
  readonly switchedFrom?: string | null | undefined;
}

const schema = `
CREATE TABLE control(
  id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT, pid INTEGER, cwd TEXT,
  stopped INTEGER NOT NULL DEFAULT 0, started INTEGER, checked INTEGER, problem TEXT
) STRICT;
INSERT INTO control(id) VALUES(1);
PRAGMA user_version=3;`;

const baseControlColumns = ["id", "instance", "pid", "stopped", "started", "checked", "problem"];

function validateControlColumns(db: Database, required: readonly string[]) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control'").get())
    throw new Error("invalid coordinator table: control");
  const columns = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('control')")
      .all()
      .map(({ name }) => name),
  );
  if (required.some((name) => !columns.has(name)))
    throw new Error("invalid coordinator table: control");
  return columns;
}

const nullableTime = (value: unknown) =>
  value === null || (typeof value === "number" && Number.isFinite(value));

export const openState = (home: string) => {
  const db = privateDatabase(join(home, "coordinator.db"));
  const validateControlRow = (columns: ReadonlySet<string>) => {
    const row = db
      .query<Control, []>("SELECT * FROM control WHERE id=1 AND (SELECT COUNT(*) FROM control)=1")
      .get();
    if (!row) throw new Error("expected one coordinator control row");
    const cwd = columns.has("cwd") ? row.cwd : null;
    if (
      row.id !== 1 ||
      (row.instance !== null && (typeof row.instance !== "string" || !row.instance.trim())) ||
      (row.pid !== null &&
        (typeof row.pid !== "number" || !Number.isInteger(row.pid) || row.pid <= 0)) ||
      (columns.has("groupName") &&
        row.groupName !== null &&
        row.groupName !== undefined &&
        (typeof row.groupName !== "string" || nameProblem("group", row.groupName))) ||
      (row.stopped !== 0 && row.stopped !== 1) ||
      !nullableTime(row.started) ||
      !nullableTime(row.checked) ||
      (row.problem !== null && typeof row.problem !== "string") ||
      !validCwd(cwd) ||
      (row.instance === null) !== (row.pid === null) ||
      (row.instance === null && cwd !== null)
    )
      throw new Error("invalid coordinator control row");
    return { ...row, cwd };
  };
  const control = () =>
    validateControlRow(validateControlColumns(db, [...baseControlColumns, "cwd"]));
  try {
    db.transaction(() => {
      const version = db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()?.user_version;
      if (version === 0 && !db.query("SELECT name FROM sqlite_master WHERE type='table'").get()) {
        db.exec(schema);
      } else if (version === 1 || version === 2) {
        const columns = validateControlColumns(db, [...baseControlColumns, "groupName"]);
        if (columns.has("cwd")) throw new Error("invalid coordinator table: control");
        validateControlRow(columns);
        db.exec("ALTER TABLE control ADD COLUMN cwd TEXT; PRAGMA user_version=3;");
      } else if (version !== 3) {
        throw new Error("invalid coordinator database");
      }
      control();
    }).immediate();
  } catch (e) {
    db.close();
    throw e;
  }

  const statusSnapshot = () =>
    db
      .transaction(() => {
        const state = control();
        // The control transaction already serializes publication and release.
        const probe = state.instance ? acquire(home, 0) : null;
        const running = state.instance !== null && !probe;
        probe?.();
        return {
          instance: state.instance,
          status: {
            running,
            cwd: running ? state.cwd : null,
            pid: running ? state.pid : null,
            started: running ? state.started : null,
            lastScan: state.checked,
            problem: state.problem,
          },
        };
      })
      .immediate();

  return {
    db,
    control,
    status: () => statusSnapshot().status,
    statusSnapshot,
    close: () => db.close(),
  };
};
export type State = ReturnType<typeof openState>;
