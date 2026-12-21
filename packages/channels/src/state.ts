import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tokens } from "./socket.ts";

export interface Pairing extends Tokens {
  id: string;
  team: string;
  bot: string;
  owner: string;
  dm: string | null;
  notify: string | null;
  since: number;
  cursor: number;
  heartbeat: number;
  problem: string | null;
}
export interface Binding {
  channel: string;
  target: string;
  share: number;
  revision: string;
}
export interface Message {
  id: number;
  channel: string;
  stamp: string;
  root: string;
  target: string;
  revision: string;
  prompt: string;
  task: number | null;
  previous: number | null;
  state: string;
}
const schema = `
CREATE TABLE pairing(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL, team TEXT NOT NULL,bot TEXT NOT NULL,
 owner TEXT NOT NULL,botToken TEXT NOT NULL,appToken TEXT NOT NULL,dm TEXT,notify TEXT,
 since INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,heartbeat INTEGER NOT NULL DEFAULT 0,problem TEXT
) STRICT;
CREATE TABLE bindings(channel TEXT PRIMARY KEY,target TEXT NOT NULL,share INTEGER NOT NULL,revision TEXT NOT NULL) STRICT;
CREATE TABLE messages(
 id INTEGER PRIMARY KEY, pairing TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,root TEXT NOT NULL,
 target TEXT NOT NULL, revision TEXT NOT NULL,prompt TEXT NOT NULL,task INTEGER,previous INTEGER,
 state TEXT NOT NULL DEFAULT 'queued',due INTEGER NOT NULL DEFAULT 0,
 UNIQUE(pairing,channel,stamp)
) STRICT;
CREATE INDEX conversation ON messages(pairing,channel,root,id);
CREATE INDEX pending ON messages(pairing,due) WHERE state IN ('queued','waiting','attention');
PRAGMA user_version=1;`;

export const pathFor = (home: string) => join(home, "slack.db");
export function openSlack(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = pathFor(home);
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Insecure Slack store");
  const db = new Database(path, { readwrite: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;");
    db.transaction(() => {
      const version = db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()?.user_version;
      if (version === 0 && !db.query("SELECT name FROM sqlite_master WHERE type='table'").get())
        db.exec(schema);
      else if (version !== 1) throw new Error("Unknown Slack store");
    }).immediate();
    const current = () => db.query<Pairing, []>("SELECT * FROM pairing").get();
    const binding = (channel: string) =>
      db.query<Binding, [string]>("SELECT * FROM bindings WHERE channel=?").get(channel);
    const status = () => {
      const p = current();
      if (!p) return { configured: false, active: false };
      return {
        configured: true,
        active: p.heartbeat > Date.now() - 30000,
        team: p.team,
        bot: p.bot,
        owner: p.owner,
        dm: p.dm,
        notify: p.notify,
        bindings: db
          .query<{ channel: string; target: string; share: number }, []>(
            "SELECT channel,target,share FROM bindings ORDER BY channel",
          )
          .all(),
        problem: p.problem,
      };
    };
    return { db, current, binding, status, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type Store = ReturnType<typeof openSlack>;
