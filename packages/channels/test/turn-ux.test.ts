import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_EMOJI_MAP, type WellKnownEmoji } from "chat";
import {
  openStore,
  parseStopCustomId,
  renderChecklist,
  resolvePhaseReaction,
  resolveReactionEmoji,
  sanitizeThreadContext,
  scanDiscordMention,
  sharedTurnAnswer,
  stopCustomId,
  TURN_REACTION,
} from "../src/index.ts";
import {
  CANCELLED,
  turnReportFromPlan,
  type PlanView,
  type Task,
  type TurnReport,
} from "@gettomo/core";

test("TURN_REACTION and resolveReactionEmoji map every WellKnownEmoji cleanly across Slack and Discord", () => {
  expect(resolvePhaseReaction("running", "slack")).toBe("eyes");
  expect(resolvePhaseReaction("running", "discord")).toBe("👀");

  expect(resolvePhaseReaction("done", "slack")).toBe("white_check_mark");
  expect(resolvePhaseReaction("done", "discord")).toBe("✅");

  expect(resolvePhaseReaction("stopped", "slack")).toBe("octagonal_sign");
  expect(resolvePhaseReaction("stopped", "discord")).toBe("🛑");

  expect(resolvePhaseReaction("attention", "slack")).toBe("warning");
  expect(resolvePhaseReaction("attention", "discord")).toBe("⚠️");

  for (const name of Object.keys(DEFAULT_EMOJI_MAP) as WellKnownEmoji[]) {
    const slack = resolveReactionEmoji(name, "slack");
    const discord = resolveReactionEmoji(name, "discord");
    expect(slack.length).toBeGreaterThan(0);
    expect(discord.length).toBeGreaterThan(0);
  }
  expect(Object.keys(TURN_REACTION).toSorted()).toEqual([
    "attention",
    "blocked",
    "done",
    "running",
    "stopped",
  ]);
});

test("scanDiscordMention handles inline mentions and backticks", () => {
  expect(scanDiscordMention("hey <@!123456> max: check `<@123456>`", "123456")).toEqual({
    prefixAddressed: false,
    addressed: true,
    prompt: "hey max: check `<@123456>`",
  });
  expect(scanDiscordMention("<@123456> bind", "123456")).toEqual({
    prefixAddressed: true,
    addressed: true,
    prompt: "bind",
  });
  expect(scanDiscordMention("```\n<@123456> ignore\n```", "123456")).toEqual({
    prefixAddressed: false,
    addressed: false,
    prompt: "```\n<@123456> ignore\n```",
  });
});

test("thread context keeps complete characters at the 1500-unit boundary", () => {
  for (const length of [1498, 1499, 1500]) {
    const prefix = "a".repeat(length);
    const [entry] = sanitizeThreadContext([{ author: "A", ts: "1", text: prefix + "🙂" }]);
    expect(entry?.text).toBe(length === 1498 ? prefix + "🙂" : prefix);
  }
});

test("stopCustomId and sanitizeThreadContext enforce safe bounds across platforms", () => {
  expect(stopCustomId(42)).toBe("friends_stop:42");
  expect(Buffer.byteLength(stopCustomId(Number.MAX_SAFE_INTEGER), "utf8")).toBeLessThanOrEqual(64);
  expect(parseStopCustomId("friends_stop:42")).toBe(42);
  expect(parseStopCustomId("42")).toBe(42);
  expect(parseStopCustomId("friends_stop:0")).toBeNull();
  expect(parseStopCustomId("other:42")).toBeNull();

  const entries = Array.from({ length: 25 }, (_, i) => ({
    author: i % 2 === 0 ? "owner" : "participant:99",
    ts: String(100 + i),
    text: `Msg #${i + 1} with <@!1234>\u0000`,
  }));
  const cleaned = sanitizeThreadContext(entries, /<@!?1234>/g);
  expect(cleaned).toHaveLength(20);
  expect(cleaned[0]?.text).toBe("Msg #6 with @bot");
  expect(cleaned.at(-1)?.text).toBe("Msg #25 with @bot");
});

test("renderChecklist respects detailed=false summary mode while running and expands on terminal states", () => {
  const baseTask: Task = {
    id: 1,
    kind: "group",
    target: "@team",
    friend: "alex",
    parentId: null,
    prompt: "secret",
    status: "completed",
    agentId: "a1",
    host: "h1",
    sessionMode: "new",
    requestScope: "ask:@team",
    requestId: "r1",
    result: "secret",
    error: null,
    createdAt: "",
    updatedAt: "",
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
        instructions: "secret",
        outcome: "assigned",
        reason: null,
        child: {
          delivery: "sent",
          error: null,
          task: { ...baseTask, id: 2, kind: "delegated", friend: "max", status: "running" },
        },
      },
    ],
  };
  const members = new Set(["alex", "max"]);
  const runningSummary = renderChecklist(report, "waiting", members, "Paseo", {
    detailed: false,
    network: "discord",
  });
  expect(runningSummary).toContain("Team @team");
  expect(runningSummary).not.toContain("Max · #2");

  const blockedSummary = renderChecklist(report, "blocked", members, "Paseo", {
    detailed: false,
    network: "discord",
  });
  expect(blockedSummary).toContain("Max · #2");

  // Property: real core CANCELLED reason and turnReportFromPlan projections render as cancelled on all networks.
  const plan: PlanView = {
    lead: baseTask,
    problem: null,
    synthesis: null,
    synthesisRequested: false,
    slots: [
      {
        ordinal: 1,
        key: "max",
        member: "max",
        planned: "max",
        capability: null,
        dependsOn: [],
        instructions: "secret",
        state: "cancelled",
        taskId: null,
        attempts: [],
        reason: CANCELLED,
      },
    ],
  };
  const cancelledReport = turnReportFromPlan(plan, [baseTask]);
  for (const network of ["slack", "discord"] as const) {
    const rendered = renderChecklist(cancelledReport, "stopped", members, "Paseo", { network });
    expect(rendered).toContain("⏹ Max · cancelled");
    expect(rendered).not.toContain("rejected");
  }

  // Property: sharedTurnAnswer keeps prose after closed assignment blocks and drops truncated fences.
  const withClosedAndTrailing: TurnReport = {
    ...report,
    task: {
      ...baseTask,
      result:
        'Lead intro\n```friends-assignments\n{"assignments":[{"instructions":"Use ``` in this private task"}]}\n```\nLead conclusion\n```friends-assignments\n{"truncated":"Also use ``` here',
    },
    assignments: [],
  };
  expect(sharedTurnAnswer(withClosedAndTrailing)).toBe("Lead intro\n\nLead conclusion");
});

test("discord.db v1..v12 -> v13 migrate valid stores and preserve bytes on damaged stores", () => {
  // 2. Discord valid v12 -> v13 + damaged intent hash rollback
  {
    const dir = mkdtempSync(join(tmpdir(), "gettomo-dc-mig-"));
    try {
      const s = openStore(dir, "discord");
      const pair = crypto.randomUUID();
      const rev = crypto.randomUUID();
      s.db.run(
        "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken) VALUES(1,?,?,?,?,?,?)",
        [pair, "1234", "1234", "777", "valid.token", ""],
      );
      s.rememberDiscordIdentity(pair, "1234", "777");
      s.db.run("INSERT INTO bindings VALUES(?,?,1,?,'detailed')", ["C222", "max", rev]);
      s.db.run(
        "INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,command,discord_via) VALUES(1,?,?,?,?,?,?,?,'channel-override','direct')",
        [pair, "C222", "101", "101", "max", rev, "hello"],
      );
      s.rememberDiscordIntent(1);
      s.close();

      const dbPath = join(dir, "discord.db");
      const raw = new Database(dbPath);
      raw.exec(
        "DROP TABLE chat_turns; ALTER TABLE messages DROP COLUMN discord_chat; ALTER TABLE messages DROP COLUMN discord_guild; PRAGMA user_version=12; PRAGMA wal_checkpoint(TRUNCATE);",
      );
      raw.close();

      const before = readFileSync(dbPath);
      using inspected = openStore(dir, "discord", true).db;
      expect(inspected.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
      expect(readFileSync(dbPath)).toEqual(before);

      const migrated = openStore(dir, "discord");
      expect(migrated.db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
      expect(migrated.status().damagedItems).toEqual([]);
      migrated.close();

      // Corrupt back to v12 with tampered target against discord_intents -> must throw with zero byte change.
      const corrupt = new Database(dbPath);
      corrupt.exec(
        "DROP TABLE chat_turns; ALTER TABLE messages DROP COLUMN discord_chat; ALTER TABLE messages DROP COLUMN discord_guild; UPDATE messages SET target='alex' WHERE id=1; PRAGMA user_version=12; PRAGMA wal_checkpoint(TRUNCATE);",
      );
      corrupt.close();
      const corruptBytes = readFileSync(dbPath);
      expect(() => openStore(dir, "discord")).toThrow();
      expect(() => openStore(dir, "discord", true)).toThrow();
      expect(readFileSync(dbPath)).toEqual(corruptBytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
