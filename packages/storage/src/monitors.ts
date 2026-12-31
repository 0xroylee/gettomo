import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { Effect } from "effect";
import {
  FriendsError,
  monitorState,
  monitorLimits,
  validateMonitor,
  sameMonitorRequest,
  monitorRequestConflict,
  type Monitor,
  type MonitorEntry,
  type MonitorStore,
  type MonitorProgress,
} from "@gettomo/core";
import { createPrivateDatabaseFile, openExistingDatabase, isSqliteBusy } from "@gettomo/platform";

const writeRetryBudgetMs = 5000;
const table = `CREATE TABLE monitors (
 id INTEGER PRIMARY KEY,
 request_id TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL,
 body TEXT NOT NULL,
 digest TEXT NOT NULL
) STRICT`;
const index = "CREATE INDEX active_monitors ON monitors(state)";
const sequenceTable = `CREATE TABLE monitor_sequence (
 singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
 last_id INTEGER NOT NULL CHECK(last_id >= 0),
 digest TEXT NOT NULL
) STRICT`;
const generationTable = `CREATE TABLE monitor_generation (
 singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
 generation TEXT NOT NULL,
 digest TEXT NOT NULL
) STRICT`;
const blocked = () =>
  new FriendsError({
    code: "blocked",
    message: "Unreadable monitor store or record. Check monitors.db and its permissions.",
  });
type Row = { id: number; request_id: string; state: string; body: string; digest: string };
const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const timestamp = (value: string) => new Date(value).toISOString() === value;

// Called only inside add's immediate transaction. Removed rows must never free an ID.
function allocateId(db: Database): number {
  const sequence = db
    .query<{ last_id: number; digest: string }, []>(
      "SELECT last_id,digest FROM monitor_sequence WHERE singleton=1",
    )
    .get();
  if (
    !sequence ||
    !Number.isSafeInteger(sequence.last_id) ||
    sequence.last_id < 0 ||
    digest(String(sequence.last_id)) !== sequence.digest
  )
    throw blocked();
  let id = sequence.last_id + 1;
  const occupied = db.query("SELECT 1 FROM monitors WHERE id=?");
  while (Number.isSafeInteger(id) && occupied.get(id)) id++;
  if (!Number.isSafeInteger(id)) throw blocked();
  db.run("UPDATE monitor_sequence SET last_id=?,digest=? WHERE singleton=1", [
    id,
    digest(String(id)),
  ]);
  return id;
}

function decode(row: Row): Monitor {
  if (digest(row.body) !== row.digest) throw blocked();
  const m = JSON.parse(row.body) as Monitor;
  const active = m.state === monitorState.watching;
  if (
    // Creation accepts omitted defaults. Stored rows must contain the resolved values.
    m.title === undefined ||
    m.interval === undefined ||
    m.lifetime === undefined ||
    m.task === undefined ||
    m.run === undefined ||
    m.id !== row.id ||
    !Number.isSafeInteger(m.id) ||
    m.id < 1 ||
    m.requestId !== row.request_id ||
    m.state !== row.state ||
    !Object.values(monitorState).includes(m.state) ||
    !Number.isSafeInteger(m.revision) ||
    m.revision < 1 ||
    m.revision === Number.MAX_SAFE_INTEGER ||
    !timestamp(m.createdAt) ||
    !timestamp(m.updatedAt) ||
    !timestamp(m.deadline) ||
    Date.parse(m.deadline) !== Date.parse(m.createdAt) + m.lifetime * 1000 ||
    (active ? m.endedAt !== null : m.endedAt !== m.updatedAt) ||
    (m.lastCheckedAt !== null && !timestamp(m.lastCheckedAt)) ||
    (m.lastText !== null &&
      (typeof m.lastText !== "string" || Array.from(m.lastText).length > monitorLimits.text)) ||
    (m.lastText === null) !== (m.lastCheckedAt === null) ||
    !Number.isInteger(m.consecutiveErrors) ||
    m.consecutiveErrors < 0 ||
    m.consecutiveErrors > monitorLimits.errors ||
    (active && m.consecutiveErrors >= monitorLimits.errors) ||
    (m.state === monitorState.broken && m.consecutiveErrors !== monitorLimits.errors)
  )
    throw blocked();
  try {
    if (validateMonitor(m, m.requestId).title !== m.title) throw blocked();
  } catch {
    throw blocked();
  }
  return m;
}

function entry(row: Row): MonitorEntry {
  try {
    return decode(row);
  } catch {
    return {
      _tag: "UnreadableMonitor",
      id: row.id,
      problem: "blocked — unreadable monitor record",
    };
  }
}

function get(db: Database, id: number) {
  const row = db.query<Row, [number]>("SELECT * FROM monitors WHERE id=?").get(id);
  if (!row) throw new FriendsError({ code: "not-found", message: `No monitor #m${id}` });
  return decode(row);
}

function entries(db: Database, watchingOnly = false) {
  return (
    watchingOnly
      ? db
          .query<Row, [string]>("SELECT * FROM monitors WHERE state=? ORDER BY id")
          .all(monitorState.watching)
      : db.query<Row, []>("SELECT * FROM monitors ORDER BY id").all()
  ).map(entry);
}

export function makeMonitorStore(
  path: string,
  { readonly = false, bridge = false } = {},
): (typeof MonitorStore)["Service"] & { close: () => void } {
  // Discovery runs on the bridge loop. Skip a busy store on this tick and retry on the next.
  const busyTimeoutMs = bridge ? 20 : 5000;
  let handle: Database | undefined;
  // Version 1 IDs belong to the same legacy sequence as pre-upgrade Slack receipts.
  let generation = "";
  function open() {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || (stat.mode & 0o777) !== 0o600)) throw blocked();
    if (handle) return handle;
    if (readonly) throw blocked();
    createPrivateDatabaseFile(path);
    const db = openExistingDatabase(path);
    try {
      db.run("PRAGMA busy_timeout=" + busyTimeoutMs);
      db.transaction(() => {
        const version = db
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get()?.user_version;
        const schema = db
          .query<{ sql: string }, []>(
            "SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid",
          )
          .all();
        if (!version && !schema.length) {
          generation = randomUUID();
          db.exec(
            [table, index, sequenceTable, generationTable, "PRAGMA user_version=2"].join("; "),
          );
          db.run("INSERT INTO monitor_generation VALUES (1,?,?)", [generation, digest(generation)]);
          db.run("INSERT INTO monitor_sequence VALUES (1,0,?)", [digest("0")]);
          return;
        }
        if (version === 2) {
          if (schema.pop()?.sql !== generationTable) throw blocked();
          const row = db
            .query<{ generation: string; digest: string }, []>(
              "SELECT generation,digest FROM monitor_generation WHERE singleton=1",
            )
            .get();
          if (!row?.generation || digest(row.generation) !== row.digest) throw blocked();
          generation = row.generation;
        } else if (version === 1) generation = "";
        else throw blocked();
        if (
          schema[0]?.sql !== table ||
          schema[1]?.sql !== index ||
          // A missing sequence blocks allocation, but existing monitors can still run.
          (schema.length !== 2 && (schema.length !== 3 || schema[2]?.sql !== sequenceTable))
        )
          throw blocked();
      }).immediate();
      handle = db;
      return db;
    } catch (e) {
      db.close();
      throw e;
    }
  }
  function use<A>(body: (db: Database) => A, write = false, nonBlocking = false) {
    return Effect.try({
      try: () => {
        const db = open();
        if (!write) return body(db);
        // A blocking SQLite wait here would also pause the bridge's runtime scans.
        if (nonBlocking) db.run("PRAGMA busy_timeout=0");
        try {
          return db.transaction(() => body(db)).immediate();
        } finally {
          if (nonBlocking) db.run("PRAGMA busy_timeout=" + busyTimeoutMs);
        }
      },
      catch: (e) =>
        e instanceof FriendsError
          ? e
          : isSqliteBusy(e)
            ? new FriendsError({ code: "storage", message: "Monitor store busy. Retry." })
            : blocked(),
    });
  }
  const change = (id: number, now: string, progress?: MonitorProgress, revision?: number) =>
    use(
      (db) => {
        const m = get(db, id);
        if (
          m.state !== monitorState.watching ||
          (revision !== undefined && revision !== m.revision)
        )
          throw new FriendsError({
            code: "conflict",
            message: `Monitor #m${id} is already ${m.state} or has changed.`,
          });
        const { state, lastCheckedAt, lastText, consecutiveErrors } = progress ?? {
          ...m,
          state: monitorState.stopped,
        };
        const body = JSON.stringify({
          ...m,
          state,
          lastCheckedAt,
          lastText,
          consecutiveErrors,
          updatedAt: now,
          endedAt: state === monitorState.watching ? null : now,
          revision: m.revision + 1,
        });
        db.run("UPDATE monitors SET body=?,state=?,digest=? WHERE id=?", [
          body,
          state,
          digest(body),
          id,
        ]);
        return get(db, id);
      },
      true,
      revision !== undefined,
    );
  return {
    close: () => {
      handle?.close();
      handle = undefined;
    },
    get: (id) => use((db) => get(db, id)),
    snapshot: () => use((db) => ({ generation, entries: entries(db) })),
    list: (watchingOnly) => use((db) => entries(db, watchingOnly)),
    add: (input, now) =>
      use((db) => {
        const next = validateMonitor(input, input.requestId);
        const prior = db
          .query<Row, [string]>("SELECT * FROM monitors WHERE request_id=?")
          .get(next.requestId);
        if (prior) {
          const existing = decode(prior);
          if (!sameMonitorRequest(existing, next))
            throw new FriendsError({
              code: "conflict",
              message: monitorRequestConflict,
            });
          return existing;
        }
        const active = db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM monitors WHERE state=?",
          )
          .get(monitorState.watching)!.count;
        if (active >= monitorLimits.active)
          throw new FriendsError({
            code: "conflict",
            message: "At most 20 monitors can be watching",
          });
        const id = allocateId(db);
        const state = monitorState.watching;
        const body = JSON.stringify({
          ...next,
          id,
          state,
          createdAt: now,
          updatedAt: now,
          endedAt: null,
          deadline: new Date(Date.parse(now) + next.lifetime * 1000).toISOString(),
          lastText: null,
          lastCheckedAt: null,
          consecutiveErrors: 0,
          revision: 1,
        });
        db.run("INSERT INTO monitors VALUES (?,?,?,?,?)", [
          id,
          next.requestId,
          state,
          body,
          digest(body),
        ]);
        return get(db, id);
      }, true),
    update: (id, progress, now, expected) =>
      Effect.gen(function* () {
        // Retry only the same compare-and-set, keeping the original result and check time.
        const write = change(id, now, progress, expected);
        let remaining = writeRetryBudgetMs;
        for (let delay = 50; remaining > 0; delay = Math.min(delay * 2, 1000)) {
          const attempt = yield* Effect.result(write);
          if (attempt._tag === "Success") return attempt.success;
          if (attempt.failure.code !== "storage") return yield* Effect.fail(attempt.failure);
          const wait = Math.min(delay, remaining);
          yield* Effect.sleep(wait);
          remaining -= wait;
        }
        return yield* write;
      }),
    stop: (id, now) => change(id, now),
  };
}
