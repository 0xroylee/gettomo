import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tokens } from "./socket.ts";

export const validTime = (time: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

const validDay = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value;
};

export interface Pairing extends Tokens {
  id: string;
  team: string;
  bot: string;
  owner: string;
  dm: string | null;
  notify: string | null;
  approvals: number;
  suggestions: number;
  briefing: string | null;
  lastBriefing: string | null;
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
  command: string | null;
  anchor: string | null;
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

export type Network = "slack" | "telegram" | "discord";
export const pathFor = (home: string, network: Network = "slack") => join(home, network + ".db");
export function openStore(home: string, network: Network = "slack") {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = pathFor(home, network);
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
      else if (!version || version < 1 || version > 5) throw new Error("Unknown Slack store");
      if (version === 0 || version === 1)
        db.exec(`
        CREATE TABLE retired(team TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,
          PRIMARY KEY(team,channel,stamp)) STRICT;
        PRAGMA user_version=2;`);
      if (version < 3)
        db.exec(`
        ALTER TABLE pairing ADD COLUMN approvals INTEGER NOT NULL DEFAULT 0 CHECK(approvals IN(0,1));
        CREATE TABLE notices(pairing TEXT NOT NULL,task INTEGER NOT NULL,at INTEGER NOT NULL,channel TEXT NOT NULL,
          PRIMARY KEY(pairing,task)) STRICT;
        CREATE TABLE cards(
          token TEXT PRIMARY KEY,pairing TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,
          task INTEGER NOT NULL,request TEXT NOT NULL,fingerprint TEXT NOT NULL,expires INTEGER NOT NULL,
          channel TEXT,stamp TEXT,app TEXT,state TEXT NOT NULL,
          UNIQUE(pairing,task,request)
        ) STRICT;
        CREATE INDEX cards_state ON cards(state);
        PRAGMA user_version=3;`);
      if (version < 4)
        db.exec(`
          ALTER TABLE messages ADD COLUMN command TEXT;
          ALTER TABLE messages ADD COLUMN anchor TEXT;
          PRAGMA user_version=4;`);
      if (version < 5)
        db.exec(`
        ALTER TABLE pairing ADD COLUMN suggestions INTEGER NOT NULL DEFAULT 0 CHECK(suggestions IN(0,1));
        ALTER TABLE pairing ADD COLUMN briefing TEXT;
        ALTER TABLE pairing ADD COLUMN lastBriefing TEXT;
        PRAGMA user_version=5;`);
      if (network !== "slack")
        db.exec(`
        CREATE TABLE IF NOT EXISTS replies(pairing TEXT,channel TEXT,stamp TEXT,root TEXT,PRIMARY KEY(pairing,channel,stamp)) STRICT;
        CREATE TABLE IF NOT EXISTS polling(bot TEXT PRIMARY KEY,offset INTEGER NOT NULL) STRICT;`);
    }).immediate();
    const current = () => {
      const now = lstatSync(path);
      if (now.dev !== stat.dev || now.ino !== stat.ino || (now.mode & 0o077) !== 0)
        throw new Error("Slack store replaced or insecure");
      const p = db.query<Pairing, []>("SELECT * FROM pairing").get();
      if (
        p &&
        ((p.suggestions !== 0 && p.suggestions !== 1) ||
          (p.briefing !== null && !validTime(p.briefing)) ||
          (p.lastBriefing !== null && !validDay(p.lastBriefing)))
      )
        throw new Error("Unreadable Slack preferences");
      return p;
    };
    const forget = () =>
      db
        .transaction(() => {
          if (network !== "slack") db.exec("DELETE FROM replies; DELETE FROM polling;");
          // Drop all prompts, routes and credentials. Keep only enough to reject
          // retries even if a new pairing would use a different task scope.
          db.exec(`INSERT OR IGNORE INTO retired SELECT p.team,m.channel,m.stamp
        FROM pairing p JOIN messages m ON m.pairing=p.id;
        DELETE FROM pairing; DELETE FROM bindings; DELETE FROM messages; DELETE FROM cards; DELETE FROM notices;`);
        })
        .immediate();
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
        approvals: p.approvals === 1,
        suggestions: p.suggestions === 1,
        briefing: p.briefing,
        bindings: db
          .query<{ channel: string; target: string; share: number }, []>(
            "SELECT channel,target,share FROM bindings ORDER BY channel",
          )
          .all(),
        damaged: db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM messages WHERE state='damaged'",
          )
          .get()!.count,
        problem: p.problem,
      };
    };
    return { network, db, current, binding, forget, status, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type Store = ReturnType<typeof openStore>;
