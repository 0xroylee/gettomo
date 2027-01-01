import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import {
  FriendsError,
  type GroupRun,
  type NewRun,
  type RunEntry,
  type RunQueue,
  type RunState,
  runStates,
} from "@gettomo/core";
import {
  createPrivateDatabaseFile,
  isSqliteBusy,
  openExistingDatabase,
  openReadonlyDatabase,
  ReadonlyDatabaseChanged,
} from "@gettomo/platform";
import { Effect } from "effect";

type RunQueueShape = (typeof RunQueue)["Service"];

const VERSION = 2;
const SCHEMA = `
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  grp TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL,
  lim INTEGER NOT NULL,
  lead TEXT NOT NULL,
  runtime TEXT NOT NULL,
  host TEXT NOT NULL,
  state TEXT NOT NULL,
  lead_task INTEGER,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
PRAGMA user_version = ${VERSION};`;

type Row = Record<string, unknown>;

class Unreadable extends Error {}

const text = (row: Row, key: string) => {
  const value = row[key];
  if (typeof value !== "string" || value === "") throw new Error(`column ${key} is not text`);
  return value;
};

const toRun = (row: Row): GroupRun => {
  const limit = row["lim"];
  const lead = row["lead_task"];
  const note = row["note"];
  const state = text(row, "state");
  if (typeof row["id"] !== "number") throw new Error("column id is not an integer");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 8)
    throw new Error("column lim is out of range");
  if (lead !== null && (typeof lead !== "number" || !Number.isInteger(lead) || lead < 1))
    throw new Error("column lead_task is not a task ID");
  if (note !== null && typeof note !== "string") throw new Error("column note is not text");
  if (!(runStates as readonly string[]).includes(state))
    throw new Error(`column state has unknown value "${state}"`);
  // A run can stop before its lead request is sent, but it cannot progress without one.
  if ((state === "active" || state === "completed") && lead === null)
    throw new Error(`a ${state} run has no lead task`);
  return {
    id: row["id"],
    requestId: text(row, "request_id"),
    group: text(row, "grp"),
    prompt: text(row, "prompt"),
    cwd: text(row, "cwd"),
    limit,
    lead: text(row, "lead"),
    runtime: text(row, "runtime"),
    host: text(row, "host"),
    state: state as RunState,
    leadTask: lead as number | null,
    note: note as string | null,
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
};

const missingRun = (id: number) =>
  new FriendsError({
    code: "not-found",
    message: `no run #${id}. Run 'gettomo run list' to list runs.`,
  });

const readRun = (handle: Database, id: number) => {
  const row = handle.query("SELECT * FROM runs WHERE id = ?").get(id) as Row | null;
  if (row === null) throw missingRun(id);
  try {
    return toRun(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `run #${id} is unreadable (${(error as Error).message}). It was left unchanged and will not be advanced until it is repaired.`,
    });
  }
};

const priorRun = (handle: Database, run: NewRun) => {
  const prior = handle.query("SELECT id FROM runs WHERE request_id = ?").get(run.requestId) as {
    id: number;
  } | null;
  if (!prior) return null;
  const stored = readRun(handle, prior.id);
  const same =
    stored.group === run.group &&
    stored.prompt === run.prompt &&
    stored.cwd === run.cwd &&
    stored.limit === run.limit &&
    stored.lead === run.lead &&
    stored.runtime === run.runtime &&
    stored.host === run.host;
  return { _tag: same ? ("Existing" as const) : ("Mismatch" as const), run: stored };
};

const verifySchema = (handle: Database, initialize = false) => {
  const { user_version: version } = handle.query("PRAGMA user_version").get() as {
    user_version: number;
  };
  const tables = handle
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map(({ name }) => name);
  if (initialize && version === 0 && tables.length === 0) handle.exec(SCHEMA);
  else if (version !== VERSION || tables.join() !== "runs")
    throw new Unreadable("not a GetTomo run queue of a supported version");
};

const checkedOpen = <A>(open: () => A): A => {
  try {
    return open();
  } catch (error) {
    if (error instanceof ReadonlyDatabaseChanged || isSqliteBusy(error)) throw error;
    throw new Unreadable((error as Error).message);
  }
};

/**
 * Queued group runs in `<home>/runs.db`. Older Friends versions never open this file, so a
 * rollback keeps working. An existing file that is not this store is never modified.
 */
export const makeRunQueue = (
  path: string,
  { readonly = false }: { readonly readonly?: boolean } = {},
): RunQueueShape & { readonly close: () => void } => {
  let db: Database | null = null;
  const databaseStat = () => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || (st.mode & 0o077) !== 0))
      throw new Unreadable("it must be a private regular file (mode 0600)");
    return st;
  };
  const open = () => {
    if (db) return db;
    if (readonly) throw new FriendsError({ code: "storage", message: "Run queue is read-only." });
    databaseStat();
    createPrivateDatabaseFile(path);
    const handle = checkedOpen(() => openExistingDatabase(path));
    try {
      handle.run("PRAGMA busy_timeout = 5000");
      handle.transaction(() => checkedOpen(() => verifySchema(handle, true))).immediate();
    } catch (error) {
      handle.close();
      throw error;
    }
    db = handle;
    return handle;
  };
  const readSnapshot = <A>(missing: () => A, body: (handle: Database) => A): A => {
    if (!databaseStat()?.size) return missing();
    const handle = checkedOpen(() => openReadonlyDatabase(path, 5000));
    try {
      checkedOpen(() => verifySchema(handle));
      return body(handle);
    } finally {
      handle.close();
    }
  };
  const read = <A>(missing: () => A, body: (handle: Database) => A): A =>
    readonly ? readSnapshot(missing, body) : body(open());
  const use = <A>(action: string, body: () => A) =>
    Effect.suspend((): Effect.Effect<A, FriendsError> => {
      try {
        return Effect.succeed(body());
      } catch (error) {
        if (error instanceof ReadonlyDatabaseChanged || isSqliteBusy(error))
          return Effect.fail(
            new FriendsError({
              code: "storage",
              message:
                error instanceof ReadonlyDatabaseChanged
                  ? "Run queue changed. Retry the read."
                  : "Run queue is busy. Retry the operation.",
            }),
          );
        if (error instanceof FriendsError) return Effect.fail(error);
        if (error instanceof Unreadable)
          return Effect.fail(
            new FriendsError({
              code: "blocked",
              message: `the run queue ${path} is unreadable (${error.message}). It was left unchanged; queued runs are blocked until it is restored or moved aside.`,
            }),
          );
        return Effect.fail(
          new FriendsError({
            code: "storage",
            message: `cannot ${action}: ${(error as Error).message}`,
          }),
        );
      }
    });
  return {
    location: path,
    close: () => {
      db?.close();
      db = null;
    },
    replay: (run) =>
      use("read the run", () =>
        readSnapshot(
          () => null,
          (handle) => priorRun(handle, run),
        ),
      ),
    add: (run, now) =>
      use("queue the run", () => {
        const handle = open();
        return handle
          .transaction(() => {
            const prior = priorRun(handle, run);
            if (prior) return prior;
            const inserted = handle
              .query(
                `INSERT INTO runs (request_id, grp, prompt, cwd, lim, lead, runtime, host, state,
                   created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?) RETURNING id`,
              )
              .get(
                run.requestId,
                run.group,
                run.prompt,
                run.cwd,
                run.limit,
                run.lead,
                run.runtime,
                run.host,
                now,
                now,
              ) as {
              id: number;
            };
            return { _tag: "Added" as const, run: readRun(handle, inserted.id) };
          })
          .immediate();
      }),
    list: () =>
      use("list runs", () =>
        read<readonly RunEntry[]>(
          () => [],
          (handle) =>
            (handle.query("SELECT * FROM runs ORDER BY id").all() as Row[]).map((row): RunEntry => {
              try {
                return { _tag: "Run", run: toRun(row) };
              } catch (error) {
                return {
                  _tag: "UnreadableRun",
                  id: typeof row["id"] === "number" ? row["id"] : 0,
                  problem: (error as Error).message,
                };
              }
            }),
        ),
      ),
    get: (id) =>
      use(`read run #${id}`, () =>
        read(
          () => {
            throw missingRun(id);
          },
          (handle) => readRun(handle, id),
        ),
      ),
    update: (id, patch, now, expected) =>
      use(`update run #${id}`, () => {
        const handle = open();
        return handle
          .transaction(() => {
            const current = readRun(handle, id);
            if (current.state !== expected) return current;
            handle
              .query(
                "UPDATE runs SET state = ?, lead_task = ?, note = ?, updated_at = ? WHERE id = ?",
              )
              .run(
                patch.state ?? current.state,
                patch.leadTask ?? current.leadTask,
                patch.note === undefined ? current.note : patch.note,
                now,
                id,
              );
            return readRun(handle, id);
          })
          .immediate();
      }),
  };
};
