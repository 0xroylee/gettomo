import { removeTestDir } from "../support/tmp.ts";
import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assignmentPlan, bin, buildCli, COORDINATOR_REPLY, sandbox } from "./cli-sandbox.ts";
import { rpcMethod } from "../../packages/sdk/src/choices.ts";
import { call, initialize, initialized, mcp } from "./mcp-sandbox.ts";
import { scriptedCli } from "./scripted-cli.ts";

beforeAll(buildCli);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeTestDir(dir);
});

function setup() {
  const sb = sandbox({ replies: [{ match: "cobalt telescope", text: "Checked optics." }] });
  dirs.push(sb.dir);
  sb.setup();
  const run = (messages: object[], cwd = sb.dir, flags: string[] = []) => {
    const responses = mcp(cwd, sb.env({}), [initialize, initialized, ...messages], flags).slice(1);
    expect(responses).toHaveLength(messages.length);
    return responses;
  };
  return { ...sb, runMcp: run };
}
const ask = { target: "max", prompt: "cobalt telescope", requestId: "ticket-1" };
const value = (response: ReturnType<typeof mcp>[number]) => {
  expect(response.result.isError).not.toBe(true);
  const result = JSON.parse(response.result.content[0].text);
  expect(response.result.structuredContent).toEqual(result);
  return result;
};

test("MCP negotiates tools, ignores notifications and never runs calls before initialization", () => {
  const sb = setup();
  const [fallback] = mcp(sb.dir, sb.env({}), [
    { ...initialize, params: { ...initialize.params, protocolVersion: "2025-03-26" } },
  ]);
  expect(fallback.result.protocolVersion).toBe("2025-11-25");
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
  expect(responses[1].result.instructions).toContain("readThread");
  expect(
    responses[4].result.tools.every(
      (tool: { outputSchema?: { type: string } }) => tool.outputSchema?.type === "object",
    ),
  ).toBe(true);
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
    requestId: "ticket-1",
    friend: "max",
    status: "running",
  });
  expect(data[1].task.result).toBe("Checked optics.");
  expect(data[2].task.id).toBe(1);
  expect(data[3].sessions[0]).toMatchObject({ friend: "max", taskId: 1 });
  expect(data[4]).toMatchObject({ decision: "session", taskId: 1 });
  expect(data[5].clientRequestId).toBe(route.requestId);
  expect(data[7].clientRequestId).toBe(follow.requestId);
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
  expect(value(local[0]).sessions[0]).toMatchObject({ blocker: "permission", next: null });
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

test("MCP pins the first connected host for the entire stdio session", async () => {
  const sb = setup();
  const child = spawn(bin, ["mcp"], { cwd: sb.dir, env: sb.env({}), timeout: 10000 });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const line = await lines.next();
    if (line.done) throw new Error("MCP server closed before replying.");
    return JSON.parse(line.value);
  };
  const send = (id: number, message: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...message }) + "\n");
  try {
    send(1, initialize);
    send(2, initialized);
    send(3, call("catalog"));
    expect((await read()).id).toBe(1);
    expect(value(await read()).host).toBe("scripted-host");
    sb.setScenario({ host: "another-host" });
    send(4, call("ask", ask));
    child.stdin.end();
    expect((await read()).result.isError).toBe(true);
    expect((await lines.next()).done).toBe(true);
    expect(sb.state().messages).toHaveLength(0);
  } finally {
    child.kill();
  }
});

test("MCP collects an explicit team once across process restarts", () => {
  const sb = setup();
  sb.setScenario({
    replies: [
      { match: "Inspect authentication", text: COORDINATOR_REPLY },
      { match: "Check the auth logs", text: "Matched the redirect." },
    ],
  });
  const start = call("ask", {
    target: "@engineering",
    prompt: "Inspect authentication",
    requestId: "team-1",
    wait: false,
  });
  const collect = call("collect", { taskId: 1 });
  expect(value(sb.runMcp([start])[0]).task.friend).toBe("alex");
  expect(value(sb.runMcp([collect])[0]).assignments[0].child.task.result).toBe(
    "Matched the redirect.",
  );
  const [replayed, settled, history] = sb
    .runMcp([start, collect, call("readThread", { taskId: 1 })])
    .map(value);
  expect(replayed.task.id).toBe(1);
  expect(settled.assignments[0].child.task.id).toBe(2);
  expect(history.turns[0].workers[0].reply).toBe("Matched the redirect.");
  expect(sb.state().messages).toHaveLength(2);
});

test("MCP receipts round-trip the caller ID once, even for a literal mcp: prefix", () => {
  const sb = setup();
  for (const requestId of ["q1", "mcp:q1"]) {
    const input = { ...ask, requestId, wait: false };
    const start = value(sb.runMcp([call("ask", input)])[0]);
    const retry = value(sb.runMcp([call("ask", { ...input, requestId: start.task.requestId })])[0]);
    expect(retry.task.id).toBe(start.task.id);
    expect(start).toMatchObject({
      clientRequestId: requestId,
      state: "running",
      answer: null,
      taskId: start.task.id,
      next: { tool: "collect", arguments: { taskId: start.task.id }, mayDispatch: true },
    });
    expect(sb.json(["task", String(start.taskId)]).task.requestId).toBe("mcp:" + requestId);
    const session = value(sb.runMcp([call("sessions")])[0]).sessions.find(
      (entry: { taskId: number }) => entry.taskId === start.taskId,
    );
    expect(session.next).toEqual(start.next);
    expect(session.action).not.toContain("gettomo resume");
    const collected = value(sb.runMcp([call(start.next.tool, start.next.arguments)])[0]);
    expect(collected).toMatchObject({
      clientRequestId: requestId,
      state: "completed",
      answer: "Checked optics.",
      next: null,
    });
  }
  expect(sb.state().messages).toHaveLength(2);
});
test("MCP replays an ask ending in a lone surrogate", () => {
  const sb = setup();
  const request = call(rpcMethod.ask, { ...ask, prompt: "hello\ud83d" });
  const [first, replay] = sb.runMcp([request, request]);
  expect(value(first).taskId).toBe(1);
  expect(value(replay).taskId).toBe(1);
  expect(sb.state().messages).toHaveLength(1);
});

test("MCP replays a route with a lone surrogate", () => {
  const sb = setup();
  const route = call("route", { ...ask, prompt: ask.prompt + "\ud83d", requestId: "follow" });
  const [base, first, replay] = sb.runMcp([call(rpcMethod.ask, ask), route, route]);
  expect(value(base).taskId).toBe(1);
  expect(value(first).taskId).toBe(2);
  expect(value(replay).taskId).toBe(2);
  expect(sb.state().messages).toHaveLength(2);
});

test("MCP proposes observation only on a unique match, with separate safe failure reasons", () => {
  const sb = setup();
  const [missing, started, suggestion, mismatch, badId, editing, unknown] = sb.runMcp([
    call("route", ask),
    call("ask", ask),
    call("suggest", { prompt: ask.prompt }),
    call("ask", { ...ask, prompt: "different" }),
    call("ask", { ...ask, requestId: "bad id" }),
    call("ask", { ...ask, edit: true }),
    call("ask", { ...ask, secret: "private-value" }),
  ]);
  const next = value(suggestion).next;
  expect(next).toEqual({
    tool: "readThread",
    arguments: { taskId: value(started).taskId },
    mayDispatch: false,
  });
  expect(value(sb.runMcp([call(next.tool, next.arguments)])[0]).turns[0].reply).toBe(
    "Checked optics.",
  );
  expect(
    [missing, mismatch, badId, editing, unknown].map((r) => {
      expect(r.result.isError).toBe(true);
      expect(r.result.content[0].text).not.toContain("private-value");
      return errorText(r).split(":")[0];
    }),
  ).toEqual([
    "no_match",
    "request_mismatch",
    "invalid_request_id",
    "read_only",
    "invalid_arguments",
  ]);
  expect(sb.state().messages).toHaveLength(1);
});
test("MCP distinguishes a completed leader from a finished team and prioritizes synthesis", () => {
  const sb = setup();
  const scenario = {
    replies: [
      { match: "Checked the optics", text: "Final optics report." },
      {
        match: "Review cobalt",
        text: assignmentPlan([{ member: "max", instructions: "Inspect telescope" }]),
      },
      { match: "Inspect telescope", text: "Checked the optics." },
    ],
  };
  sb.setScenario({ ...scenario, rejectWorkers: ["max"] });
  const start = value(
    sb.runMcp([
      call("ask", { target: "@engineering", prompt: "Review cobalt", requestId: "team" }),
    ])[0],
  );
  expect(start.task.status).toBe("completed");
  expect(start.answer).toBeNull();
  expect(start.state).toBe("blocked");
  sb.setScenario(scenario);
  const done = value(sb.runMcp([call("collect", { taskId: 1 })])[0]);
  expect(done).toMatchObject({ state: "completed", answer: "Final optics report.", next: null });
  expect(sb.state().messages).toHaveLength(3);
});

test("MCP keeps the legacy text-only contract and distinguishes invalid targets from ties", () => {
  const sb = setup();
  const [hello, list, reply] = mcp(sb.dir, sb.env({}), [
    { ...initialize, params: { ...initialize.params, protocolVersion: "2024-11-05" } },
    initialized,
    { method: "tools/list" },
    call("ask", ask),
  ]);
  expect(hello.result.protocolVersion).toBe("2024-11-05");
  expect(list.result.tools[0].outputSchema).toBeUndefined();
  expect(reply.result.structuredContent).toBeUndefined();
  expect(JSON.parse(reply.result.content[0].text).answer).toBe("Checked optics.");
  const [bad, , suggestion, tie] = sb.runMcp([
    call("ask", { ...ask, target: "Max" }),
    call("ask", { ...ask, requestId: "another" }),
    call("suggest", { prompt: ask.prompt }),
    call("route", ask),
  ]);
  expect(errorText(bad)).toStartWith("invalid_target: ");
  expect(value(suggestion)).toMatchObject({ decision: "ambiguous", next: null });
  expect(errorText(tie)).toStartWith("ambiguous: ");
  expect(sb.state().messages).toHaveLength(2);
});

test("MCP completes an empty team plan without another collection or send", () => {
  const sb = setup();
  sb.setScenario({
    replies: [
      { match: "Inspect optics", text: assignmentPlan([]).replace("Plan", "No defects found.") },
    ],
  });
  const [result, replay] = sb
    .runMcp([
      call("ask", { target: "@engineering", prompt: "Inspect optics", requestId: "solo" }),
      call("collect", { taskId: 1 }),
    ])
    .map(value);
  for (const row of [result, replay])
    expect(row).toMatchObject({ state: "completed", answer: "No defects found.", next: null });
  expect(sb.state().messages).toHaveLength(1);
});

test("MCP preserves receipts when the full turn or answer cannot fit the stdio frame", () => {
  const sb = setup();
  for (const size of [280000, 600000]) {
    const answer = "x".repeat(size);
    sb.setScenario({ replies: [{ match: ask.prompt, text: answer }] });
    const requestId = "large-" + size;
    const receipt = value(sb.runMcp([call("ask", { ...ask, requestId })])[0]);
    expect(receipt).toMatchObject({
      state: "completed",
      clientRequestId: requestId,
      reportOmitted: true,
    });
    expect(receipt.task.id).toBe(receipt.taskId);
    expect(receipt.answer === answer).toBe(size === 280000);
    if (size === 600000) expect(receipt).toMatchObject({ answer: null, answerOmitted: true });
    const replay = value(sb.runMcp([call("collect", { taskId: receipt.taskId })])[0]);
    expect(replay.taskId).toBe(receipt.taskId);
  }
  expect(sb.state().messages).toHaveLength(2);
});

function errorText({ result }: ReturnType<typeof mcp>[number]): string {
  expect(result.isError).toBe(true);
  expect(result).not.toHaveProperty("structuredContent");
  expect(result.content[0].type).toBe("text");
  expect(result.content[0].text).toMatch(/^[\w-]+: .+/);
  return result.content[0].text;
}

const revisions = { current: "2025-11-25", june: "2025-06-18", legacy: "2024-11-05" } as const;
for (const protocolVersion of Object.values(revisions)) {
  const hello = { ...initialize, params: { ...initialize.params, protocolVersion } };
  test(`MCP errors are readable as text under ${protocolVersion}`, () => {
    const sb = setup();
    const [welcome, invalid, edit, missing] = mcp(sb.dir, sb.env({}), [
      hello,
      initialized,
      call("ask", { ...ask, target: "Max!" }),
      call("ask", { ...ask, edit: true }),
      call("route", ask),
    ]);
    expect(welcome.result.protocolVersion).toBe(protocolVersion);
    expect(errorText(invalid)).toMatch(/^invalid_target: .*catalog/);
    expect(errorText(edit)).toStartWith("read_only: ");
    expect(errorText(missing)).toStartWith("no_match: ");
  });

  if (protocolVersion === revisions.legacy) continue;
  test(`MCP successes include advertised required keys under ${protocolVersion}`, () => {
    const sb = setup();
    const task = { taskId: 1 };
    const calls = [
      call("catalog"),
      call("ask", ask),
      call("sessions"),
      call("runs"),
      call("suggest", { prompt: ask.prompt }),
      call("route", { ...ask, requestId: "route" }),
      call("resume", { ...task, prompt: "Check lens", requestId: "follow" }),
      call("collect", task),
      call("readThread", task),
    ];
    const [, list, ...responses] = mcp(sb.dir, sb.env({}), [
      hello,
      initialized,
      { method: "tools/list" },
      ...calls,
    ]);
    for (const name of ["ask", "route", "resume", "collect"] as const) {
      const tool = list.result.tools.find((t: { name: string }) => t.name === name);
      expect(tool.inputSchema.properties.timeoutMs.default).toBe(45_000);
    }
    for (const [index, request] of calls.entries()) {
      const tool = list.result.tools.find((t: { name: string }) => t.name === request.params.name);
      const data = value(responses[index]);
      for (const key of tool.outputSchema.required) expect(data).toHaveProperty(key);
    }
  });
}

function uncertain(response: ReturnType<typeof mcp>[number], id: number) {
  const text = errorText(response);
  expect(text).toStartWith("uncertain: ");
  expect(text).toContain(`collect with taskId ${id} first`);
  expect(text).toContain("Never retry with a fresh ID");
  expect(text).not.toMatch(/gettomo |sessions/i);
}

const fault = {
  before: "uncertain-before",
  after: "uncertain-after",
  unavailable: "unavailable",
} as const;
for (const start of [fault.before, fault.after]) {
  for (const inspect of [undefined, fault.unavailable]) {
    test(`MCP reconciles ${start} with inspect ${inspect ?? "available"} across restarts`, () => {
      const sb = setup();
      sb.setScenario({
        faults: { start, inspect },
        replies: [{ match: ask.prompt, text: "Checked optics." }],
      });
      const send = call("ask", ask);
      const [first] = sb.runMcp([send]);
      const delivered = start === fault.after;
      if (delivered && !inspect) {
        expect(value(first).answer).toBe("Checked optics.");
        return;
      }
      uncertain(first, 1);
      const followUp = call("resume", { taskId: 1, prompt: "More", requestId: "follow" });
      for (const response of sb.runMcp([send, followUp])) uncertain(response, 1);
      sb.setScenario({});
      const [retry, follow, collect] = sb.runMcp([send, followUp, call("collect", { taskId: 1 })]);
      uncertain(retry, 1);
      uncertain(follow, 1);
      if (delivered)
        expect(value(collect)).toMatchObject({ state: "completed", answer: "Checked optics." });
      else {
        unconfirmedCollect(collect, 1);
        expect(sb.json(["task", "1"]).task.status).toBe("uncertain");
      }
      expect(sb.state().agents).toHaveLength(Number(delivered));
      expect(sb.state().messages).toHaveLength(Number(delivered));
    });
  }
}

test("MCP identifies the unconfirmed route task across restarts without resending", () => {
  const sb = setup();
  value(sb.runMcp([call("ask", ask)])[0]);
  sb.setScenario({ faults: { send: fault.after } });
  const route = call("route", { ...ask, requestId: "route" });
  uncertain(sb.runMcp([route])[0], 2);
  sb.setScenario({});
  uncertain(sb.runMcp([route])[0], 2);
  expect(sb.state().agents).toHaveLength(1);
  expect(sb.state().messages).toHaveLength(2);
});

const genericUncertain = "uncertain: Delivery is unconfirmed. Never retry with a fresh ID.";

for (const { start, keepFault } of [
  { start: fault.after, keepFault: false },
  { start: fault.after, keepFault: true },
  { start: fault.before, keepFault: false },
] as const) {
  test(`MCP failed ask cannot claim a CLI task in another workspace (${start}, keepFault=${keepFault})`, () => {
    const sb = scriptedCli(bin, {});
    dirs.push(sb.dir);
    const other = join(sb.dir, "other");
    mkdirSync(other);
    expect(sb.run(["init"]).status).toBe(0);
    const fromOther = (...messages: object[]) =>
      mcp(other, sb.env({}), [initialize, initialized, ...messages]).slice(1);
    const replay = call("ask", { ...ask, target: "zed", prompt: "cobalt" });
    expect(errorText(fromOther(replay)[0])).toStartWith("not-found: ");
    expect(
      sb.run(["create", "zed", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]).status,
    ).toBe(0);
    sb.setScenario({
      faults: { start, inspect: start === fault.after ? fault.unavailable : undefined },
    });
    expect(sb.run(["ask", "zed", "cobalt", "--request-id", "mcp:ticket-1", "--json"]).status).toBe(
      5,
    );
    expect(sb.json(["task", "1"])).toMatchObject({ task: { status: "uncertain" } });
    if (!keepFault) sb.setScenario({});
    const replies = fromOther(
      replay,
      call("resume", { taskId: 1, prompt: "More", requestId: "follow" }),
      call("collect", { taskId: 1 }),
    );
    if (start === fault.before) {
      expect(errorText(replies[2])).toBe(genericUncertain);
      expect(errorText(replies[0])).toBe(genericUncertain);
      expect(errorText(replies[1])).toStartWith("conflict: ");
      return;
    }
    expect(replies.map(errorText)).toEqual(
      Array(3).fill(
        keepFault
          ? "unavailable: Runtime is unavailable."
          : "conflict: Session no longer visible in this workspace.",
      ),
    );
  });
}

const sender = { cli: "cli", mcp: "mcp" } as const;
for (const source of Object.values(sender)) {
  test(`MCP names only its own unconfirmed follow-up across restarts (sender=${source})`, () => {
    const sb = setup();
    const cwd = join(sb.dir, "other");
    mkdirSync(cwd);
    const fromOther = (...messages: object[]) => sb.runMcp(messages, cwd);
    expect(value(fromOther(call("ask", ask))[0])).toMatchObject({ taskId: 1, state: "completed" });
    sb.setScenario({ faults: { send: fault.after } });
    const follow = call("resume", { taskId: 1, prompt: "More", requestId: "follow" });
    if (source === sender.cli) {
      expect(sb.run(["resume", "1", "More", "--request-id", "mcp:follow", "--json"]).status).toBe(
        5,
      );
    } else {
      uncertain(fromOther(follow)[0], 2);
    }
    expect(sb.json(["task", "2"])).toMatchObject({ task: { parentId: 1, status: "uncertain" } });
    sb.setScenario({});
    const again = call("resume", { taskId: 2, prompt: "Again", requestId: "again" });
    const replies = fromOther(follow, again, call("collect", { taskId: 2 }));
    if (source === sender.mcp) {
      uncertain(replies[0], 2);
      uncertain(replies[1], 2);
      unconfirmedCollect(replies[2], 2);
    } else {
      for (const response of replies) expect(errorText(response)).toBe(genericUncertain);
    }
    expect(sb.state().messages).toHaveLength(2);
  });
}

test("MCP identifies an uncertain ask with a lone surrogate before inspection", () => {
  const sb = setup();
  sb.setScenario({ faults: { start: fault.after, inspect: fault.unavailable } });
  const request = call(rpcMethod.ask, { ...ask, prompt: "hello\ud83d" });
  const [first, replay] = sb.runMcp([request, request]);
  uncertain(first, 1);
  uncertain(replay, 1);
  expect(sb.state().messages).toHaveLength(1);
});

for (const tool of ["route", "resume"] as const) {
  test(`MCP replays an uncertain ${tool} before runtime discovery`, () => {
    const sb = setup();
    expect(value(sb.runMcp([call("ask", ask)])[0]).taskId).toBe(1);
    sb.setScenario({ faults: { send: fault.after } });
    const follow = call(
      tool,
      tool === "route"
        ? { ...ask, requestId: "follow" }
        : { taskId: 1, prompt: "More", requestId: "follow" },
    );
    const [first] = sb.runMcp([follow]);
    uncertain(first, 2);
    const before = sb.state().messages;
    expect(before).toHaveLength(2);
    sb.setScenario({ faults: { start: fault.before, inspect: fault.unavailable } });
    const again = call("resume", { taskId: 2, prompt: "Again", requestId: "again" });
    for (const response of sb.runMcp([follow, again]))
      expect(response.result).toEqual(first.result);
    expect(sb.state().messages).toEqual(before);
  });
}

test("MCP never names a task claimed by an overlapping CLI ask", async () => {
  const sb = setup();
  const other = join(sb.dir, "other");
  mkdirSync(other);
  sb.setScenario({ faults: { start: fault.after, inspect: fault.unavailable } });
  let cliClaims = 0;
  for (let i = 1; i <= 12; i++) {
    const requestId = `ticket-${i}`;
    const cli = sb.runAsync([
      "ask",
      ask.target,
      "cobalt",
      "--request-id",
      `mcp:${requestId}`,
      "--json",
    ]);
    const [reply] = sb.runMcp([call("ask", { ...ask, prompt: "cobalt", requestId })], other);
    if ((await cli).stderr.includes("scripted acknowledgement was lost")) {
      cliClaims++;
      expect(errorText(reply)).not.toMatch(/taskId|collect/);
    }
  }
  expect(cliClaims).toBeGreaterThan(0);
});

function unconfirmedCollect(response: ReturnType<typeof mcp>[number], id: number) {
  expect(errorText(response)).toBe(
    `uncertain: Delivery is still unconfirmed for taskId ${id}. Ask the owner to check locally. Never retry with a fresh ID.`,
  );
}

test("MCP collect directs the claiming workspace to the owner", () => {
  const sb = setup();
  sb.setScenario({ faults: { start: fault.before } });
  uncertain(sb.runMcp([call("ask", ask)])[0], 1);
  sb.setScenario({});
  unconfirmedCollect(sb.runMcp([call("collect", { taskId: 1 })])[0], 1);
});
