import { lstatSync } from "node:fs";
import { FriendsError } from "@gettomo/core";
import {
  createPrivateDatabaseFile,
  openExistingDatabase,
  openReadonlyDatabase,
} from "@gettomo/platform";

// Only the current head can be collected. Keep the previous history fingerprint
// while an acknowledgement is pending, without duplicating private message text.
export interface AlmaSession {
  agent: string;
  host: string;
  cwd: string;
  workspace: string;
  title: string;
  model: string;
  thread: string | null;
  deliveries: string[];
  prompt: string;
  user: string | null;
  history: string;
  count: number;
  updatedAt: string;
  state: "creating" | "sending" | "accepted" | "completed";
}
export const digest = (value: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

interface Row {
  host: string;
  agent: string;
  thread: string | null;
  body: string;
  checksum: string;
}
const damaged = () =>
  new FriendsError({
    code: "blocked",
    message:
      "Cannot verify Alma session records. Preserve alma.db and inspect it before continuing.",
  });
const read = (row: Row) => {
  if (digest(row.body) !== row.checksum) throw damaged();
  const s: AlmaSession = JSON.parse(row.body);
  if (s.agent !== row.agent || s.host !== row.host || s.thread !== row.thread) throw damaged();
  return s;
};

export function openAlmaStore(path: string, host: string, readonly: boolean) {
  if (!readonly) createPrivateDatabaseFile(path);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file && readonly) return null;
  if (!file?.isFile() || file.mode & 0o077) throw damaged();
  const db = readonly ? openReadonlyDatabase(path) : openExistingDatabase(path);
  try {
    db.run("PRAGMA busy_timeout=5000");
    if (!readonly)
      db.run(`CREATE TABLE IF NOT EXISTS sessions (
      host TEXT NOT NULL, agent TEXT NOT NULL, body TEXT NOT NULL, checksum TEXT NOT NULL,
      thread TEXT, PRIMARY KEY(host,agent), UNIQUE(host,thread)
    ) STRICT`);
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    close: () => db.close(),
    get(agent: string) {
      const row = db
        .query<Row, [string, string]>("SELECT * FROM sessions WHERE host=? AND agent=?")
        .get(host, agent);
      return row ? read(row) : null;
    },
    list: () => db.query<Row, [string]>("SELECT * FROM sessions WHERE host=?").all(host).map(read),
    // Compare and swap before any remote write. A second process that read
    // the same idle head cannot dispatch, even with another request id.
    save(prior: AlmaSession | null, next: AlmaSession) {
      const body = JSON.stringify(next);
      const updated = prior
        ? db.run(
            "UPDATE sessions SET body=?,checksum=?,thread=? WHERE host=? AND agent=? AND body=?",
            [body, digest(body), next.thread, host, next.agent, JSON.stringify(prior)],
          )
        : db.run(
            "INSERT INTO sessions (host,agent,body,checksum,thread) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
            [host, next.agent, body, digest(body), next.thread],
          );
      if (!updated.changes)
        throw new FriendsError({
          code: "conflict",
          message: "Alma session changed during dispatch.",
        });
      return next;
    },
  };
}
