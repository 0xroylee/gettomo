import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCli, sandbox } from "./cli-sandbox.ts";
import { call, initialize, initialized, mcp } from "./mcp-sandbox.ts";

beforeAll(buildCli);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const sb = sandbox({ replies: [{ match: "cobalt telescope", text: "Checked optics." }] });
  dirs.push(sb.dir);
  sb.setup();
  const run = (messages: object[], cwd = sb.dir, flags: string[] = []) =>
    mcp(cwd, sb.env({}), [initialize, initialized, ...messages], flags).slice(1);
  return { ...sb, runMcp: run };
}
const ask = { target: "max", prompt: "cobalt telescope", requestId: "ticket-1" };
const value = (response: ReturnType<typeof mcp>[number]) => {
  expect(response.result.isError).not.toBe(true);
  return JSON.parse(response.result.content[0].text);
};

test("MCP negotiates tools, ignores notifications and never runs calls before initialization", () => {
  const sb = setup();
  const responses = mcp(sb.dir, sb.env({}), [
    call("ask", ask),
    initialize,
    call("ask", ask),
    initialized,
    { method: "ping", id: "hello" },
    { method: "tools/list" },
    { ...call("ask", ask), id: undefined },
    call("notATool"),
    { method: "ask", params: ask },
    call("catalog"),
  ]);
  expect(responses.map((r) => r.id)).toEqual([0, 1, 2, "hello", 5, 7, 8, 9]);
  expect(responses[0].error).toBeDefined();
  expect(responses[1].result).toMatchObject({
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
  });
  expect(responses[2].error).toBeDefined();
  expect(responses[3].result).toEqual({});
  expect(responses[4].result.tools.map((t: { name: string }) => t.name)).toEqual(
    expect.arrayContaining([
      "catalog",
      "sessions",
      "readThread",
      "ask",
      "suggest",
      "route",
      "resume",
      "collect",
      "runs",
      "previewDelivery",
    ]),
  );
  expect(responses[5].error.code).toBe(-32602);
  expect(responses[6].error.code).toBe(-32601);
  const catalog = value(responses[7]);
  expect(catalog.models.length).toBeGreaterThan(0);
  expect(catalog.friends.map((f: { name: string }) => f.name)).toEqual(["alex", "max"]);
  expect(catalog.groups[0].name).toBe("engineering");
  expect(sb.state().messages).toHaveLength(0);
});

test("MCP sends once per request, collects, routes and reads recorded turns without CLI reuse", () => {
  const sb = setup();
  const task = { taskId: 1 };
  const route = { ...ask, prompt: "cobalt telescope optics", requestId: "r1" };
  const follow = { ...task, prompt: "Check lens", requestId: "f1" };
  const responses = sb.runMcp([
    call("ask", { ...ask, wait: false }),
    call("collect", task),
    call("ask", ask),
    call("sessions"),
    call("suggest", { prompt: ask.prompt }),
    call("route", route),
    call("route", route),
    call("resume", follow),
    call("resume", follow),
    call("readThread", task),
  ]);
  const data = responses.map(value);
  expect(data[0].task).toMatchObject({
    id: 1,
    requestId: "mcp:ticket-1",
    friend: "max",
    status: "running",
  });
  expect(data[1].task.result).toBe("Checked optics.");
  expect(data[2].task.id).toBe(1);
  expect(data[3].sessions[0]).toMatchObject({ friend: "max", taskId: 1 });
  expect(data[4]).toMatchObject({ decision: "session", taskId: 1 });
  expect(data[5].task.id).toBe(data[6].task.id);
  expect(data[7].task.id).toBe(data[8].task.id);
  expect(data[9].turns).toHaveLength(3);
  expect(sb.state().agents).toHaveLength(1);
  expect(sb.state().messages).toHaveLength(3);
  expect(sb.json(["ask", "max", ask.prompt, "--reuse"]).task.agentId).not.toBe(
    data[0].task.agentId,
  );
});

const denied = (responses: ReturnType<typeof mcp>) => {
  for (const response of responses) expect(response.result.isError).toBe(true);
};

test("MCP scopes blockers, queue, replays, collection and history to the chosen host and workspace", () => {
  const sb = setup();
  const other = join(sb.dir, "other");
  mkdirSync(other);
  const agent = value(sb.runMcp([call("ask", ask)])[0]).task.agentId;
  sb.setScenario({ sessions: [{ id: agent, permission: true, title: "private-title" }] });
  sb.json(["run", "add", "@engineering", "private-queue-prompt"]);
  const local = sb.runMcp([call("sessions"), call("runs")]);
  expect(value(local[0]).sessions[0].blocker).toBe("permission");
  expect(value(local[1]).runs[0]).toMatchObject({ group: "engineering", state: "queued" });
  expect(JSON.stringify(local)).not.toMatch(/private-title|private-queue-prompt|friends-e2e/);
  const task = { taskId: 1 };
  const restricted = [
    call("ask", ask),
    call("collect", task),
    call("readThread", task),
    call("resume", { ...task, prompt: "More", requestId: "f" }),
    call("previewDelivery", { ...task, checks: ["true"] }),
  ];
  const inspect = [call("sessions"), call("runs")];
  denied(
    sb.runMcp([...restricted, ...inspect, call("catalog")], sb.dir, ["--host-id", "another-host"]),
  );
  denied(sb.runMcp(restricted, other));
  for (const cwd of [other, sb.dir]) {
    if (cwd === sb.dir) sb.setScenario({ host: "new-host" });
    const [sessions, runs] = sb.runMcp(inspect, cwd);
    expect(value(runs).runs).toEqual([]);
    expect(value(sessions).sessions).toEqual([]);
  }
  denied(sb.runMcp(restricted));
  expect(sb.state().messages).toHaveLength(1);
});

test("MCP rejects edit and unknown fields and redacts configuration, validation and storage errors", () => {
  const sb = setup();
  const secret = sb.home + "/MEMORY.md?token=private-token";
  const invalid = sb.runMcp([
    call("ask", { ...ask, edit: true }),
    call("ask", { ...ask, [secret]: true }),
    call("route", { ...ask, access: "edit" }),
    call("ask", { ...ask, target: secret }),
    call("ask", { ...ask, prompt: secret, requestId: "invalid key" }),
    call("collect", { taskId: 1, prompt: secret, requestId: "send" }),
  ]);
  expect(sb.state().messages).toHaveLength(0);
  const startup = sb.runMcp([call("catalog")], sb.dir, ["--runtime", secret]);
  writeFileSync(join(sb.home, "friends.db"), secret);
  const damaged = sb.runMcp([call("readThread", { taskId: 1 })]);
  for (const response of [...invalid, ...startup, ...damaged]) {
    expect(response.result.isError).toBe(true);
    expect(JSON.stringify(response)).not.toMatch(/MEMORY|private-token|friends-e2e/);
  }
});
