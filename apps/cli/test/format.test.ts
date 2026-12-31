import { describe, expect, test } from "bun:test";
import type { Task, TurnReport } from "@gettomo/core";
import {
  formatActivity,
  formatBridgeStatus,
  formatDirectory,
  formatFriends,
  formatGroups,
  formatModels,
  formatRun,
  formatRuns,
  formatSessions,
  formatTaskDetail,
  formatTasks,
  formatTurn,
  table,
} from "../src/format.ts";
import { ansi16Palette, plainTheme, resolveTheme, truecolorPalette } from "../src/theme.ts";

const makeTask = (overrides: Partial<Task> = {}): Task => ({
  id: 1,
  parentId: null,
  kind: "direct",
  target: "max",
  friend: "max",
  host: "paseo:local",
  agentId: "agent-1",
  sessionMode: "new",
  requestScope: "ask:max",
  requestId: "req-1",
  prompt: "Fix login redirect",
  status: "completed",
  result: "## Summary\n- Fixed **redirect** loop\n```ts\nreturn 200;\n```",
  error: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  ...overrides,
});

const tcTheme = resolveTheme({ env: { COLORTERM: "truecolor" }, isTTY: true });
const ansiTheme = resolveTheme({ env: {}, isTTY: true });
const noColorTtyTheme = resolveTheme({ env: { NO_COLOR: "1" }, isTTY: true });

describe("table", () => {
  test("preserves exact plain formatting when !theme.rich", () => {
    const out = table(
      ["ID", "TARGET", "STATUS", "PROMPT"],
      [
        ["#1", "@engineering", "completed", "Investigate"],
        ["#2", "max", "running", ""],
      ],
      plainTheme,
    );
    expect(out).toBe(
      [
        "ID  TARGET        STATUS     PROMPT",
        "#1  @engineering  completed  Investigate",
        "#2  max           running",
      ].join("\n") + "\n",
    );
  });

  test("aligns CJK wide glyphs and ANSI escapes using Bun.stringWidth", () => {
    const out = table(
      ["NAME", "MODEL", "STATUS", "DESCRIPTION"],
      [
        ["max", "codex/gpt-6.2-sol *", "ok", "日本語のタスク説明"],
        ["日本語", "claude/opus", "UNREADABLE", "bad\x1b]52;c;ZHVtYg==\x07\x1b[31m text"],
      ],
      tcTheme,
    );
    expect(out).not.toContain("52;c;");
    expect(out).toContain(`${truecolorPalette.signal} *${truecolorPalette.reset}`);
    expect(out).toContain(`${truecolorPalette.lens}ok${truecolorPalette.reset}`);
    expect(out).toContain(`${truecolorPalette.forge}UNREADABLE${truecolorPalette.reset}`);

    const lines = out.trimEnd().split("\n");
    const stripped = lines.map((line) => Bun.stripANSI(line));
    // Every column after wide "日本語" starts at the exact same visual column offset
    const colOffsets = stripped.map((line) => {
      const idx =
        line.indexOf("codex") !== -1
          ? line.indexOf("codex")
          : line.indexOf("claude") !== -1
            ? line.indexOf("claude")
            : line.indexOf("MODEL");
      return Bun.stringWidth(line.slice(0, idx));
    });
    expect(new Set(colOffsets).size).toBe(1);
  });

  test("styles semantic columns across TrueColor, ANSI-16, and TTY+NO_COLOR", () => {
    const rows = [
      ["#12", "@team", "alex", "running", "agent-9"],
      ["-", "-", "—", "queued", "agent-0"],
    ];
    const headers = ["ID", "TARGET", "TEAMMATE", "STATUS", "SESSION"];

    const tc = table(headers, rows, tcTheme);
    expect(tc).toContain(`${truecolorPalette.iris}@team${truecolorPalette.reset}`);
    expect(tc).toContain(`${truecolorPalette.bold}#12${truecolorPalette.reset}`);
    expect(tc).toContain(`${truecolorPalette.signal}running${truecolorPalette.reset}`);

    const ansi = table(headers, rows, ansiTheme);
    expect(ansi).toContain(`${ansi16Palette.iris}@team${ansi16Palette.reset}`);
    expect(ansi).toContain(`${ansi16Palette.signal}running${ansi16Palette.reset}`);

    const noColor = table(headers, rows, noColorTtyTheme);
    expect(noColor).not.toContain("\x1b");
  });
});

describe("formatTurn, formatTaskDetail, formatRun, and formatDirectory", () => {
  test("formatTurn preserves exact plain output when piped and renders ⏺ / ⎿ hierarchy when rich", () => {
    const childTask = makeTask({
      id: 2,
      parentId: 1,
      kind: "delegated",
      result: "Checked auth logs",
    });
    const report: TurnReport = {
      task: makeTask({
        id: 1,
        kind: "followup",
        parentId: 9,
        requestScope: "ask:alex",
        target: "@engineering",
        friend: "alex",
        result: "Coordinating\x1b]52;c;ZHVtYg==\x07\x1bPtmux;\x1b\x1b[31m\x1b\\ **plan**",
      }),
      delivery: "already-sent",
      workspace: {
        path: "/tmp/wt-1",
        source: "/tmp/repo",
        base: "abcdef1234567890",
      },
      assignments: [
        {
          ordinal: 1,
          member: "max",
          instructions: "Inspect\r\nlogs\x1b[2J",
          dependsOn: [],
          outcome: "assigned",
          reason: null,
          child: { task: childTask, delivery: "sent", error: null },
        },
        {
          ordinal: 2,
          member: "ghost",
          instructions: "Nope",
          dependsOn: [],
          outcome: "rejected",
          reason: "unknown member\u202e",
          child: null,
        },
      ],
      assignmentProblem: null,
      synthesisRequested: false,
      error: null,
    };

    const plain = formatTurn(report, plainTheme);
    expect(plain).toStartWith(
      "Task #1 → alex (@engineering leader): completed (already delivered)\n",
    );
    expect(plain).toContain("  Reused the session from task #9.");
    expect(plain).toContain("  Edits:    /tmp/wt-1 (from abcdef123456 in /tmp/repo)");
    expect(plain).toContain("Assignments from alex:");

    const rich = formatTurn(report, tcTheme);
    expect(rich).not.toContain("52;c;");
    expect(rich).not.toContain("tmux;");
    expect(rich).not.toContain("\u202e");
    // Markdown stays untouched
    expect(rich).toContain("  Coordinating **plan**");
    const stripped = Bun.stripANSI(rich);
    expect(stripped).toStartWith("⏺ alex @engineering leader #1 · completed (already delivered)\n");
    expect(stripped).toContain("  ⎿  Reused the session from task #9.\n");
    expect(stripped).toContain(
      '  ⎿  Edits:    /tmp/wt-1 (from abcdef123456 in /tmp/repo)\n     Review:   git -C /tmp/wt-1 status && git -C /tmp/wt-1 diff\n     Continue: gettomo resume 1 "<prompt>" --edit\n',
    );
    expect(stripped).toContain(
      "  ⎿  ⏺ max #2 · completed · Inspect logs\n     Checked auth logs\n",
    );
    expect(stripped).toContain("  ⎿  ⏺ ghost · rejected · unknown member\n");

    // TTY with NO_COLOR=1 keeps ⏺ and ⎿ hierarchy with zero ANSI bytes
    const richNoColor = formatTurn(report, noColorTtyTheme);
    expect(richNoColor).not.toContain("\x1b");
    expect(richNoColor).toBe(stripped);
  });

  test("formatTurn renders synthesis turns with and without final report", () => {
    const lead = makeTask({ id: 1, kind: "group", target: "@team", friend: "alex" });
    const worker = makeTask({ id: 2, parentId: 1, kind: "delegated", friend: "max" });
    const pendingSynthesis: TurnReport = {
      task: lead,
      delivery: "sent",
      assignments: [
        {
          ordinal: 1,
          member: "max",
          instructions: "Fix bug",
          dependsOn: [],
          outcome: "assigned",
          reason: null,
          child: {
            task: { ...worker, status: "running", result: null },
            delivery: "sent",
            error: null,
          },
        },
      ],
      assignmentProblem: null,
      synthesisRequested: true,
      error: null,
    };
    for (const theme of [plainTheme, tcTheme]) {
      const editable = { ...pendingSynthesis, editWorkers: true as const };
      const waiting = {
        ...editable,
        synthesisRequested: false,
        task: { ...lead, status: "running" as const, result: null },
      };
      const text = Bun.stripANSI(formatTurn(waiting, theme));
      expect(text).toContain("gettomo resume 1 --edit-workers'");
      expect(text).toContain("gettomo resume 2'");
      expect(Bun.stripANSI(formatTurn(editable, theme))).toContain(
        "gettomo resume 1 --edit-workers'",
      );
    }
    expect(Bun.stripANSI(formatTurn(pendingSynthesis, tcTheme))).toContain(
      "  ⎿  No final report yet. Check the assignments and run 'gettomo resume 1' to continue.",
    );

    const completedSynthesis: TurnReport = {
      ...pendingSynthesis,
      synthesis: {
        task: makeTask({
          id: 3,
          parentId: 1,
          kind: "synthesis",
          target: "@team",
          friend: "alex",
          result: "All checks green.",
        }),
        delivery: "sent",
        error: null,
      },
    };
    const stripped = Bun.stripANSI(formatTurn(completedSynthesis, tcTheme));
    expect(stripped).toContain("⏺ alex #3 · completed · final report\n  All checks green.\n");
  });

  test("formatTaskDetail and formatRun sanitize untrusted fields and render 5-col ⎿ continuations", () => {
    const failedTask = makeTask({
      status: "failed",
      result: null,
      error: "boom\x1b[31m\nsecond line\rspoof\n",
      prompt: "Check `code`\x9b2J",
    });
    const detail = formatTaskDetail(
      {
        task: failedTask,
        receipt: {
          requestScope: "ask:max",
          requestId: "req-1",
          taskId: 1,
          status: "delivered",
          agentId: "agent-1",
          messageId: "msg-1",
          attempts: 1,
          detail: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        decisions: [
          {
            taskId: 1,
            ordinal: 1,
            coordinator: "alex",
            member: "max",
            instructions: "check logs",
            outcome: "assigned",
            reason: null,
            childTaskId: 2,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        children: [makeTask({ id: 2, parentId: 1, kind: "delegated", friend: "max" })],
      },
      tcTheme,
    );
    // Multi-line task.error with trailing \n wraps each line individually in forge without stray reset lines
    expect(detail).toContain(
      `  ${truecolorPalette.dim}⎿${truecolorPalette.reset}  ${truecolorPalette.forge}boom${truecolorPalette.reset}\n     ${truecolorPalette.forge}second linespoof${truecolorPalette.reset}\n`,
    );
    expect(detail).not.toContain(`     ${truecolorPalette.reset}`);

    const failedTurn = formatTurn(
      {
        task: failedTask,
        delivery: "sent",
        assignments: [],
        assignmentProblem: null,
        synthesisRequested: false,
        error: null,
      },
      tcTheme,
    );
    expect(failedTurn).toContain(
      `  ${truecolorPalette.dim}⎿${truecolorPalette.reset}  ${truecolorPalette.forge}boom${truecolorPalette.reset}\n     ${truecolorPalette.forge}second linespoof${truecolorPalette.reset}\n`,
    );
    expect(failedTurn).not.toContain(`     ${truecolorPalette.reset}`);

    const strippedDetail = Bun.stripANSI(detail);
    expect(strippedDetail).toStartWith(
      "⏺ max #1 · failed\n  ⎿  Kind:     direct\n     Target:   max\n",
    );
    expect(strippedDetail).toContain("Prompt:\n  Check `code`\n");
    expect(strippedDetail).toContain("  ⎿  boom\n     second linespoof\n");
    expect(strippedDetail).toContain("  ⎿  1. assigned max → #2 · check logs\n");
    expect(strippedDetail).toContain("  ⎿  ⏺ max #2 · delegated · completed\n");

    const runOut = formatRun(
      {
        run: {
          id: 4,
          group: "engineering",
          prompt: "Ship release",
          cwd: "/tmp/project",
          limit: 4,
          lead: "alex",
          runtime: "paseo",
          host: "paseo:local",
          requestId: "run-req-4",
          state: "active",
          leadTask: 10,
          note: "waiting on worker",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        plan: {
          lead: makeTask({ id: 10, kind: "group", target: "@engineering", friend: "alex" }),
          problem: null,
          slots: [
            {
              ordinal: 1,
              key: "max",
              member: "max",
              planned: "max",
              capability: null,
              instructions: "Run tests",
              dependsOn: [],
              state: "running",
              taskId: 11,
              attempts: [11],
              reason: null,
            },
          ],
          synthesisRequested: true,
          synthesis: null,
        },
      },
      tcTheme,
    );
    const strippedRun = Bun.stripANSI(runOut);
    expect(strippedRun).toStartWith("⏺ @engineering Run #4 · active (limit 4)\n");
    expect(strippedRun).toContain(
      "  ⎿  Leader:  task #10 (completed)\n     Project: /tmp/project\n",
    );
    expect(strippedRun).toContain("  ⎿  Final report: after every assignment succeeds\n");
  });

  test("formatDirectory highlights non-zero running and attention counts and keeps coordinator prose untouched", () => {
    const dir = formatDirectory(
      [
        {
          agentId: "s-1",
          model: "codex/gpt-6.2-sol",
          title: "CLI formatting",
          host: "paseo:local",
          cwd: "/tmp/neat-fish",
          status: "running",
          attention: true,
          friend: "max",
          taskId: 1,
          taskStatus: "running",
          summary: "Working on CLI",
          action: "permission needed",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      false,
      "paseo",
      tcTheme,
    );
    expect(dir).toContain(`${truecolorPalette.signal}1 running${truecolorPalette.reset}`);
    expect(dir).toContain(`${truecolorPalette.signal}1 needs attention${truecolorPalette.reset}`);

    expect(
      formatBridgeStatus({
        running: true,
        pid: 42,
        cwd: "/tmp/proj",
        started: 1_700_000_000_000,
        lastScan: 1_700_000_000_000,
        problem: null,
      }),
    ).toBe(
      "GetTomo daemon running (PID 42)\nProject: /tmp/proj\nLast scan: 2023-11-14 22:13:20 UTC\n",
    );

    // Table formatters preserve byte-exact plain text when !theme.rich
    expect(formatModels([], false, plainTheme)).toBe("No models available.\n");
    expect(formatFriends([], plainTheme)).toBe(
      "No teammates yet. Create one with 'gettomo create'.\n",
    );
    expect(formatGroups([], plainTheme)).toBe(
      "No teams yet. Create one with 'gettomo group create'.\n",
    );
    expect(formatTasks([], plainTheme)).toBe("No tasks yet.\n");
    expect(formatSessions([], plainTheme)).toBe("No sessions yet.\n");
    expect(formatRuns([], plainTheme)).toBe(
      "No runs. Queue one with 'gettomo run add @team \"<prompt>\"'.\n",
    );
  });
});

test("Activity format labels every group and sanitizes the rendered text", () => {
  const snapshot = {
    version: 1,
    runtimeLabel: "Test\x1b[31m",
    followedCount: 1,
    groups: {
      needsYou: [
        {
          taskId: 2,
          originTaskId: 1,
          friend: "alex\x1b[31m",
          target: "@team",
          group: "needs-you",
          reason: "permission",
          liveStatus: "permission",
          taskStatus: "completed",
          origin: "created",
          runtimeLabel: "Test",
          updatedAt: "",
          revision: 1,
        },
      ],
      running: [],
      waiting: [],
      recentlyFinished: [],
    },
  } as const;
  const plain = formatActivity(snapshot);
  for (const title of ["Needs you", "Running", "Waiting", "Recently finished"])
    expect(plain).toContain(title);
  expect(plain).toContain("#2 [alex] @team");
  expect(plain).not.toContain("\x1b[");
  expect(formatActivity(snapshot, noColorTtyTheme)).toBe(plain);
  const colored = formatActivity(snapshot, ansiTheme);
  expect(colored).toContain("\x1b[");
  expect(Bun.stripANSI(colored)).toBe(plain);
});
