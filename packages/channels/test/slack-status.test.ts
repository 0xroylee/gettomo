import { expect, test } from "bun:test";
import type { Task, TurnReport } from "@gettomo/core";
import { formatChat, splitChat, summarize } from "../src/index.ts";

const lead: Task = {
  id: 1,
  kind: "group",
  target: "@engineering",
  friend: "alex",
  parentId: null,
  prompt: "Review",
  status: "completed",
  agentId: "lead-session",
  host: "test-host",
  sessionMode: "new",
  requestScope: "ask:@engineering",
  requestId: "1",
  result: "private lead reply",
  error: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const group = (count: number, synthesize: boolean): TurnReport => ({
  task: lead,
  delivery: "sent",
  error: null,
  assignmentProblem: null,
  assignments: Array.from({ length: count }, (_, index) => {
    const member = "worker-" + index.toString().padStart(25, "0");
    return {
      member,
      instructions: "Review",
      outcome: "assigned",
      ordinal: index + 1,
      reason: null,
      child: {
        delivery: "sent",
        error: null,
        task: {
          ...lead,
          id: index + 2,
          kind: "delegated",
          friend: member,
          parentId: lead.id,
          result: "private worker reply",
        },
      },
    };
  }),
  ...(synthesize
    ? {
        synthesisRequested: true,
        synthesis: {
          delivery: "sent",
          error: null,
          task: {
            ...lead,
            id: count + 2,
            kind: "synthesis",
            parentId: lead.id,
            result: "private final reply",
          },
        },
      }
    : {}),
});

const hint = (id: number) =>
  "Status-only channel. Read locally with gettomo task " +
  id +
  ", or send /tomo bind share to post replies here.";

test.each([true, false])(
  "long Slack status-only output reserves its ending with synthesis=%s",
  (synthesize) => {
    const report = group(80, synthesize);
    const primaryId = report.synthesis?.task.id ?? lead.id;
    const { state, text, tasks } = summarize(report, false, "Paseo", "slack");
    const formatted = formatChat(text, "slack");
    const lines = formatted.split("\n");
    const workers = lines.filter((line) => line.startsWith("[worker-"));
    expect(state).toBe("done");
    expect(tasks).toHaveLength(synthesize ? 82 : 81);
    expect(formatted.length).toBeLessThanOrEqual(3200);
    expect(splitChat(formatted, 3500, 1)).toEqual([formatted]);
    expect(lines[0]).toBe("[alex] #1 completed");
    expect(lines.at(-1)).toBe(hint(primaryId));
    expect(workers.length).toBeGreaterThan(0);
    expect(workers.length).toBeLessThan(80);
    expect(lines.at(synthesize ? -3 : -2)).toBe("… (+" + (80 - workers.length) + " more tasks)");
    if (synthesize) expect(lines.at(-2)).toBe("[alex] #82 completed");
    expect(formatted).not.toContain("private");
  },
);

test("short Slack summaries preserve the full status list and the hint is channel-specific", () => {
  const report = group(2, true);
  const slack = summarize(report, false, "Paseo", "slack");
  expect(slack.text).toBe(
    [
      "[alex] #1 completed",
      "[worker-0000000000000000000000000] #2 completed",
      "[worker-0000000000000000000000001] #3 completed",
      "[alex] #4 completed",
      hint(4),
    ].join("\n"),
  );
  for (const network of ["discord", "telegram", undefined] as const) {
    expect(summarize(report, false, "Paseo", network).text).not.toContain("Status-only channel");
  }
  expect(summarize(report, true, "Paseo", "slack").text).not.toContain("Status-only channel");
});
