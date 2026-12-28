import { describe, expect, test } from "bun:test";
import {
  extractTurnAnswer,
  status,
  renderTurnChecklist,
  sanitizeThreadContext,
  splitMessage,
  stripAssignmentFences,
  TomoError,
  type TomoTurnReport,
} from "../src/index.ts";

const sampleTask = (overrides: Partial<TomoTurnReport["task"]> = {}): TomoTurnReport["task"] => ({
  id: 1,
  kind: "group",
  target: "@engineering",
  friend: "alex",
  parentId: null,
  prompt: "Check login",
  status: "completed",
  agentId: "agent-1",
  host: "host-1",
  sessionMode: "new",
  requestScope: "ask:@engineering",
  requestId: "sdk:req-1",
  result: "Plan ready.",
  error: null,
  createdAt: "2026-12-25T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
  ...overrides,
});

describe("@gettomo/sdk messenger helpers", () => {
  test("stripAssignmentFences handles closed blocks, embedded triple backticks, info tags, and truncated fences", () => {
    const closed = 'Intro\n```friends-assignments\n{"assignments":[]}\n```\nOutro';
    expect(stripAssignmentFences(closed)).toBe("Intro\n\nOutro");

    const embeddedTicks = [
      "Lead note",
      "```friends-assignments json",
      JSON.stringify({
        assignments: [{ member: "max", instructions: "Check ```code``` block" }],
      }),
      "```",
      "Trailing note",
    ].join("\n");
    expect(stripAssignmentFences(embeddedTicks)).toBe("Lead note\n\nTrailing note");

    const unclosed = 'Summary text\n```friends-assignments\n{"assignments":[';
    expect(stripAssignmentFences(unclosed)).toBe("Summary text");
  });

  test("extractTurnAnswer prefers synthesis and falls back to stripped worker/lead output", () => {
    const synthesized: TomoTurnReport = {
      task: sampleTask({ result: "Lead plan\n```friends-assignments\n{}\n```" }),
      delivery: "sent",
      error: null,
      synthesisRequested: true,
      synthesis: {
        task: sampleTask({ id: 3, kind: "synthesis", result: "Final answer." }),
        delivery: "sent",
        error: null,
      },
      assignments: [],
      assignmentProblem: null,
    };
    expect(extractTurnAnswer(synthesized)).toBe("Final answer.");

    const emptyDirect: TomoTurnReport = {
      task: sampleTask({ id: 7, kind: "direct", target: "max", friend: "max", result: "" }),
      delivery: "sent",
      error: null,
      assignments: [],
      assignmentProblem: null,
    };
    expect(extractTurnAnswer(emptyDirect)).toBe("[max] #7 completed");
  });

  test("renderTurnChecklist formats direct and team turns, keeps fitting final worker, and truncates safely", () => {
    const direct: TomoTurnReport = {
      task: sampleTask({ id: 4, kind: "direct", target: "max", friend: "max", status: "running" }),
      delivery: "sent",
      error: null,
      assignments: [],
      assignmentProblem: null,
    };
    expect(renderTurnChecklist(direct)).toBe("⏳ Max · #4 running");
    expect(renderTurnChecklist(direct, { stopped: true })).toBe(
      "⏹ Max · #4 stopped\n⏹ Stopped by owner.",
    );

    const group: TomoTurnReport = {
      task: sampleTask(),
      delivery: "sent",
      error: null,
      assignments: [
        {
          ordinal: 1,
          member: "max",
          instructions: "Inspect API",
          outcome: "assigned",
          reason: null,
          child: {
            task: sampleTask({ id: 2, kind: "delegated", friend: "max", status: "completed" }),
            delivery: "sent",
            error: null,
          },
        },
        {
          ordinal: 2,
          member: "luna",
          instructions: "Inspect UI",
          dependsOn: ["max"],
          outcome: "rejected",
          reason: "cancelled by the owner",
          child: null,
        },
      ],
      assignmentProblem: null,
    };
    const card = renderTurnChecklist(group, { stopped: true });
    expect(card).toContain("Team @engineering");
    expect(card).toContain("✓ Alex (lead) · #1 completed");
    expect(card).toContain("✓ Max · #2 completed");
    expect(card).toContain("⏹ Luna · cancelled · after Max");
    expect(card).toContain("⏹ Stopped by owner.");

    // Exact budget matches full card without wasteful "+0 more teammates" reservation
    expect(renderTurnChecklist(group, { maxChars: card.length, stopped: true })).toBe(card);

    const truncated = renderTurnChecklist(group, { maxChars: 95 });
    expect(truncated.length).toBeLessThanOrEqual(95);
    expect(truncated).toContain("more teammates");
  });

  test("splitMessage respects maxChars even with 24-char language tags and surrogate boundaries at cut=1", () => {
    const code = ["```typescriptreact-longtag", "const a = 1;", "const b = 2;", "```"].join("\n");
    const tightChunks = splitMessage(code, 20);
    expect(tightChunks.length).toBeGreaterThan(1);
    for (const chunk of tightChunks) {
      expect(chunk.length).toBeLessThanOrEqual(20);
    }

    const normalCode = ["```ts", "const a = 1;", "const b = 2;", "const c = 3;", "```"].join("\n");
    const chunks = splitMessage(normalCode, 32);
    for (const chunk of chunks) {
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("```")).toBe(true);
      expect(chunk.length).toBeLessThanOrEqual(32);
    }

    const leadingEmoji = `🚀${"b".repeat(40)}`;
    const leadingChunks = splitMessage(leadingEmoji, 16);
    expect(leadingChunks.join("")).toBe(leadingEmoji);
    expect(() => splitMessage("abc", 8)).toThrow(TomoError);
  });

  test("sanitizeThreadContext cleans author/ts control chars, avoids surrogate splits at 1500, and caps 20 msgs / 8 KB", () => {
    const pattern = /<@U123>/;
    const entries = Array.from({ length: 25 }, (_, index) => ({
      author: `u-${index}\u0007`,
      ts: `${index}\u0000`,
      text: `<@U123> hello <@U123>\u0007 ${"x".repeat(450)}`,
    }));
    const cleaned = sanitizeThreadContext(entries, pattern);
    expect(pattern.lastIndex).toBe(0);
    expect(cleaned.length).toBeLessThanOrEqual(20);
    expect(new TextEncoder().encode(JSON.stringify(cleaned)).byteLength).toBeLessThanOrEqual(8192);
    expect(cleaned[0]?.author.includes("\u0007")).toBe(false);
    expect(cleaned[0]?.ts.includes("\u0000")).toBe(false);
    expect(cleaned[0]?.text.startsWith("@bot hello @bot ")).toBe(true);

    // Surrogate pair straddling UTF-16 index 1499..1500
    const boundaryText = `${"a".repeat(1499)}🚀tail`;
    const [surrogateSafe] = sanitizeThreadContext([
      { author: "owner", ts: "1", text: boundaryText },
    ]);
    expect(surrogateSafe?.text.length).toBe(1499);
    expect(/[\uD800-\uDBFF]$/u.test(surrogateSafe?.text ?? "")).toBe(false);
  });
});

test("an empty answer reports the actual state for every direct turn", () => {
  for (const state of Object.values(status)) {
    const task = sampleTask({
      id: 7,
      friend: "max",
      target: "max",
      kind: "direct",
      result: null,
      status: state,
    });
    expect(
      extractTurnAnswer({
        task,
        delivery: "sent",
        error: null,
        assignments: [],
        assignmentProblem: null,
      }),
    ).toBe(`[max] #7 ${state}`);
  }
});

test("planning and partial worker text cannot appear as the final answer", () => {
  const report: TomoTurnReport = {
    task: sampleTask({ result: "Planning" }),
    delivery: "sent",
    error: null,
    assignmentProblem: null,
    synthesisRequested: true,
    assignments: [
      {
        member: "max",
        instructions: "test",
        dependsOn: [],
        ordinal: 1,
        outcome: "assigned",
        reason: null,
        child: {
          task: sampleTask({
            id: 2,
            friend: "max",
            status: status.completed,
            result: "Worker result",
          }),
          error: null,
          delivery: "sent",
        },
      },
    ],
  };
  expect(extractTurnAnswer(report)).toBe("[alex] #1 running");
  expect(
    extractTurnAnswer({
      ...report,
      assignments: [{ ...report.assignments[0]!, outcome: "rejected", child: null }],
    }),
  ).toBe("[alex] #1 failed");
});
