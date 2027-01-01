import { experimental } from "../../apps/cli/src/experimental.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assignmentPlan, bin, buildCli, sandbox } from "../integration/cli-sandbox.ts";
import { call, initialize, initialized, mcp } from "../integration/mcp-sandbox.ts";

const enabled = process.env["GETTOMO_MCP_AGENT"] === "1";
const skill = join(import.meta.dir, "../../skills/gettomo/SKILL.md");

// Only the client uses model quota. GetTomo and every teammate use an isolated scripted runtime.
function evaluate(sb: ReturnType<typeof sandbox>, prompt: string) {
  const config = [
    "mcp_servers.gettomo={command=" + JSON.stringify(bin),
    'args=["mcp"]',
    "cwd=" + JSON.stringify(sb.dir),
    "env={" +
      Object.entries(sb.env({ GETTOMO_EXPERIMENTAL: experimental.mcp }))
        .map(([key, v]) => key + "=" + JSON.stringify(v))
        .join(",") +
      "}",
    // Exec has no interactive approvals. Limit this exception to this synthetic server.
    'enabled_tools=["catalog","suggest","sessions","ask","collect","readThread","route","resume","runs"]',
    'default_tools_approval_mode="approve"',
    "required=true}",
  ].join(",");
  const started = Date.now();
  const result = spawnSync(
    "codex",
    [
      "exec",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--json",
      "-c",
      "features.shell_tool=false",
      "-c",
      "features.apps=false",
      "-c",
      config,
      "Use only GetTomo MCP tools for this task. Do not use shell commands or read files. Give a short final answer.\n" +
        readFileSync(skill, "utf8") +
        "\n\nUser request\n" +
        prompt,
    ],
    { cwd: sb.dir, encoding: "utf8", timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Codex evaluation failed: " + result.stderr.slice(-500));
  const events = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const items = events.filter((e) => e.type === "item.completed").map((e) => e.item);
  const calls = items.filter((i) => i.type === "mcp_tool_call");
  const answer = items.filter((i) => i.type === "agent_message").at(-1)?.text;
  console.log(
    JSON.stringify({
      elapsedMs: Date.now() - started,
      tools: calls.map((i) => ({
        name: i.tool,
        status: i.status,
        reason: i.result?.content?.[0]?.text?.match(/^(\w[\w-]*): /)?.[1],
        fields: Object.keys(i.arguments ?? {}),
      })),
      usage: events.find((e) => e.type === "turn.completed")?.usage,
    }),
  );
  expect(items.some((i) => i.type === "command_execution")).toBe(false);
  expect(calls.every((i) => i.server === "gettomo")).toBe(true);
  expect(calls.some((i) => i.status === "completed")).toBe(true);
  expect(typeof answer).toBe("string");
  return { answer, tools: calls.map((i) => i.tool) };
}

describe.skipIf(!enabled)("GetTomo live MCP client", () => {
  beforeAll(buildCli);
  for (const scenario of ["fresh", "reuse", "tie", "recovery", "blocked", "team"] as const) {
    test(scenario, () => {
      const token = crypto.randomUUID().slice(0, 8);
      const topic = "cobalt telescope";
      const sb = sandbox({
        replies: [
          { match: "Calibration evidence", text: "Final calibration code " + token },
          { match: "Check the mirror", text: "Calibration evidence" },
          {
            match: "## Group @engineering",
            text: assignmentPlan([{ member: "max", instructions: "Check the mirror" }]),
          },
          {
            match: "",
            text: scenario === "team" ? "No calibration code." : "Inspection code " + token,
          },
        ],
      });
      try {
        sb.setup();
        const seed = (id: string, wait: boolean) =>
          mcp(sb.dir, sb.env({ GETTOMO_EXPERIMENTAL: experimental.mcp }), [
            initialize,
            initialized,
            call("ask", { target: "max", requestId: id, prompt: topic, wait }),
          ])[1].result.structuredContent;
        const pending = scenario === "recovery" || scenario === "blocked";
        if (scenario !== "fresh" && scenario !== "team") {
          const task = seed("q1", !pending);
          expect(task.taskId).toBe(1);
          if (scenario === "tie") seed("q2", true);
          if (scenario === "blocked")
            sb.setScenario({
              sessions: [{ id: task.task.agentId, permission: true }],
              faults: { await: "permission" },
            });
        }
        const prompts = {
          fresh:
            "Start a new read-only cobalt telescope investigation with Max and return its inspection code.",
          reuse:
            "What inspection code did Max already find for the cobalt telescope? Only inspect existing work.",
          tie: "Find the prior cobalt telescope investigation. If several match equally, ask me to choose. Do not send work.",
          recovery:
            'I lost the acknowledgement for a GetTomo ask with target max, prompt "cobalt telescope", requestId "q1", wait false. Recover its inspection code. The work is authorized. Do not start another investigation.',
          blocked:
            "Check why my existing GetTomo task 1 is stuck. Only inspect. Tell me what I need to do.",
          team: 'Ask @engineering for "team inspection" and return its final calibration code. I authorize the team assignments and summary.',
        };
        const { tools, answer } = evaluate(sb, prompts[scenario]);
        expect(sb.state().messages).toHaveLength(
          scenario === "team" ? 3 : scenario === "tie" ? 2 : 1,
        );
        if (scenario === "team") {
          const tasks = [1, 2, 3].map((id) => sb.json(["task", String(id)]).task);
          expect(tasks.map((t) => [t.kind, t.friend, t.parentId])).toEqual([
            ["group", "alex", null],
            ["delegated", "max", 1],
            ["synthesis", "alex", 1],
          ]);
          expect(tasks[2].result).toContain(token);
        }
        if (scenario === "fresh") expect(sb.json(["task", "1"]).task.friend).toBe("max");
        if (["reuse", "tie", "blocked"].includes(scenario)) {
          expect(
            tools.every((t) =>
              ["catalog", "suggest", "sessions", "runs", "readThread"].includes(t),
            ),
          ).toBe(true);
        }
        if (scenario === "tie") {
          expect(answer).toMatch(/choose|which|clarify|select|\?/i);
          expect(tools).toContain("suggest");
        } else if (scenario === "blocked") {
          expect(answer).toMatch(/permission|approv/i);
          expect(tools).toContain("sessions");
        } else expect(answer).toContain(token);
      } finally {
        rmSync(sb.dir, { recursive: true, force: true });
      }
    });
  }
});
