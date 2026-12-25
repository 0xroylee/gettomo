import { existsSync, linkSync, unlinkSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { TurnRef } from "@gettomo/core";
import { openExistingDatabase, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "@gettomo/platform";
import { problem, type TerminalHost } from "./terminal-host.ts";
import type { WorktreeRecord } from "./worktree.ts";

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
  /** Fixed per session. Version 1 stores only had read-only sessions. */
  access: "read-only" | "edit";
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
        // Read-only rows keep their version 1 checksum.
        ...(t.access === "edit" ? [t.access] : []),
      ]),
    )
    .digest("hex");
const treeSum = (t: WorktreeRecord) =>
  new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([t.agent, t.host, t.path, t.repo, t.source, t.base, t.identity, t.created]),
    )
    .digest("hex");
export interface UnclaimedStart {
  host: string;
  agent: string;
  message: string;
  cwd: string;
}
export const unclaimedChecksum = (s: UnclaimedStart) =>
  new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([s.host, s.agent, s.message, s.cwd]))
    .digest("hex");
function checkedUnclaimed(row: (UnclaimedStart & { integrity: string }) | null) {
  if (!row) return null;
  if (
    row.integrity !== unclaimedChecksum(row) ||
    !row.host ||
    !row.agent ||
    !row.message ||
    !row.cwd ||
    !isAbsolute(row.cwd)
  )
    throw invalidStore();
  return row;
}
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
    (row.state === "failed" && !row.result) ||
    (row.access !== "read-only" && row.access !== "edit")
  )
    throw invalidStore();
  return row;
}
const worktrees =
  "CREATE TABLE worktrees(agent TEXT PRIMARY KEY,host TEXT NOT NULL,path TEXT UNIQUE NOT NULL,repo TEXT NOT NULL,source TEXT NOT NULL,base TEXT NOT NULL,identity TEXT NOT NULL,created INTEGER NOT NULL,integrity TEXT NOT NULL) STRICT;";
export function openTerminalStore(
  path: string,
  kind: TerminalHost,
  scope: string,
  create: boolean,
) {
  if (create && !existsSync(path)) {
    // Publish a complete database with no overwrite. Never treat a truncated
    // file as a fresh install, including on simultaneous first launches.
    mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
    const temp = path + "." + crypto.randomUUID() + ".tmp";
    writeFileSync(temp, "", { mode: PRIVATE_FILE_MODE, flag: "wx" });
    try {
      const db = openExistingDatabase(temp);
      try {
        db.exec(
          "CREATE TABLE metadata(id TEXT PRIMARY KEY,kind TEXT NOT NULL) STRICT;" +
            "CREATE TABLE turns(seq INTEGER PRIMARY KEY,ticket TEXT UNIQUE NOT NULL,message TEXT UNIQUE NOT NULL,agent TEXT NOT NULL,host TEXT NOT NULL,model TEXT NOT NULL,cwd TEXT NOT NULL,title TEXT NOT NULL,prompt TEXT NOT NULL,session TEXT,state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,result TEXT, integrity TEXT NOT NULL,access TEXT NOT NULL DEFAULT 'read-only') STRICT;" +
            "CREATE INDEX history ON turns(host,agent,seq);" +
            worktrees +
            "PRAGMA user_version=2;",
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
  const db = openExistingDatabase(path);
  try {
    db.run("PRAGMA busy_timeout=5000");
    const host = db
      .transaction(() => {
        const version = db
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get()?.user_version;
        // Only the CLI upgrades. Every existing session stays read-only.
        if (version === 1 && create)
          db.exec(
            "ALTER TABLE turns ADD COLUMN access TEXT NOT NULL DEFAULT 'read-only';" +
              worktrees +
              "PRAGMA user_version=2;",
          );
        else if (version !== 2) throw invalidStore();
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
    const verifyUnclaimedTable = () => {
      const entry = db
        .query<{ sql: string | null }, []>(
          "SELECT sql FROM sqlite_schema WHERE type='table' AND name='unclaimed_starts'",
        )
        .get();
      if (!entry) return false;
      const cols = db
        .query<{ name: string; pk: number }, []>("PRAGMA table_info(unclaimed_starts)")
        .all();
      if (
        !/\bSTRICT\s*$/i.test(entry.sql ?? "") ||
        cols.map((c) => `${c.name}:${c.pk}`).join(",") !==
          "host:1,agent:2,message:3,cwd:0,integrity:0"
      )
        throw invalidStore();
      return true;
    };
    const recordUnclaimedStart = (turn: Turn) => {
      // Older stores have no workspace evidence for revoked handoffs. Add it
      // only when recording a new revocation, without upgrading the turn store.
      if (!verifyUnclaimedTable()) {
        db.run(
          "CREATE TABLE unclaimed_starts (host TEXT NOT NULL, agent TEXT NOT NULL, message TEXT NOT NULL, cwd TEXT NOT NULL, integrity TEXT NOT NULL, PRIMARY KEY (host, agent, message)) STRICT",
        );
      }
      const existing = db
        .query<UnclaimedStart & { integrity: string }, [string, string, string]>(
          "SELECT * FROM unclaimed_starts WHERE host=? AND agent=? AND message=?",
        )
        .get(host, turn.agent, turn.message);
      checkedUnclaimed(existing);
      const next: UnclaimedStart = {
        host,
        agent: turn.agent,
        message: turn.message,
        cwd: turn.cwd,
      };
      db.run("INSERT OR REPLACE INTO unclaimed_starts VALUES (?,?,?,?,?)", [
        next.host,
        next.agent,
        next.message,
        next.cwd,
        unclaimedChecksum(next),
      ]);
    };
    const clearUnclaimedStart = (agent: string, message: string) => {
      if (!verifyUnclaimedTable()) return;
      const existing = db
        .query<UnclaimedStart & { integrity: string }, [string, string, string]>(
          "SELECT * FROM unclaimed_starts WHERE host=? AND agent=? AND message=?",
        )
        .get(host, agent, message);
      if (!existing) return;
      checkedUnclaimed(existing);
      db.run("DELETE FROM unclaimed_starts WHERE host=? AND agent=? AND message=?", [
        host,
        agent,
        message,
      ]);
    };
    const unclaimedStarts = (cwd: string): TurnRef[] => {
      if (!verifyUnclaimedTable()) return [];
      return db
        .query<UnclaimedStart & { integrity: string }, [string]>(
          "SELECT * FROM unclaimed_starts WHERE host=?",
        )
        .all(host)
        .map((raw) => checkedUnclaimed(raw)!)
        .filter((row) => row.cwd === cwd)
        .map((row) => ({ host: row.host, agentId: row.agent, messageId: row.message }));
    };
    const worktree = (agent: string) => {
      const row = db
        .query<WorktreeRecord & { integrity: string }, [string, string]>(
          "SELECT * FROM worktrees WHERE agent=? AND host=?",
        )
        .get(agent, host);
      if (row && (row.integrity !== treeSum(row) || !uuid.test(row.agent))) throw invalidStore();
      if (!row) return null;
      const { integrity: _, ...tree } = row;
      return tree;
    };
    const record = (tree: WorktreeRecord) =>
      db.run(
        "INSERT INTO worktrees(agent,host,path,repo,source,base,identity,created,integrity) VALUES(?,?,?,?,?,?,?,?,?)",
        [
          tree.agent,
          tree.host,
          tree.path,
          tree.repo,
          tree.source,
          tree.base,
          tree.identity,
          tree.created,
          treeSum(tree),
        ],
      );
    return {
      db,
      host,
      verify,
      latest,
      ticket,
      recordUnclaimedStart,
      clearUnclaimedStart,
      unclaimedStarts,
      worktree,
      record,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type TerminalStore = ReturnType<typeof openTerminalStore>;
export const handoffMs = 20000;
