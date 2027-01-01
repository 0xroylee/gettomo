import { maxRetryDelay } from "./webhook-retry.ts";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  createPrivateDatabaseFile,
  openExistingDatabase,
  openReadonlyDatabase,
  ReadonlyDatabaseChanged,
} from "@gettomo/platform";
import { FriendsError } from "@gettomo/core";

export const delivery = {
  posting: "posting",
  pending: "pending",
  skipped: "skipped",
  sent: "sent",
  refused: "refused",
  expired: "expired",
  unconfirmed: "unconfirmed",
} as const;
export const unsentCodes = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "DNS_ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
] as const;
export type State = (typeof delivery)[keyof typeof delivery];
export interface Target {
  url: string;
  key: string | null;
}
const tables = [
  `CREATE TABLE target (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 url TEXT NOT NULL, key TEXT, digest TEXT NOT NULL
) STRICT`,
  `CREATE TABLE deliveries (
 id INTEGER NOT NULL, generation TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('${Object.values(delivery).join("','")}')),
 time INTEGER NOT NULL, detail TEXT NOT NULL, retry_at INTEGER, deadline INTEGER NOT NULL,
 PRIMARY KEY(id,generation)
) STRICT`,
];
const blocked = () =>
  new FriendsError({
    code: "blocked",
    message: "Unreadable webhook.db. Check the store and its permissions.",
  });
export interface Receipt {
  id: number;
  generation: string;
  state: State;
  time: number;
  detail: string;
  retry_at: number | null;
  deadline: number;
}
export const unsentDelay = 60000;
const timestamp = (value: number) =>
  Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
const ambiguous = new Set(["TIMEOUT", "ECONNRESET", "UNKNOWN", "INTERRUPTED"]);
export function validReceipt(row: Receipt) {
  const { id, time, detail, retry_at: retry, deadline, state } = row;
  if (!Number.isSafeInteger(id) || id < 1 || !timestamp(time) || !timestamp(deadline)) return false;
  if (state !== delivery.pending && retry !== null) return false;
  const neverSent = detail === "INVALID_TARGET" || unsentCodes.some((code) => code === detail);
  const throttled = detail === "HTTP 429" || detail === "HTTP 503";
  switch (state) {
    case delivery.pending:
      return (
        retry !== null &&
        timestamp(retry) &&
        retry >= time &&
        (neverSent ? retry - time === unsentDelay : throttled && retry - time <= maxRetryDelay)
      );
    case delivery.expired:
      return neverSent || throttled;
    case delivery.posting:
    case delivery.skipped:
      return detail === "";
    case delivery.sent:
      return /^HTTP 2\d\d$/.test(detail);
    case delivery.refused:
      return /^HTTP [34]\d\d$/.test(detail);
    case delivery.unconfirmed:
      return ambiguous.has(detail) || /^HTTP [15]\d\d$/.test(detail);
    default:
      return false;
  }
}

// Call inside the same immediate transaction that checked the prior state.
export function saveReceipt(db: Database, row: Receipt) {
  if (!validReceipt(row)) throw blocked();
  db.run(
    "INSERT OR REPLACE INTO deliveries(id,generation,state,time,detail,retry_at,deadline) VALUES(?,?,?,?,?,?,?)",
    [row.id, row.generation, row.state, row.time, row.detail, row.retry_at, row.deadline],
  );
}

const digest = ({ url, key }: Target) =>
  createHash("sha256")
    .update(JSON.stringify([url, key]))
    .digest("hex");
export function validTarget({ url, key }: Target) {
  if (url.length > 2048 || /[\p{Cc}\\]/u.test(url) || !/^https?:\/\/[^/?#]+/i.test(url))
    return false;
  const parsed = URL.parse(url);
  if (!parsed || parsed.username || parsed.password) return false;
  if (
    parsed.protocol !== "https:" &&
    !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?([/?#]|$)/i.test(url)
  )
    return false;
  return key === null || /^[\x21-\x7e]+$/.test(key);
}

export function target(db: Database): Target | null {
  const row = db.query<Target & { digest: string }, []>("SELECT * FROM target").get();
  if (row && digest(row) !== row.digest) throw blocked();
  return row;
}

function readStore(path: string) {
  // A bridge commit can race the platform's read-only snapshot probe.
  for (let attempt = 0; ; attempt++) {
    try {
      return openReadonlyDatabase(path);
    } catch (error) {
      if (!(error instanceof ReadonlyDatabaseChanged) || attempt >= 3) throw error;
    }
  }
}

export const access = { read: "read", create: "create", write: "write", bridge: "bridge" } as const;
export function openWebhook(home: string, mode: (typeof access)[keyof typeof access]) {
  const path = join(home, "webhook.db");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    if (mode !== access.create) return;
    createPrivateDatabaseFile(path);
  }
  const file = stat ?? lstatSync(path);
  if (file.isFile() && (file.mode & 0o177) !== 0) {
    const quoted = /^[a-zA-Z0-9_./-]+$/.test(path)
      ? path
      : "'" + path.replaceAll("'", "'\\''") + "'";
    throw new FriendsError({
      code: "blocked",
      message: "Webhook database permissions are too broad. Run chmod 600 " + quoted,
    });
  }
  if (!file.isFile() || (file.mode & 0o777) !== 0o600 || stat?.size === 0) throw blocked();
  const db = mode === access.read ? readStore(path) : openExistingDatabase(path);
  try {
    if (mode !== access.read)
      db.run(mode === access.bridge ? "PRAGMA busy_timeout=20" : "PRAGMA busy_timeout=5000");
    if (!stat)
      db.transaction(() => {
        db.run(tables.join(";") + "; PRAGMA user_version=1");
      }).immediate();
    const schema = db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid",
      )
      .all();
    if (
      db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== 1 ||
      schema.length !== tables.length ||
      tables.some((sql, i) => schema[i]?.sql !== sql)
    )
      throw blocked();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function configureWebhook(home: string, change?: Target | null) {
  if (change && !validTarget(change))
    throw new FriendsError({
      code: "invalid",
      message:
        "Use an HTTPS webhook URL without credentials (HTTP only on loopback), up to 2048 characters, and a nonempty bearer token.",
    });
  try {
    const db = openWebhook(
      home,
      change === undefined ? access.read : change ? access.create : access.write,
    );
    if (!db) return { url: null, key: "none", deliveries: [] };
    try {
      const run = () => {
        const saved = target(db);
        if (saved && !validTarget(saved)) throw blocked();
        const rows = db
          .query<Receipt, []>("SELECT * FROM deliveries ORDER BY time DESC,rowid DESC")
          .all();
        if (!rows.every(validReceipt)) throw blocked();
        const deliveries = rows.slice(0, 10).map(({ id, state, time, detail }) => ({
          id: "#m" + id,
          state,
          time: new Date(time).toISOString(),
          detail,
        }));
        if (change)
          db.run("INSERT OR REPLACE INTO target VALUES(1,?,?,?)", [
            change.url,
            change.key,
            digest(change),
          ]);
        else if (change === null) db.run("DELETE FROM target");
        const current = change === undefined ? saved : change;
        return { url: current?.url ?? null, key: current?.key ? "set" : "none", deliveries };
      };
      return change === undefined ? db.transaction(run)() : db.transaction(run).immediate();
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof FriendsError) throw error;
    throw blocked();
  }
}
