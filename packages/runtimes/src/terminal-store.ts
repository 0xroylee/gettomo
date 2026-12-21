import { Database } from "bun:sqlite";
import { existsSync, linkSync, unlinkSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { problem, type TerminalHost } from "./terminal-host.ts";

export interface Turn {
  ticket: string;
  message: string;
  agent: string;
  host: string;
  model: string;
  cwd: string;
  title: string;
  prompt: string;
  session: string | null;
  state: "queued" | "running" | "completed" | "failed";
  created: number;
  updated: number;
  result: string | null;
}
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const invalidStore = () =>
  problem(
    "blocked",
    "Terminal history is unreadable. Preserve the database and repair it before continuing.",
  );

// Catch accidental changes to a saved session ID or a result even when
// the damaged field is still valid text. This is not an access control.
export const checksum = (t: Turn) =>
  new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        t.ticket,
        t.message,
        t.agent,
        t.host,
        t.model,
        t.cwd,
        t.title,
        t.prompt,
        t.session,
        t.state,
        t.created,
        t.updated,
        t.result,
      ]),
    )
    .digest("hex");
export function checked(row: Turn | null) {
  if (!row) return null;
  if (
    (row as Turn & { integrity: string }).integrity !== checksum(row) ||
    !uuid.test(row.ticket) ||
    !row.message ||
    !row.agent ||
    !row.host ||
    !row.model ||
    !row.cwd ||
    !["queued", "running", "completed", "failed"].includes(row.state) ||
    (row.session !== null && !uuid.test(row.session)) ||
    !Number.isSafeInteger(row.updated) ||
    !Number.isSafeInteger(row.created) ||
    (row.state === "completed" && (!row.session || row.result === null)) ||
    (row.state === "failed" && !row.result)
  )
    throw invalidStore();
  return row;
}
export function openTerminalStore(
  path: string,
  kind: TerminalHost,
  scope: string,
  create: boolean,
) {
  if (create && !existsSync(path)) {
    // Publish a complete database with no overwrite. Never treat a truncated
    // file as a fresh install, including on simultaneous first launches.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = path + "." + crypto.randomUUID() + ".tmp";
    writeFileSync(temp, "", { mode: 0o600, flag: "wx" });
    try {
      const db = new Database(temp, { readwrite: true, strict: true });
      try {
        db.exec(
          "CREATE TABLE metadata(id TEXT PRIMARY KEY,kind TEXT NOT NULL) STRICT;" +
            "CREATE TABLE turns(seq INTEGER PRIMARY KEY,ticket TEXT UNIQUE NOT NULL,message TEXT UNIQUE NOT NULL,agent TEXT NOT NULL,host TEXT NOT NULL,model TEXT NOT NULL,cwd TEXT NOT NULL,title TEXT NOT NULL,prompt TEXT NOT NULL,session TEXT,state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,result TEXT, integrity TEXT NOT NULL) STRICT;" +
            "CREATE INDEX history ON turns(host,agent,seq);PRAGMA user_version=1;",
        );
        db.run("INSERT INTO metadata VALUES(?,?)", [crypto.randomUUID(), kind]);
      } finally {
        db.close();
      }
      try {
        linkSync(temp, path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    } finally {
      unlinkSync(temp);
    }
  }
  const st = lstatSync(path);
  if (!st.isFile() || !st.size || (st.mode & 0o077) !== 0) throw invalidStore();
  const db = new Database(path, { readwrite: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout=5000");
    const host = db
      .transaction(() => {
        const version = db
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get()?.user_version;
        if (version !== 1) throw invalidStore();
        const info = db.query<{ id: string; kind: string }, []>("SELECT * FROM metadata").all();
        if (info.length !== 1 || info[0]?.kind !== kind || !uuid.test(info[0].id))
          throw invalidStore();
        return kind + ":" + info[0].id + ":" + scope;
      })
      .immediate();
    const verify = () => {
      const now = lstatSync(path);
      if (now.ino !== st.ino || now.dev !== st.dev || (now.mode & 0o077) !== 0)
        throw invalidStore();
    };
    const latest = (agent: string) =>
      checked(
        db
          .query<Turn, [string, string]>(
            "SELECT * FROM turns WHERE agent=? AND host=? ORDER BY seq DESC LIMIT 1",
          )
          .get(agent, host),
      );
    const ticket = (key: string) =>
      checked(
        db
          .query<Turn, [string, string]>("SELECT * FROM turns WHERE ticket=? AND host=?")
          .get(key, host),
      );
    return { db, host, verify, latest, ticket };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type TerminalStore = ReturnType<typeof openTerminalStore>;
export const handoffMs = 20000;
