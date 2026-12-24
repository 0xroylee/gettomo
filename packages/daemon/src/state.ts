import { Database } from "bun:sqlite";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { FriendsError, nameProblem, type Blocker, type SessionSummary } from "@gettomo/core";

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
  try {
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const db = new Database(file, { readwrite: true, strict: true });
  db.run("PRAGMA busy_timeout=3000");
  return db;
}

// SQLite releases an uncommitted write lock on process death. The leader holds
// this lock on its own file so status and queue writes never wait for a scan.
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

export interface Job {
  id: number;
  token: string;
  target: string;
  host: string;
  cwd: string;
  prompt: string;
  agent: string | null;
  source: number | null;
  period: number | null;
  due: number;
  state: string;
  lastTask: number | null;
  note: string | null;
}

interface Control {
  id: number;
  instance: string | null;
  pid: number | null;
  cwd: string | null;
  groupName: string | null;
  stopped: number;
  started: number | null;
  checked: number | null;
  problem: string | null;
}
const schema = `
CREATE TABLE control(
  id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT, pid INTEGER, groupName TEXT,
  stopped INTEGER NOT NULL DEFAULT 0, started INTEGER, checked INTEGER, problem TEXT
) STRICT;
INSERT INTO control(id) VALUES(1);
CREATE TABLE snapshot(
  agent TEXT PRIMARY KEY, host TEXT NOT NULL, friend TEXT NOT NULL, task INTEGER, kind TEXT NOT NULL, action TEXT
) STRICT;
CREATE TABLE events(
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, friend TEXT, task INTEGER, message TEXT NOT NULL
) STRICT;
CREATE TABLE jobs(
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, target TEXT NOT NULL, host TEXT NOT NULL,
  cwd TEXT NOT NULL, prompt TEXT NOT NULL, agent TEXT, source INTEGER, period INTEGER, due INTEGER NOT NULL,
  state TEXT NOT NULL, lastTask INTEGER, note TEXT,
  CHECK ((agent IS NULL AND source IS NULL AND period >= 60000 AND period IS NOT NULL) OR
         (agent IS NOT NULL AND source IS NOT NULL AND period IS NULL))
) STRICT;
CREATE INDEX due_jobs ON jobs(state,due);
CREATE TABLE daily(day TEXT PRIMARY KEY, summary TEXT NOT NULL) STRICT;
PRAGMA user_version=1;`;

const requiredColumns = {
  control: [
    "id",
    "instance",
    "pid",
    "groupName",
    "stopped",
    "started",
    "checked",
    "problem",
    "cwd",
  ],
  snapshot: [
    "agent",
    "host",
    "friend",
    "task",
    "kind",
    "action",
    "progress",
    "quietSince",
    "changed",
  ],
  events: ["id", "at", "kind", "friend", "task", "message"],
  jobs: [
    "id",
    "token",
    "target",
    "host",
    "cwd",
    "prompt",
    "agent",
    "source",
    "period",
    "due",
    "state",
    "lastTask",
    "note",
  ],
  daily: ["day", "summary"],
};

function validateSchema(db: Database) {
  const tables = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map(({ name }) => name),
  );
  const tableInfo = db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)");
  for (const [table, required] of Object.entries(requiredColumns)) {
    const columns = new Set(tableInfo.all(table).map(({ name }) => name));
    if (!tables.has(table) || required.some((name) => !columns.has(name)))
      throw new Error("invalid coordinator table: " + table);
  }
}

const nullableTime = (value: unknown) =>
  value === null || (typeof value === "number" && Number.isFinite(value));

export const openState = (home: string) => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = privateDatabase(join(home, "coordinator.db"));
  const control = () => {
    const row = db
      .query<Control, []>("SELECT * FROM control WHERE id=1 AND (SELECT COUNT(*) FROM control)=1")
      .get();
    if (!row) throw new Error("expected one coordinator control row");
    if (
      row.id !== 1 ||
      (row.instance !== null && (typeof row.instance !== "string" || !row.instance.trim())) ||
      (row.pid !== null &&
        (typeof row.pid !== "number" || !Number.isInteger(row.pid) || row.pid <= 0)) ||
      (row.groupName !== null &&
        (typeof row.groupName !== "string" || nameProblem("group", row.groupName))) ||
      (row.stopped !== 0 && row.stopped !== 1) ||
      !nullableTime(row.started) ||
      !nullableTime(row.checked) ||
      (row.problem !== null && typeof row.problem !== "string") ||
      !validCwd(row.cwd) ||
      (row.instance === null) !== (row.pid === null) ||
      (row.instance === null && row.cwd !== null)
    )
      throw new Error("invalid coordinator control row");
    return row;
  };
  try {
    db.transaction(() => {
      const version = db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()?.user_version;
      if (version === 0 && !db.query("SELECT name FROM sqlite_master WHERE type='table'").get())
        db.exec(schema);
      else if (version !== 1 && version !== 2 && version !== 3)
        throw new Error("invalid coordinator database");
      if (!db.query("SELECT id FROM control WHERE id=1").get())
        throw new Error("missing coordinator state");
      if (version === 0 || version === 1)
        db.exec(`
        ALTER TABLE snapshot ADD COLUMN progress TEXT;
        ALTER TABLE snapshot ADD COLUMN quietSince INTEGER;
        ALTER TABLE snapshot ADD COLUMN changed INTEGER;
        PRAGMA user_version=2;`);
      if (version !== 3) db.exec("ALTER TABLE control ADD COLUMN cwd TEXT; PRAGMA user_version=3;");
      validateSchema(db);
      control();
    }).immediate();
  } catch (e) {
    db.close();
    throw e;
  }

  const event = (
    kind: string,
    message: string,
    friend: string | null = null,
    task: number | null = null,
  ) => {
    db.run("INSERT INTO events(at,kind,friend,task,message) VALUES(?,?,?,?,?)", [
      Date.now(),
      kind,
      friend,
      task,
      message,
    ]);
    db.run("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events)-1000");
  };
  const jobs = () => db.query<Job, []>("SELECT * FROM jobs ORDER BY id").all();
  const blockers = () =>
    db
      .query<Blocker, []>(`SELECT agent,host,friend,task,kind,action AS message,changed AS at
    FROM snapshot WHERE task IS NOT NULL AND changed IS NOT NULL AND kind IN ('permission','error','unavailable','blocked','stalled')
    ORDER BY changed,task`)
      .all();
  const digest = () => {
    const counts = db
      .query<{ monitored: number; active: number; attention: number; stalled: number }, []>(`
      SELECT count(*) monitored,count(*) FILTER(WHERE kind IN ('running','stalled')) active,
      count(*) FILTER(WHERE kind='stalled') stalled,
      count(*) FILTER(WHERE action IS NOT NULL) attention FROM snapshot`)
      .get()!;
    const pending = db
      .query<{ pending: number }, []>(
        "SELECT COUNT(*) pending FROM jobs WHERE state IN ('queued','waiting','sending')",
      )
      .get()!.pending;
    return { ...counts, pending };
  };
  const refresh = (
    rows: ReadonlyArray<SessionSummary>,
    group: string | null,
    stallMs = 900000,
    label = "the runtime",
  ) =>
    db
      .transaction(() => {
        if (control().groupName !== group) return;
        const old = new Map(
          db
            .query<
              {
                agent: string;
                friend: string;
                host: string;
                task: number | null;
                kind: string;
                action: string | null;
                progress: string | null;
                quietSince: number | null;
                changed: number | null;
              },
              []
            >("SELECT * FROM snapshot")
            .all()
            .map((row) => [row.agent, row]),
        );
        const now = Date.now();
        for (const row of rows) {
          if (!row.friend) continue;
          const previous = old.get(row.agentId);
          const same =
            previous?.host === row.host &&
            previous.friend === row.friend &&
            previous.task === row.taskId;
          const progress = row.status === "running" ? row.updatedAt : null;
          const quietSince =
            progress === null
              ? null
              : ((same && previous.progress === progress ? previous.quietSince : null) ?? now);
          const stalled = quietSince !== null && now - quietSince >= stallMs;
          const blocked =
            row.status === "idle" &&
            (row.taskStatus === "uncertain" || row.taskStatus === "failed");
          const kind = stalled ? "stalled" : blocked ? "blocked" : row.status;
          const action = stalled
            ? "No reported progress. Inspect the running session in " + label + "."
            : row.action;
          old.delete(row.agentId);
          if (
            same &&
            previous.kind === kind &&
            previous.action === action &&
            previous.changed !== null
          ) {
            if (previous.progress !== progress)
              db.run("UPDATE snapshot SET progress=?,quietSince=? WHERE agent=?", [
                progress,
                quietSince,
                row.agentId,
              ]);
            continue;
          }
          db.run(
            "INSERT OR REPLACE INTO snapshot(agent,host,friend,task,kind,action,progress,quietSince,changed) VALUES(?,?,?,?,?,?,?,?,?)",
            [
              row.agentId,
              row.host,
              row.friend,
              row.taskId,
              kind,
              action,
              progress,
              quietSince,
              now,
            ],
          );
          event(kind, action ?? "Session is " + kind, row.friend, row.taskId);
        }
        for (const item of old.values()) {
          db.run("DELETE FROM snapshot WHERE agent=?", [item.agent]);
          event("unlisted", "No longer visible in this watch", item.friend, item.task);
        }
        db.run("UPDATE control SET checked=?,problem=NULL", [now]);
        const day = new Date(now).toISOString().slice(0, 10);
        const counts = digest();
        const text =
          day +
          " UTC · " +
          counts.monitored +
          " monitored · " +
          counts.active +
          " running · " +
          counts.attention +
          " need attention · " +
          counts.pending +
          " pending jobs";
        const inserted = db
          .query("INSERT OR IGNORE INTO daily(day,summary) VALUES(?,?)")
          .run(day, text);
        if (inserted.changes) event("daily", text);
      })
      .immediate();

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
            group: state.groupName,
            started: running ? state.started : null,
            lastScan: state.checked,
            problem: state.problem,
            ...digest(),
          },
        };
      })
      .immediate();
  const watch = (group: string | null) => {
    db.run("UPDATE control SET groupName=?, checked=NULL", [group]);
    return { group };
  };
  const enqueue = (
    input: Pick<Job, "target" | "host" | "cwd" | "prompt" | "agent" | "source" | "period" | "due">,
  ) => {
    const token = crypto.randomUUID();
    const result = db
      .query(
        "INSERT INTO jobs(token,target,host,cwd,prompt,agent,source,period,due,state) VALUES(?,?,?,?,?,?,?,?,?,'queued')",
      )
      .run(
        token,
        input.target,
        input.host,
        input.cwd,
        input.prompt,
        input.agent,
        input.source,
        input.period,
        input.due,
      );
    return {
      id: Number(result.lastInsertRowid),
      target: input.target,
      due: input.due,
      state: "queued",
    };
  };
  const cancel = (id: number, label = "the runtime") => {
    const result = db
      .query(
        "UPDATE jobs SET state='cancelled', note=NULL WHERE id=? AND state IN ('queued','waiting')",
      )
      .run(id);
    if (!result.changes)
      throw new FriendsError({
        code: "conflict",
        message: "No pending job with that ID. A submitted turn must be managed in " + label + ".",
      });
    return { id, state: "cancelled" };
  };
  return {
    db,
    control,
    event,
    jobs,
    digest,
    refresh,
    blockers,
    status: () => statusSnapshot().status,
    statusSnapshot,
    watch,
    enqueue,
    cancel,
    events: () => db.query("SELECT * FROM events ORDER BY id DESC LIMIT 100").all(),
    close: () => db.close(),
  };
};
export type State = ReturnType<typeof openState>;
