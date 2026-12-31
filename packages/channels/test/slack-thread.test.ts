import { testDir, removeTestDir } from "gettomo-test-support";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  compareSlackStamp,
  openStore,
  renderSlackChecklist,
  scanSlackMention,
  SlackSocket,
} from "../src/index.ts";
import { CANCELLED, type Task, type TurnReport } from "@gettomo/core";

test("scanSlackMention finds mentions outside backticks, tracks prefix position, and preserves code", () => {
  expect(scanSlackMention("<@UBOT> check login", "UBOT")).toEqual({
    prefixAddressed: true,
    addressed: true,
    prompt: "check login",
  });
  expect(scanSlackMention("  <@UBOT|gettomo> max: check login  ", "UBOT")).toEqual({
    prefixAddressed: true,
    addressed: true,
    prompt: "max: check login",
  });
  expect(scanSlackMention("hey <@UBOT> please check channels", "UBOT")).toEqual({
    prefixAddressed: false,
    addressed: true,
    prompt: "hey please check channels",
  });
  expect(scanSlackMention("literal `<@UBOT>` in inline code", "UBOT")).toEqual({
    prefixAddressed: false,
    addressed: false,
    prompt: "literal `<@UBOT>` in inline code",
  });
  expect(scanSlackMention("```\n<@UBOT> do not trigger\n```", "UBOT")).toEqual({
    prefixAddressed: false,
    addressed: false,
    prompt: "```\n<@UBOT> do not trigger\n```",
  });
  expect(scanSlackMention("hey <@UBOT> keep `<@UBOT>` intact", "UBOT")).toEqual({
    prefixAddressed: false,
    addressed: true,
    prompt: "hey keep `<@UBOT>` intact",
  });
  expect(scanSlackMention("<@UBOT2> other bot", "UBOT")).toEqual({
    prefixAddressed: false,
    addressed: false,
    prompt: "<@UBOT2> other bot",
  });
});

test("compareSlackStamp orders Slack timestamps numerically across second and fraction widths", () => {
  expect(compareSlackStamp("99.9", "100.1")).toBe(-1);
  expect(compareSlackStamp("100.09", "100.1")).toBe(-1);
  expect(compareSlackStamp("100.100", "100.1")).toBe(0);
  expect(compareSlackStamp("1700000000.000200", "1700000000.000099")).toBe(1);
});

test("SlackSocket.channelAccessState separates private, non-private, and transient errors", async () => {
  const socket = new SlackSocket({ appToken: "xapp-1", botToken: "xoxb-1" });
  let mode: "private" | "shared" | "kicked" | "rate" = "private";
  (
    socket as unknown as { webClient: { conversations: { info: () => Promise<unknown> } } }
  ).webClient.conversations.info = async () => {
    if (mode === "private")
      return {
        channel: { is_member: true, is_archived: false, is_shared: false, is_ext_shared: false },
      };
    if (mode === "shared") return { channel: { is_member: true, is_ext_shared: true } };
    if (mode === "kicked")
      throw Object.assign(new Error("kicked"), {
        code: "slack_webapi_platform_error",
        data: { error: "not_in_channel" },
      });
    throw Object.assign(new Error("429"), { code: "slack_webapi_rate_limited_error" });
  };

  expect(await socket.channelAccessState("D123")).toBe("private");
  expect(await socket.channelAccessState("C123")).toBe("private");

  mode = "shared";
  expect(await socket.channelAccessState("C123")).toBe("non-private");

  mode = "kicked";
  expect(await socket.channelAccessState("C123")).toBe("non-private");

  mode = "rate";
  expect(await socket.channelAccessState("C123")).toBe("error");
});

test("SlackSocket.threadReplies keeps the newest human messages across pages and degrades on error", async () => {
  const socket = new SlackSocket({ appToken: "xapp-1", botToken: "xoxb-1" });
  let messages: Array<Record<string, unknown>> | null = [
    { ts: "99.1", user: "U2", text: "Root bug report with <@UBOT|gettomo>\u0000" },
    { ts: "100.1", user: "UBOT", text: "Bot output excluded" },
    { ts: "100.2", user: "U3", bot_id: "B1", text: "Integration bot excluded" },
    { ts: "100.3", user: "U1", subtype: "channel_join", text: "System subtype excluded" },
    ...Array.from({ length: 24 }, (_, idx) => ({
      ts: `101.${String(idx + 1).padStart(3, "0")}`,
      user: idx % 2 === 0 ? "U1" : "U2",
      text: `Reply #${idx + 1}`,
    })),
    { ts: "102.001", user: "U1", text: "Triggering message excluded" },
    { ts: "103.001", user: "U2", text: "Later reply excluded" },
  ];
  let paginated = true;
  const cursors: Array<string | undefined> = [];
  (
    socket as unknown as {
      webClient: { conversations: { replies: (args: { cursor?: string }) => Promise<unknown> } };
    }
  ).webClient.conversations.replies = async ({ cursor }) => {
    cursors.push(cursor);
    if (!messages) throw new Error("missing_scope");
    if (paginated)
      return cursor
        ? { ok: true, messages: messages.slice(16) }
        : { ok: true, messages: messages.slice(0, 16), response_metadata: { next_cursor: "next" } };
    return { ok: true, messages };
  };

  const context = await socket.threadReplies("C11", "99.1", "102.001", "U1", "UBOT");
  expect(context).toHaveLength(20);
  expect(cursors).toEqual([undefined, "next"]);
  expect(context[0]?.text).toBe("Reply #5");
  expect(context.at(-1)).toEqual({
    author: "participant:U2",
    ts: "101.024",
    text: "Reply #24",
  });

  paginated = false;
  expect(await socket.threadReplies("C11", "99.1", "101.001", "U1", "UBOT")).toEqual([
    { author: "participant:U2", ts: "99.1", text: "Root bug report with @bot" },
  ]);
  messages = [
    { ts: "99.1", user: "U2", text: "P".repeat(1400) },
    ...Array.from({ length: 10 }, (_, idx) => ({
      ts: `100.${String(idx + 1).padStart(3, "0")}`,
      user: "U1",
      text: "X".repeat(1400),
    })),
  ];
  const capped = await socket.threadReplies("C11", "99.1", "105.1", "U1", "UBOT");
  expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(8192);
  expect(capped[0]?.ts).toBe("100.006");
  expect(capped.at(-1)?.ts).toBe("100.010");

  messages = null;
  expect(await socket.threadReplies("C11", "99.1", "105.1", "U1", "UBOT")).toEqual([]);
});

test("slack.db v1..v6 -> v9 migration rolls back with zero byte changes when pre-v7 schema is damaged", () => {
  const cases: Array<{ name: string; corrupt: (db: Database) => void }> = [
    {
      name: "invalid binding share in v5",
      corrupt: (db) => {
        db.exec("DROP TABLE chat_turns; PRAGMA user_version=5;");
        db.run("INSERT INTO bindings VALUES(?,?,?,?)", ["C11", "max", 2, crypto.randomUUID()]);
      },
    },
    {
      name: "invalid link anchor in v5",
      corrupt: (db) => {
        db.exec("DROP TABLE chat_turns; PRAGMA user_version=5;");
        const pair = crypto.randomUUID();
        db.run(
          "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken) VALUES(1,?,?,?,?,?,?)",
          [pair, "T1", "UBOT", "U1", "xoxb-fixture", "xapp-fixture"],
        );
        db.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,state,command,anchor) VALUES(1,?,?,?,?,?,?,?,'linked','link #1','unreadable')",
          [pair, "D11", "100.1", "100.1", "max", pair, ""],
        );
      },
    },
    {
      name: "mismatched follow-up target in v5",
      corrupt: (db) => {
        db.exec("DROP TABLE chat_turns; PRAGMA user_version=5;");
        const pair = crypto.randomUUID();
        const rev = crypto.randomUUID();
        db.run(
          "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken) VALUES(1,?,?,?,?,?,?)",
          [pair, "T1", "UBOT", "U1", "xoxb-fixture", "xapp-fixture"],
        );
        db.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,task,state) VALUES(1,?,?,?,?,?,?,?,1,'done')",
          [pair, "C11", "100.1", "100.1", "max", rev, ""],
        );
        db.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,previous) VALUES(2,?,?,?,?,?,?,?,1)",
          [pair, "C11", "100.2", "100.1", "alex", rev, "follow up"],
        );
      },
    },
    {
      name: "invalid pending approval card without message stamp in v5",
      corrupt: (db) => {
        db.exec("DROP TABLE chat_turns; PRAGMA user_version=5;");
        const pair = crypto.randomUUID();
        db.run(
          "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken) VALUES(1,?,?,?,?,?,?)",
          [pair, "T1", "UBOT", "U1", "xoxb-fixture", "xapp-fixture"],
        );
        db.run(
          "INSERT INTO cards(token,pairing,host,agent,task,request,fingerprint,expires,state) VALUES(?,?,?,?,?,?,?,?,'pending')",
          [crypto.randomUUID(), pair, "h1", "a1", 1, "r1", "fp", Date.now() + 60000],
        );
      },
    },
    {
      name: "rogue slack_turns table in v5",
      corrupt: (db) => {
        db.exec(
          "DROP TABLE chat_turns; CREATE TABLE slack_turns(bad TEXT); PRAGMA user_version=5;",
        );
      },
    },
    {
      name: "orphan slack_turns message reference in v6",
      corrupt: (db) => {
        db.exec(`
          DROP TABLE chat_turns;
          CREATE TABLE slack_turns(
            message INTEGER PRIMARY KEY,
            mid_thread INTEGER NOT NULL DEFAULT 0,
            stop_requested INTEGER NOT NULL DEFAULT 0,
            card_state TEXT,
            card_stamp TEXT,
            card_app TEXT,
            card_digest TEXT,
            card_updated INTEGER NOT NULL DEFAULT 0,
            final_state TEXT,
            reaction TEXT
          ) STRICT;
          INSERT INTO slack_turns(message, mid_thread) VALUES(99, 0);
          PRAGMA user_version=6;
        `);
      },
    },
    {
      name: "missing column in v4 messages",
      corrupt: (db) => {
        db.exec(
          "DROP TABLE chat_turns; ALTER TABLE pairing DROP COLUMN suggestions; ALTER TABLE pairing DROP COLUMN briefing; ALTER TABLE pairing DROP COLUMN lastBriefing; ALTER TABLE messages DROP COLUMN anchor; PRAGMA user_version=4;",
        );
      },
    },
    {
      name: "unexpected extra table in v2",
      corrupt: (db) => {
        db.exec(
          "DROP TABLE chat_turns; ALTER TABLE pairing DROP COLUMN suggestions; ALTER TABLE pairing DROP COLUMN briefing; ALTER TABLE pairing DROP COLUMN lastBriefing; ALTER TABLE messages DROP COLUMN command; ALTER TABLE messages DROP COLUMN anchor; DROP TABLE notices; DROP TABLE cards; ALTER TABLE pairing DROP COLUMN approvals; CREATE TABLE extra(x INT); PRAGMA user_version=2;",
        );
      },
    },
  ];
  for (const entry of cases) {
    const dir = testDir("gettomo-slack-mig-");
    try {
      const store = openStore(dir, "slack");
      store.close();
      const dbPath = join(dir, "slack.db");
      const raw = new Database(dbPath);
      raw.exec("DROP TABLE monitor_deliveries");
      entry.corrupt(raw);
      raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      raw.close();
      const before = readFileSync(dbPath);
      expect(() => openStore(dir, "slack")).toThrow();
      expect(() => openStore(dir, "slack", true)).toThrow();
      expect(readFileSync(dbPath)).toEqual(before);
    } finally {
      removeTestDir(dir);
    }
  }
});

test("Slack migrates valid v1 through v8 pairing, binding, turn and thread rows to v9", () => {
  for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const dir = testDir("gettomo-slack-valid-migration-");
    try {
      openStore(dir, "slack").close();
      const path = join(dir, "slack.db");
      const old = new Database(path);
      if (version < 8) old.exec("DROP TABLE monitor_deliveries");
      else
        old.exec(`CREATE TABLE legacy AS SELECT id,pairing,channel,thread,revision,status_state,
          status_stamp,shown,return_state,return_stamp,retry_at FROM monitor_deliveries;
        DROP TABLE monitor_deliveries;
        ALTER TABLE legacy RENAME TO monitor_deliveries`);
      if (version < 7) old.exec("DROP TABLE chat_turns");
      if (version === 6) {
        old.exec(`
          CREATE TABLE slack_turns(
            message INTEGER PRIMARY KEY,
            mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
            stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
            card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
            card_stamp TEXT,
            card_app TEXT,
            card_digest TEXT,
            card_updated INTEGER NOT NULL DEFAULT 0,
            final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
            reaction TEXT,
            CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
            CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
          ) STRICT;
          CREATE INDEX slack_cards ON slack_turns(card_stamp) WHERE card_stamp IS NOT NULL;
        `);
      }
      if (version < 5)
        old.exec(
          "ALTER TABLE pairing DROP COLUMN suggestions; ALTER TABLE pairing DROP COLUMN briefing; ALTER TABLE pairing DROP COLUMN lastBriefing;",
        );
      if (version < 4)
        old.exec(
          "ALTER TABLE messages DROP COLUMN command; ALTER TABLE messages DROP COLUMN anchor;",
        );
      if (version < 3)
        old.exec(
          "ALTER TABLE pairing DROP COLUMN approvals; DROP TABLE notices; DROP TABLE cards;",
        );
      if (version < 2) old.exec("DROP TABLE retired;");
      old.exec("PRAGMA user_version=" + version);
      const pair = crypto.randomUUID();
      const revision = crypto.randomUUID();
      old.run(
        "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken) VALUES(1,?,?,?,?,?,?)",
        [pair, "T1", "UBOT", "U1", "xoxb-fixture", "xapp-fixture"],
      );
      old.run("INSERT INTO bindings VALUES(?,?,?,?)", ["C11", "max", 1, revision]);
      old.run(
        "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,task,state) VALUES(1,?,?,?,?,?,?,?,1,'done')",
        [pair, "C11", "100.1", "100.1", "max", revision, ""],
      );
      old.run(
        "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,previous) VALUES(2,?,?,?,?,?,?,?,1)",
        [pair, "C11", "100.2", "100.1", "max", revision, "follow up"],
      );
      if (version >= 2) old.run("INSERT INTO retired VALUES(?,?,?)", ["T1", "C11", "99.1"]);
      if (version >= 3) {
        old.run("INSERT INTO notices VALUES(?,?,?,?)", [pair, 1, 1000, "C11"]);
        old.run(
          "INSERT INTO cards(token,pairing,host,agent,task,request,fingerprint,expires,channel,stamp,app,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')",
          [crypto.randomUUID(), pair, "h1", "a1", 1, "req-1", "fp", 9999999, "D11", "900.1", "A1"],
        );
      }
      if (version >= 4) {
        const linkAnchor = JSON.stringify([1, "h1", "a1", "max", "max", "ask:max", "req-1"]);
        old.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,state,command,anchor) VALUES(3,?,?,?,?,?,?,?,'linked','link #1',?)",
          [pair, "D11", "200.1", "200.1", "max", pair, "", linkAnchor],
        );
        old.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,task,previous,state,command,anchor) VALUES(4,?,?,?,?,?,?,?,2,3,'done','link #1',?)",
          [pair, "D11", "200.2", "200.1", "max", pair, "", linkAnchor],
        );
        const nativeStamp = "native:" + "a".repeat(64);
        old.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,task,state,command,anchor) VALUES(5,?,?,?,?,?,?,?,3,'done','native-prompt:review','900.2')",
          [pair, "D11", nativeStamp, nativeStamp, "max", pair, ""],
        );
      }
      if (version >= 7) {
        // A command removed before drain posts a DM answer without a task.
        const root = "native:" + "b".repeat(64);
        old.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,state,command,anchor) VALUES(7,?,'D11',?,?,'',?,'','info','native:review','900.4')",
          [pair, root, root, pair],
        );
      }
      if (version === 6) {
        old.run(
          "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,state,command) VALUES(6,?,?,?,?,?,?,?,'queued','channel-override')",
          [pair, "C11", "300.2", "300.1", "max", revision, "mid thread summon"],
        );
        old.run(
          "INSERT INTO slack_turns(message,mid_thread,card_state,card_stamp,card_app,card_digest,card_updated) VALUES(6,1,'active','300.3','A1','d1',10)",
        );
      }
      old.close();
      const before = readFileSync(path);
      using inspected = openStore(dir, "slack", true).db;
      expect(inspected.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
      expect(readFileSync(path)).toEqual(before);
      const migrated = openStore(dir, "slack");
      try {
        expect(migrated.db.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
        expect(migrated.db.query("SELECT previous,prompt FROM messages WHERE id=2").get()).toEqual({
          previous: 1,
          prompt: "follow up",
        });
        if (version >= 7)
          expect(
            migrated.db.query("SELECT command,state,anchor FROM messages WHERE id=7").get(),
          ).toEqual({
            command: "native:review",
            state: "info",
            anchor: "900.4",
          });
        if (version === 6) {
          expect(migrated.turn(6)).toMatchObject({
            message: 6,
            mid_thread: 1,
            card_state: "active",
            card_stamp: "300.3",
            card_channel: null,
          });
        }
      } finally {
        migrated.close();
      }
    } finally {
      removeTestDir(dir);
    }
  }
});

test("renderSlackChecklist formats team DAG progress, caps length, and redacts non-member names", () => {
  const baseTask: Task = {
    id: 10,
    kind: "group",
    target: "@engineering",
    friend: "alex",
    parentId: null,
    prompt: "Secret prompt",
    status: "completed",
    agentId: "a1",
    host: "h1",
    sessionMode: "new",
    requestScope: "ask:@engineering",
    requestId: "r1",
    result: "Secret result",
    error: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const report: TurnReport = {
    task: baseTask,
    delivery: "sent",
    error: null,
    assignmentProblem: null,
    assignments: [
      {
        ordinal: 1,
        member: "max",
        instructions: "Secret instructions",
        outcome: "assigned",
        reason: null,
        child: {
          delivery: "sent",
          error: null,
          task: { ...baseTask, id: 11, kind: "delegated", friend: "max", status: "running" },
        },
      },
      {
        ordinal: 2,
        member: "luna",
        dependsOn: ["max"],
        instructions: "Secret 2",
        outcome: "waiting",
        reason: "waiting on max",
        child: null,
      },
      {
        ordinal: 3,
        member: "LEAKED-NAME",
        dependsOn: ["SECRET-DEP"],
        instructions: "Secret 3",
        outcome: "rejected",
        reason: CANCELLED,
        child: null,
      },
    ],
  };
  const members = new Set(["alex", "max", "luna"]);
  const text = renderSlackChecklist(report, "attention", members, "Paseo", true);
  expect(text).toContain("Team @engineering");
  expect(text).toContain("✓ Alex (lead) · #10 completed");
  expect(text).toContain("⏳ Max · #11 running");
  expect(text).toContain("☐ Luna · waiting · after Max");
  expect(text).toContain("⏹ unresolved Friend · cancelled · after unresolved Friend");
  expect(text).toContain("Approval card sent to your DM, or Answer in Paseo to continue.");
  expect(text).not.toMatch(/Secret|LEAKED-NAME|SECRET-DEP/);

  const huge: TurnReport = {
    ...report,
    assignments: Array.from({ length: 220 }, (_, idx) => ({
      ordinal: idx + 1,
      member: "max",
      instructions: "work",
      outcome: "waiting" as const,
      reason: null,
      child: null,
    })),
  };
  const bounded = renderSlackChecklist(huge, "waiting", members, "Paseo", false);
  expect(bounded.length).toBeLessThanOrEqual(2800);
  expect(bounded).toContain("more teammates)");
});

test("SlackSocket.react swaps reactions best-effort and caches missing reactions:write scope", async () => {
  const socket = new SlackSocket({ appToken: "xapp-1", botToken: "xoxb-1" });
  const calls: Array<{ op: string; name: string }> = [];
  let failScope: string | false = false;
  const client = socket as unknown as {
    webClient: {
      conversations: { info: () => Promise<unknown> };
      reactions: {
        add: (args: { name: string }) => Promise<unknown>;
        remove: (args: { name: string }) => Promise<unknown>;
      };
    };
  };
  client.webClient.conversations.info = async () => ({
    channel: { is_member: true, is_archived: false, is_shared: false, is_ext_shared: false },
  });
  client.webClient.reactions.add = async ({ name }) => {
    calls.push({ op: "add", name });
    if (failScope !== false) {
      throw Object.assign(new Error("missing_scope"), {
        code: "slack_webapi_platform_error",
        data: { error: "missing_scope", needed: failScope },
      });
    }
    return { ok: true };
  };
  client.webClient.reactions.remove = async ({ name }) => {
    calls.push({ op: "remove", name });
    return { ok: true };
  };

  await socket.react("D11", "100.1", "eyes", null, () => true);
  expect(calls).toHaveLength(0);

  await socket.react("C11", "100.1", "eyes", null, () => true);
  await socket.react("C11", "100.1", "white_check_mark", "eyes", () => true);
  expect(calls).toEqual([
    { op: "add", name: "eyes" },
    { op: "remove", name: "eyes" },
    { op: "add", name: "white_check_mark" },
  ]);

  failScope = "reactions:write";
  await socket.react("C11", "100.2", "eyes", null, () => true);
  expect(calls).toHaveLength(4);
  await socket.react("C11", "100.3", "eyes", null, () => true);
  expect(calls).toHaveLength(4);
});

test("SlackSocket.post distinguishes transient conversations.info errors from non-private channels", async () => {
  const socket = new SlackSocket({ appToken: "xapp-1", botToken: "xoxb-1" });
  let mode: "transient" | "shared" | "private" = "transient";
  const client = socket as unknown as {
    webClient: {
      conversations: { info: () => Promise<unknown> };
      chat: { postMessage: () => Promise<unknown> };
    };
  };
  client.webClient.conversations.info = async () => {
    if (mode === "transient") throw new Error("socket hang up");
    return {
      channel: {
        is_member: true,
        is_archived: false,
        is_shared: mode === "shared",
        is_ext_shared: false,
      },
    };
  };
  client.webClient.chat.postMessage = async () => ({
    ok: true,
    channel: "C11",
    ts: "200.1",
    message: { app_id: "A1" },
  });

  await expect(socket.post("C11", "hello", () => true)).rejects.toMatchObject({
    name: "Error",
    kind: "transient",
  });
  mode = "shared";
  await expect(socket.post("C11", "hello", () => true)).rejects.toThrow(
    "Channel no longer private to workspace",
  );
  mode = "private";
  await expect(socket.post("C11", "hello", () => true)).resolves.toEqual({
    channel: "C11",
    stamp: "200.1",
    app: "A1",
  });
});

test("Slack Activity DM checks share the positive lookup across both APIs", async () => {
  const socket = new SlackSocket({ appToken: "xapp-1", botToken: "xoxb-1" });
  let mode: "error" | "missing" | "match" = "error";
  let calls = 0;
  (
    socket as unknown as { webClient: { conversations: { open: () => Promise<unknown> } } }
  ).webClient.conversations.open = async () => {
    calls++;
    if (mode === "error") throw new Error("429");
    if (mode === "missing")
      throw Object.assign(new Error("invalid user"), { data: { error: "user_not_found" } });
    return { channel: { id: "D123" } };
  };

  expect(await socket.ownerDmState("U123", "C123")).toBe("non-match");
  expect(calls).toBe(0);
  expect(await socket.ownerDmState("U123", "D123")).toBe("error");
  mode = "missing";
  expect(await socket.ownerDmState("U123", "D123")).toBe("non-match");
  mode = "match";
  expect(await socket.ownerDmState("U123", "D456")).toBe("non-match");
  expect(await socket.ownerDmChannel("U123")).toBe("D123");
  expect(calls).toBe(3);
  mode = "error";
  expect(await socket.ownerDmState("U123", "D123")).toBe("match");
  expect(calls).toBe(3);
  expect(await socket.ownerDmChannel("U456")).toBeNull();
  expect(await socket.ownerDmState("U456", "D123")).toBe("error");
  expect(calls).toBe(5);
  mode = "match";
  expect(await socket.ownerDmChannel("U456")).toBe("D123");
  mode = "error";
  expect(await socket.ownerDmState("U456", "D123")).toBe("match");
  expect(calls).toBe(6);
});
