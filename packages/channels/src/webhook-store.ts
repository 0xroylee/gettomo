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
const detailCodes = new Set<string>([
  "",
  ...unsentCodes,
  "INVALID_TARGET",
  "TIMEOUT",
  "ECONNRESET",
  "UNKNOWN",
  "INTERRUPTED",
]);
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
 time INTEGER NOT NULL, detail TEXT NOT NULL, retry_at INTEGER,
 PRIMARY KEY(id,generation)
) STRICT`,
];
const blocked = () =>
  new FriendsError({
    code: "blocked",
    message: "Unreadable webhook.db. Check the store and its permissions.",
  });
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
        const deliveries = db
          .query<{ id: number; state: State; time: number; detail: string }, []>(
            "SELECT id,state,time,detail FROM deliveries ORDER BY time DESC,rowid DESC LIMIT 10",
          )
          .all()
          .map((row) => {
            if (
              !Object.values(delivery).includes(row.state) ||
              !Number.isSafeInteger(row.id) ||
              row.id < 1 ||
              !(detailCodes.has(row.detail) || /^HTTP [1-5]\d\d$/.test(row.detail))
            )
              throw blocked();
            return { ...row, id: "#m" + row.id, time: new Date(row.time).toISOString() };
          });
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
  } catch {
    throw blocked();
  }
}
