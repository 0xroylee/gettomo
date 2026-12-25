import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type Decision,
  type DeliveryReceipt,
  FriendsError,
  type Ledger,
  receiptStatuses,
  type SessionLink,
  type Task,
  type TaskEntry,
  type TaskPatch,
  taskKinds,
  taskOrigin,
  taskStatuses,
} from "@gettomo/core";
import { Effect } from "effect";

type LedgerShape = (typeof Ledger)["Service"];

export const SCHEMA_VERSION = 2;

const SCHEMA_V1 = `
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  friend TEXT NOT NULL,
  parent_id INTEGER REFERENCES tasks(id),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  host TEXT NOT NULL,
  session_mode TEXT NOT NULL,
  request_scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (request_scope, request_id)
);
CREATE TABLE receipts (
  request_scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  status TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (request_scope, request_id)
);
CREATE TABLE sessions (
  agent_id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  friend TEXT NOT NULL,
  model TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE decisions (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  ordinal INTEGER NOT NULL,
  coordinator TEXT NOT NULL,
  member TEXT NOT NULL,
  instructions TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  child_task_id INTEGER REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, ordinal)
);
CREATE INDEX tasks_parent ON tasks(parent_id);
`;

const ADD_TASK_METADATA = `
ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'local';
ALTER TABLE tasks ADD COLUMN retry_of_id INTEGER REFERENCES tasks(id);
CREATE INDEX tasks_agent ON tasks(agent_id);
CREATE INDEX tasks_updated ON tasks(updated_at);
CREATE UNIQUE INDEX tasks_retry ON tasks(retry_of_id) WHERE retry_of_id IS NOT NULL;
`;

const TABLES = ["decisions", "receipts", "sessions", "tasks"];

type Row = Record<string, unknown>;

const str = (row: Row, key: string): string => {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`column ${key} is not text`);
  return value;
};
const optStr = (row: Row, key: string): string | null => {
  const value = row[key];
  if (value === null || typeof value === "string") return value;
  throw new Error(`column ${key} is not text`);
};
const optInt = (row: Row, key: string): number | null => {
  const value = row[key];
  if (value === null || (typeof value === "number" && Number.isInteger(value))) return value;
  throw new Error(`column ${key} is not an integer`);
};
const oneOf = <T extends string>(row: Row, key: string, allowed: ReadonlyArray<T>): T => {
  const value = str(row, key);
  if (!(allowed as ReadonlyArray<string>).includes(value)) {
    throw new Error(`column ${key} has unknown value "${value}"`);
  }
  return value as T;
};

const toTask = (row: Row): Task => ({
  id: optInt(row, "id") ?? 0,
  kind: oneOf(row, "kind", taskKinds),
  target: str(row, "target"),
  friend: str(row, "friend"),
  parentId: optInt(row, "parent_id"),
  prompt: str(row, "prompt"),
  status: oneOf(row, "status", taskStatuses),
  agentId: str(row, "agent_id"),
  host: str(row, "host"),
  sessionMode: oneOf(row, "session_mode", ["new", "existing"] as const),
  requestScope: str(row, "request_scope"),
  requestId: str(row, "request_id"),
  result: optStr(row, "result"),
  error: optStr(row, "error"),
  createdAt: str(row, "created_at"),
  updatedAt: str(row, "updated_at"),
});

const toReceipt = (row: Row): DeliveryReceipt => ({
  requestScope: str(row, "request_scope"),
  requestId: str(row, "request_id"),
  taskId: optInt(row, "task_id") ?? 0,
  status: oneOf(row, "status", receiptStatuses),
  agentId: str(row, "agent_id"),
  messageId: str(row, "message_id"),
  attempts: optInt(row, "attempts") ?? 0,
  detail: optStr(row, "detail"),
  updatedAt: str(row, "updated_at"),
});

const toSession = (row: Row): SessionLink => ({
  agentId: str(row, "agent_id"),
  host: str(row, "host"),
  friend: str(row, "friend"),
  model: str(row, "model"),
  taskId: optInt(row, "task_id"),
  origin: oneOf(row, "origin", ["created", "linked"] as const),
  createdAt: str(row, "created_at"),
});

const toDecision = (row: Row): Decision => ({
  taskId: optInt(row, "task_id") ?? 0,
  ordinal: optInt(row, "ordinal") ?? 0,
  coordinator: str(row, "coordinator"),
  member: str(row, "member"),
  instructions: str(row, "instructions"),
  outcome: oneOf(row, "outcome", ["assigned", "rejected"] as const),
  reason: optStr(row, "reason"),
  childTaskId: optInt(row, "child_task_id"),
  createdAt: str(row, "created_at"),
});

/** Carries a refusal to touch an unreadable database through synchronous helpers. */
class Unreadable extends Error {}

const isBusy = (error: unknown): boolean => {
  const code = String((error as { code?: unknown }).code ?? "");
  return (
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is (locked|busy)/i.test((error as Error).message ?? "")
  );
};

const verify = (handle: Database): number => {
  let version: number;
  let tables: Array<string>;
  try {
    // One snapshot, so a concurrent first initialization cannot fall between the two reads.
    [version, tables] = handle
      .transaction(
        () =>
          [
            (handle.query("PRAGMA user_version").get() as { user_version: number }).user_version,
            (
              handle
                .query(
                  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                )
                .all() as Array<{ name: string }>
            ).map((t) => t.name),
          ] as const,
      )
      .deferred();
  } catch (error) {
    // Contention is not damage: let the caller report a retryable storage error.
    if (isBusy(error)) throw error;
    throw new Unreadable((error as Error).message);
  }
  if (version > SCHEMA_VERSION) {
    throw new Unreadable(`schema version ${version} is newer than supported ${SCHEMA_VERSION}`);
  }
  if (version === 0 && tables.length > 0) throw new Unreadable("not a friends database");
  if (version < 0) throw new Unreadable("invalid schema version");
  if (version > 0 && TABLES.some((t) => !tables.includes(t))) {
    throw new Unreadable("friends tables are missing");
  }
  if (version === SCHEMA_VERSION) {
    try {
      handle.query("SELECT origin, retry_of_id FROM tasks LIMIT 0").all();
    } catch (error) {
      if (isBusy(error)) throw error;
      throw new Unreadable("task metadata columns are missing");
    }
  }
  return version;
};

const taskEntry = (row: Row): TaskEntry => {
  try {
    return { _tag: "Task", task: toTask(row) };
  } catch (error) {
    return {
      _tag: "UnreadableTask",
      id: typeof row["id"] === "number" ? row["id"] : 0,
      problem: (error as Error).message,
    };
  }
};

// Only upgrade a schema written by the v1 ledger. In particular, backfill UPDATEs
// must never run against unexpected triggers or a table missing its unique keys.
const normalizeSchema = (sql: string) =>
  sql
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\s*([(),])\s*/gu, "$1")
    .toLowerCase();

function verifyV1(handle: Database) {
  const expected = SCHEMA_V1.trim()
    .split(";")
    .filter((sql) => sql.trim())
    .map(normalizeSchema)
    .toSorted();
  const actual = handle
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND sql IS NOT NULL",
    )
    .all()
    .map((row) => normalizeSchema(row.sql))
    .toSorted();
  if (expected.length !== actual.length || expected.some((sql, i) => sql !== actual[i]))
    throw new Unreadable("unrecognized v1 task schema");
}

// Linking a failed attempt can change its session, but the receipt still identifies
// the original send. The owner-created link is evidence for reading history only.
function matchingAttemptReceipt(handle: Database, task: Task, receipt: DeliveryReceipt | null) {
  if (!receipt || receipt.taskId !== task.id || !receipt.messageId) return false;
  if (receipt.agentId === task.agentId) return true;
  return (
    receipt.status === "delivered" &&
    handle
      .query(
        "SELECT 1 FROM sessions WHERE agent_id=? AND host=? AND friend=? AND task_id=? AND origin='linked'",
      )
      .get(task.agentId, task.host, task.friend, task.id) !== null
  );
}

function backfillMetadata(handle: Database) {
  const origins = handle.query("UPDATE tasks SET origin=? WHERE id=?");
  for (const row of handle
    .query<{ id: number; request_id: string }, []>("SELECT id, request_id FROM tasks")
    .all()) {
    if (typeof row.request_id !== "string") throw new Unreadable("invalid v1 request ID");
    const origin = taskOrigin(row.request_id);
    if (origin !== "local") origins.run(origin, row.id);
  }

  const claims = new Set(
    handle
      .query<{ id: number }, []>(
        `SELECT DISTINCT t.id FROM decisions d JOIN tasks t ON t.id=d.child_task_id
         WHERE d.outcome='assigned' AND d.task_id=t.parent_id AND t.kind='delegated'
           AND d.member=t.friend AND d.instructions=t.prompt`,
      )
      .all()
      .map(({ id }) => id),
  );
  const replacements = handle
    .query(
      "SELECT * FROM tasks WHERE kind='delegated' AND request_id GLOB 'retry-of:*' ORDER BY id",
    )
    .all() as Row[];
  const link = handle.query("UPDATE tasks SET retry_of_id=? WHERE id=?");
  for (const row of replacements) {
    const task = toTask(row);
    // An ordinary first claim uses <member>:<hash>, even for a teammate named retry-of.
    if (task.friend === "retry-of" && claims.has(task.id)) continue;
    const match = /^retry-of:([1-9][0-9]*)$/u.exec(task.requestId);
    const priorId = Number(match?.[1]);
    if (!claims.has(priorId) || priorId >= task.id || task.parentId === null)
      throw new Unreadable("invalid assignment retry predecessor");
    const prior = readTask(handle, priorId);
    const lead = readTask(handle, task.parentId);
    const receipt = readReceipt(handle, task.requestScope, task.requestId);
    if (
      (lead.kind !== "group" && lead.kind !== "followup") ||
      !lead.target.startsWith("@") ||
      prior.kind !== "delegated" ||
      prior.parentId !== task.parentId ||
      prior.requestScope !== task.requestScope ||
      prior.prompt !== task.prompt ||
      prior.host !== task.host ||
      task.host !== lead.host ||
      !matchingAttemptReceipt(handle, task, receipt)
    )
      throw new Unreadable("invalid assignment retry lineage");
    link.run(priorId, task.id);
    claims.add(task.id);
  }
}

const readTask = (handle: Database, id: number): Task => {
  const row = handle.query("SELECT * FROM tasks WHERE id = ?").get(id) as Row | null;
  if (row === null) {
    throw new FriendsError({
      code: "not-found",
      message: `no task #${id}. Run 'gettomo tasks' to list tasks.`,
    });
  }
  try {
    return toTask(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `task #${id} is unreadable (${(error as Error).message}). It was left unchanged; work on it is blocked until it is repaired.`,
    });
  }
};

const readReceipt = (handle: Database, scope: string, requestId: string) => {
  const row = handle
    .query("SELECT * FROM receipts WHERE request_scope = ? AND request_id = ?")
    .get(scope, requestId) as Row | null;
  if (row === null) return null;
  try {
    return toReceipt(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `the delivery receipt for request "${requestId}" (${scope}) is unreadable (${(error as Error).message}). It was left unchanged; work on that task is blocked until it is repaired.`,
    });
  }
};

const readSession = (row: Row): SessionLink => {
  try {
    return toSession(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `the session link for ${String(row["agent_id"])} is unreadable (${(error as Error).message}). It was left unchanged; work on that session is blocked until it is repaired.`,
    });
  }
};

const readDecision = (row: Row): Decision => {
  try {
    return toDecision(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `coordinator decision ${String(row["ordinal"])} of task #${String(row["task_id"])} is unreadable (${(error as Error).message}). It was left unchanged; work on that turn is blocked until it is repaired.`,
    });
  }
};

const readDecisions = (handle: Database, taskId: number): Array<Decision> =>
  (
    handle
      .query("SELECT * FROM decisions WHERE task_id = ? ORDER BY ordinal")
      .all(taskId) as Array<Row>
  ).map(readDecision);

const blockedConversation = (taskId: number, reason: string) =>
  new FriendsError({
    code: "blocked",
    message: `the conversation of task #${taskId} cannot be trusted (${reason}). It was left unchanged; work on it is blocked until it is repaired.`,
  });

/**
 * Integrity guard for one conversation: walks parent links to the first task (refusing cycles
 * and missing parents), then decodes every task, receipt, session link and decision reachable
 * from it. Any failure is `blocked`; tasks of other conversations are not read.
 */
const checkConversation = (handle: Database, taskId: number) => {
  const chain = new Set<number>();
  let root = readTask(handle, taskId);
  chain.add(root.id);
  while (root.parentId !== null) {
    if (chain.has(root.parentId)) {
      throw blockedConversation(taskId, `task #${root.id} has a parent link that forms a cycle`);
    }
    const parentId: number = root.parentId;
    const exists = handle.query("SELECT 1 FROM tasks WHERE id = ?").get(parentId);
    if (exists === null) {
      throw blockedConversation(taskId, `task #${root.id} points to missing parent #${parentId}`);
    }
    root = readTask(handle, parentId);
    chain.add(root.id);
  }
  const tasks: Array<Task> = [];
  const seen = new Set<number>();
  const pending = [root.id];
  while (pending.length > 0) {
    const id = pending.pop() as number;
    if (seen.has(id)) continue;
    seen.add(id);
    const task = readTask(handle, id);
    tasks.push(task);
    readReceipt(handle, task.requestScope, task.requestId);
    const link = handle
      .query("SELECT * FROM sessions WHERE agent_id = ?")
      .get(task.agentId) as Row | null;
    if (link !== null) readSession(link);
    readDecisions(handle, id);
    const children = handle
      .query("SELECT id FROM tasks WHERE parent_id = ? ORDER BY id")
      .all(id) as Array<{ id: number }>;
    for (const child of children) pending.push(child.id);
  }
  return { root, tasks: tasks.toSorted((a, b) => a.id - b.id) };
};

const UNSETTLED = "('dispatching', 'running', 'uncertain', 'needs-attention')";

/** Another task on the same session whose reply is not recorded yet; its reply could be misread. */
const unsettledOn = (handle: Database, agentId: string, exceptTaskId: number | null) => {
  const row = handle
    .query(
      `SELECT id FROM tasks WHERE agent_id = ? AND status IN ${UNSETTLED} AND id IS NOT ? ORDER BY id LIMIT 1`,
    )
    .get(agentId, exceptTaskId) as { id: number } | null;
  return row === null ? null : readTask(handle, row.id);
};

/**
 * Tasks, receipts, session links and decisions in one SQLite file.
 * An existing file that is not a friends database is never modified.
 */
export const makeSqliteLedger = (path: string): LedgerShape & { readonly close: () => void } => {
  let db: Database | null = null;

  const blockedError = (reason: string) =>
    new FriendsError({
      code: "blocked",
      message: `the task database ${path} is unreadable (${reason}). It was left unchanged; commands that need tasks are blocked until it is restored or moved aside.`,
    });

  const open = (): Database => {
    if (db !== null) return db;
    const fresh = !existsSync(path);
    if (fresh) {
      // Create the file 0600 first; SQLite gives its -wal and -shm files the same mode.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(path, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    let handle: Database;
    try {
      handle = new Database(path, { create: false, readwrite: true, strict: true });
    } catch (error) {
      throw new Unreadable((error as Error).message);
    }
    try {
      // Set before any read, so a concurrent writer is waited for instead of failing.
      handle.run("PRAGMA busy_timeout = 10000");
      handle.run("PRAGMA foreign_keys = ON");
      if (verify(handle) !== SCHEMA_VERSION)
        handle
          .transaction(() => {
            const version = verify(handle);
            if (version === SCHEMA_VERSION) return;
            if (version === 0) handle.exec(SCHEMA_V1);
            else verifyV1(handle);
            handle.exec(ADD_TASK_METADATA);
            if (version === 1) {
              try {
                backfillMetadata(handle);
              } catch (error) {
                if (isBusy(error)) throw error;
                throw new Unreadable("invalid v1 task metadata or retry lineage");
              }
            }
            handle.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
          })
          .immediate();
      // SQLite does not wait on busy_timeout while switching journal modes, so
      // two first launches can collide here. Retry only this idempotent switch.
      for (let deadline = Date.now() + 10000; ; ) {
        try {
          if (
            (handle.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode !==
            "wal"
          )
            handle.run("PRAGMA journal_mode = WAL");
          break;
        } catch (error) {
          if (!isBusy(error) || Date.now() >= deadline) throw error;
          Bun.sleepSync(20);
        }
      }
    } catch (error) {
      handle.close();
      throw error;
    }
    db = handle;
    return handle;
  };

  const use = <A>(action: string, body: (handle: Database) => A): Effect.Effect<A, FriendsError> =>
    Effect.suspend(() => {
      try {
        return Effect.succeed(body(open()));
      } catch (error) {
        if (error instanceof FriendsError) return Effect.fail(error);
        if (error instanceof Unreadable) return Effect.fail(blockedError(error.message));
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
    init: () => use("open the task database", () => undefined),
    claim: (input) =>
      use("record the request", (handle) =>
        handle
          .transaction(() => {
            const existing = readReceipt(handle, input.scope, input.requestId);
            // Nothing is claimed in a conversation that holds unreadable or inconsistent data.
            if (existing !== null) checkConversation(handle, existing.taskId);
            else if (input.task.parentId !== null) checkConversation(handle, input.task.parentId);
            if (existing !== null) {
              const task = readTask(handle, existing.taskId);
              if (
                task.prompt !== input.task.prompt ||
                task.target !== input.task.target ||
                task.sessionMode !== input.task.sessionMode ||
                (input.task.sessionMode === "existing" &&
                  (task.agentId !== input.task.agentId || task.friend !== input.task.friend))
              ) {
                return { _tag: "Mismatch" as const, task, field: "request" as const };
              }
              if (task.host !== input.task.host) {
                return { _tag: "Mismatch" as const, task, field: "host" as const };
              }
            }
            // An owner retry's fixed message ID names one attempt: once it failed, the same
            // request reports that failure and never sends again.
            const reclaim =
              existing !== null &&
              existing.status === "failed" &&
              !(
                input.messageId.startsWith("friends-retry-") &&
                existing.messageId === input.messageId
              );
            if ((existing === null || reclaim) && input.guard) {
              const slot = handle
                .query("SELECT * FROM decisions WHERE task_id = ? AND ordinal = ?")
                .get(input.guard.taskId, input.guard.ordinal) as Row | null;
              const decision = slot === null ? null : readDecision(slot);
              if (decision?.outcome === "rejected") return { _tag: "Cancelled" as const, decision };
              // A competing step can choose another member before we acquire this lock.
              // The first child already owns the slot, even if its receipt key differs.
              if (
                decision &&
                input.guard.retryOf === undefined &&
                (decision.member !== input.task.friend ||
                  decision.instructions !== input.task.prompt ||
                  (decision.childTaskId !== null && decision.childTaskId !== existing?.taskId))
              ) {
                throw new FriendsError({
                  code: "conflict",
                  message:
                    "Another step claimed this assignment. Nothing was sent. Check the run again.",
                });
              }
              if (input.guard.limit !== undefined) {
                // Strict cap across processes: the count and the insert share this transaction.
                const busy = handle
                  .query(
                    `SELECT COUNT(*) AS n FROM tasks WHERE parent_id = ? AND kind = 'delegated'
                       AND status IN ('dispatching', 'running', 'needs-attention', 'uncertain')`,
                  )
                  .get(input.guard.taskId) as { n: number };
                if (busy.n >= input.guard.limit)
                  return { _tag: "AtCapacity" as const, inFlight: busy.n };
              }
            }
            if ((existing === null || reclaim) && input.task.sessionMode === "existing") {
              const busy = unsettledOn(handle, input.task.agentId, existing?.taskId ?? null);
              if (busy !== null) return { _tag: "SessionBusy" as const, task: busy };
            }
            if (existing === null) {
              const inserted = handle
                .query(
                  `INSERT INTO tasks (kind, target, friend, parent_id, prompt, status, agent_id,
                     host, session_mode, request_scope, request_id, created_at, updated_at, origin, retry_of_id)
                   VALUES (?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
                )
                .get(
                  input.task.kind,
                  input.task.target,
                  input.task.friend,
                  input.task.parentId,
                  input.task.prompt,
                  input.task.agentId,
                  input.task.host,
                  input.task.sessionMode,
                  input.scope,
                  input.requestId,
                  input.now,
                  input.now,
                  taskOrigin(input.requestId),
                  input.guard?.retryOf ?? null,
                ) as { id: number };
              handle
                .query(
                  `INSERT INTO receipts (request_scope, request_id, task_id, status, agent_id,
                     message_id, attempts, updated_at)
                   VALUES (?, ?, ?, 'sending', ?, ?, 1, ?)`,
                )
                .run(
                  input.scope,
                  input.requestId,
                  inserted.id,
                  input.task.agentId,
                  input.messageId,
                  input.now,
                );
              if (input.guard)
                // The slot's first child, bound by ordinal. A later claim for the slot (an owner
                // retry) keeps the original decision.
                handle
                  .query(
                    `INSERT INTO decisions (task_id, ordinal, coordinator, member, instructions,
                       outcome, reason, child_task_id, created_at)
                     VALUES (?, ?, ?, ?, ?, 'assigned', NULL, ?, ?)
                     ON CONFLICT (task_id, ordinal) DO NOTHING`,
                  )
                  .run(
                    input.guard.taskId,
                    input.guard.ordinal,
                    input.guard.coordinator,
                    input.task.friend,
                    input.task.prompt,
                    inserted.id,
                    input.now,
                  );
              return {
                _tag: "Claimed" as const,
                task: readTask(handle, inserted.id),
                receipt: readReceipt(handle, input.scope, input.requestId) as DeliveryReceipt,
              };
            }
            if (reclaim) {
              handle
                .query(
                  `UPDATE receipts SET status = 'sending', attempts = attempts + 1, detail = NULL,
                     updated_at = ? WHERE request_scope = ? AND request_id = ? AND status = 'failed'`,
                )
                .run(input.now, input.scope, input.requestId);
              handle
                .query(
                  "UPDATE tasks SET status = 'dispatching', error = NULL, updated_at = ? WHERE id = ?",
                )
                .run(input.now, existing.taskId);
              return {
                _tag: "Claimed" as const,
                task: readTask(handle, existing.taskId),
                receipt: readReceipt(handle, input.scope, input.requestId) as DeliveryReceipt,
              };
            }
            return {
              _tag: "Existing" as const,
              task: readTask(handle, existing.taskId),
              receipt: existing,
            };
          })
          .immediate(),
      ),
    settleReceipt: (input) =>
      use("update the delivery receipt", (handle) => {
        // An unreadable receipt is never overwritten: reading it first fails with `blocked`.
        readReceipt(handle, input.scope, input.requestId);
        // A confirmed delivery is final: later failure or doubt never overwrites it.
        const guard = input.status === "delivered" ? "" : " AND status <> 'delivered'";
        handle
          .query(
            `UPDATE receipts SET status = ?, detail = ?, updated_at = ?
             WHERE request_scope = ? AND request_id = ?${guard}`,
          )
          .run(input.status, input.detail, input.now, input.scope, input.requestId);
      }),
    receipt: (scope, requestId) =>
      use("read the delivery receipt", (handle) => readReceipt(handle, scope, requestId)),
    requestEvidence: (requestId) =>
      use("locate request evidence", (handle) => {
        const rows = handle
          .query<{ id: number; source: string }, [string, string]>(
            `SELECT id, 'task' AS source FROM tasks WHERE request_id=?
           UNION ALL SELECT task_id, 'receipt' FROM receipts WHERE request_id=?`,
          )
          .all(requestId, requestId);
        return {
          tasks: rows.filter((row) => row.source === "task").map((row) => row.id),
          receipts: rows.filter((row) => row.source === "receipt").map((row) => row.id),
        };
      }),
    updateTask: (id, patch: TaskPatch, now, expected) =>
      use(`update task #${id}`, (handle) => {
        // An unreadable row is never overwritten: reading it first fails with `blocked`.
        readTask(handle, id);
        const sets: Array<string> = [];
        const values: Array<string | number | null> = [];
        const columns: Record<keyof TaskPatch, string> = {
          status: "status",
          agentId: "agent_id",
          result: "result",
          error: "error",
        };
        for (const key of Object.keys(columns) as Array<keyof TaskPatch>) {
          const value = patch[key];
          if (value !== undefined) {
            sets.push(`${columns[key]} = ?`);
            values.push(value);
          }
        }
        sets.push("updated_at = ?");
        values.push(now, id);
        const guard = expected ? " AND status=? AND agent_id=?" : "";
        if (expected) values.push(expected.status, expected.agentId);
        handle.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?${guard}`).run(...values);
        return readTask(handle, id);
      }),
    getTask: (id) => use(`read task #${id}`, (handle) => readTask(handle, id)),
    conversation: (id) =>
      use(`check the conversation of task #${id}`, (handle) => checkConversation(handle, id)),
    unsettledOn: (agentId, exceptTaskId) =>
      use("read session tasks", (handle) => unsettledOn(handle, agentId, exceptTaskId)),
    listTasks: () =>
      use("list tasks", (handle) =>
        (handle.query("SELECT * FROM tasks ORDER BY id").all() as Row[]).map(taskEntry),
      ),
    tasksForSession: (agentId) =>
      use("read session history", (handle) =>
        (
          handle
            .query("SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC")
            .all(agentId) as Row[]
        ).map((row) => ({ ...taskEntry(row), local: row["origin"] === "local" })),
      ),
    recentTasks: (limit) =>
      use("read recent tasks", (handle) => {
        if (!Number.isSafeInteger(limit) || limit < 0)
          throw new FriendsError({
            code: "invalid",
            message: "Task limit must be a non-negative integer.",
          });
        return (
          handle.query("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").all(limit) as Row[]
        ).map(taskEntry);
      }),
    retryAfter: (task) =>
      use("read assignment retry", (handle) =>
        handle
          .transaction(() => {
            const row = handle
              .query("SELECT * FROM tasks WHERE retry_of_id=?")
              .get(task.id) as Row | null;
            const request = `retry-of:${task.id}`;
            const receipt = readReceipt(handle, task.requestScope, request);
            if (!row && !receipt) return null;
            // An ordinary first claim by a teammate named retry-of can have this key.
            if (
              !row &&
              receipt &&
              handle
                .query(`SELECT 1 FROM tasks t JOIN decisions d ON d.child_task_id=t.id
                WHERE t.id=? AND t.friend='retry-of' AND t.kind='delegated' AND t.request_scope=?
                  AND t.request_id=? AND t.agent_id=? AND d.outcome='assigned'
                  AND d.task_id=t.parent_id AND d.member=t.friend AND d.instructions=t.prompt`)
                .get(receipt.taskId, task.requestScope, request, receipt.agentId)
            )
              return null;
            if (
              !row ||
              row["request_id"] !== request ||
              row["request_scope"] !== task.requestScope ||
              !receipt ||
              receipt.taskId !== row["id"]
            )
              throw blockedConversation(task.id, "inconsistent assignment retry");
            const next = readTask(handle, receipt.taskId);
            if (!matchingAttemptReceipt(handle, next, receipt))
              throw blockedConversation(task.id, "inconsistent retry receipt");
            return next;
          })
          .deferred(),
      ),
    children: (parentId) =>
      use(`list subtasks of #${parentId}`, (handle) =>
        (
          handle
            .query("SELECT id FROM tasks WHERE parent_id = ? ORDER BY id")
            .all(parentId) as Array<{
            id: number;
          }>
        ).map((row) => readTask(handle, row.id)),
      ),
    linkSession: (link) =>
      use("record the session link", (handle) => {
        handle
          .query(
            `INSERT INTO sessions (agent_id, host, friend, model, task_id, origin, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (agent_id) DO NOTHING`,
          )
          .run(
            link.agentId,
            link.host,
            link.friend,
            link.model,
            link.taskId,
            link.origin,
            link.createdAt,
          );
        return readSession(
          handle.query("SELECT * FROM sessions WHERE agent_id = ?").get(link.agentId) as Row,
        );
      }),
    session: (agentId) =>
      use("read the session link", (handle) => {
        const row = handle
          .query("SELECT * FROM sessions WHERE agent_id = ?")
          .get(agentId) as Row | null;
        return row === null ? null : readSession(row);
      }),
    listSessions: () =>
      use("list sessions", (handle) =>
        (
          handle.query("SELECT * FROM sessions ORDER BY created_at, agent_id").all() as Array<Row>
        ).map(readSession),
      ),
    recordDecision: (decision) =>
      use("record the coordinator decision", (handle) => {
        // An unreadable decision is never overwritten: reading first fails with `blocked`.
        readDecisions(handle, decision.taskId);
        handle
          .query(
            `INSERT INTO decisions (task_id, ordinal, coordinator, member, instructions, outcome,
               reason, child_task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (task_id, ordinal) DO UPDATE
               SET child_task_id = COALESCE(decisions.child_task_id, excluded.child_task_id)`,
          )
          .run(
            decision.taskId,
            decision.ordinal,
            decision.coordinator,
            decision.member,
            decision.instructions,
            decision.outcome,
            decision.reason,
            decision.childTaskId,
            decision.createdAt,
          );
        return readDecision(
          handle
            .query("SELECT * FROM decisions WHERE task_id = ? AND ordinal = ?")
            .get(decision.taskId, decision.ordinal) as Row,
        );
      }),
    decisions: (taskId) =>
      use(`list decisions for #${taskId}`, (handle) => readDecisions(handle, taskId)),
    cancelAssignment: (decision) =>
      use("cancel the assignment", (handle) =>
        handle
          .transaction(() => {
            checkConversation(handle, decision.taskId);
            const existing = readDecisions(handle, decision.taskId).find(
              (d) => d.ordinal === decision.ordinal,
            );
            if (existing) return { _tag: "Decided" as const, decision: existing };
            // Conservative: a claimed child for this member and instructions counts as dispatched.
            const child = handle
              .query(
                "SELECT id FROM tasks WHERE parent_id = ? AND kind = 'delegated' AND friend = ? AND prompt = ? ORDER BY id LIMIT 1",
              )
              .get(decision.taskId, decision.member, decision.instructions) as {
              id: number;
            } | null;
            if (child) return { _tag: "Dispatched" as const, task: readTask(handle, child.id) };
            handle
              .query(
                `INSERT INTO decisions (task_id, ordinal, coordinator, member, instructions, outcome,
                   reason, child_task_id, created_at) VALUES (?, ?, ?, ?, ?, 'rejected', ?, NULL, ?)`,
              )
              .run(
                decision.taskId,
                decision.ordinal,
                decision.coordinator,
                decision.member,
                decision.instructions,
                decision.reason,
                decision.createdAt,
              );
            return {
              _tag: "Cancelled" as const,
              decision: readDecision(
                handle
                  .query("SELECT * FROM decisions WHERE task_id = ? AND ordinal = ?")
                  .get(decision.taskId, decision.ordinal) as Row,
              ),
            };
          })
          .immediate(),
      ),
  };
};
