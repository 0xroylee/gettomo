import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtime, runStatus, status } from "@gettomo/sdk";
import { category } from "../src/report.ts";
import { manager } from "../src/manager.ts";
import { discover } from "../src/discovery.ts";
import { service, phase, key, type Setup } from "../src/work.ts";

// The worker calls an executable with the public CLI arguments. The fixture never reads a home.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "manager-"));
  dirs.push(cwd);
  const s: Setup = {
    runtime: runtime.scripted,
    cwd,
    home: cwd,
    dataDir: cwd,
    entry: join(cwd, "cli.js"),
    paseoUrl: "ws://127.0.0.1:1/ws",
    channels: [service.slack],
  };
  writeFileSync(
    s.entry,
    'console.log(process.argv[2]==="sessions"?await Bun.file("sessions.json").text():"[]")',
  );
  const updatedAt = new Date().toISOString();
  const sessions = (ids: string[]) =>
    writeFileSync(
      join(cwd, "sessions.json"),
      JSON.stringify(
        ids.map((id) => ({
          agentId: id,
          host: "test-host",
          title: id,
          cwd,
          updatedAt,
          status: "permission",
        })),
      ),
    );
  return { s, sessions };
}
test("new blockers arrive together, a restart stays quiet and a resolved blocker may recur", async () => {
  const { s, sessions } = setup();
  const messages: string[] = [];
  const post = async (_network: string, text: string) => {
    messages.push(text);
  };
  sessions(["signup", "billing"]);
  const first = manager(s, post);
  await first.tick(s.channels);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("signup");
  expect(messages[0]).toContain("billing");
  const again = manager(s, post);
  await again.tick(s.channels);
  expect(messages).toHaveLength(1);
  sessions([]);
  await again.tick(s.channels);
  sessions(["billing"]);
  await again.tick(s.channels);
  expect(messages).toHaveLength(2);
  expect(messages[1]).not.toContain("signup");
});
test("a closed session is not proof of completion without a finish signal", async () => {
  const { s } = setup();
  writeFileSync(
    join(s.cwd, "sessions.json"),
    JSON.stringify([
      { agentId: "closed", title: "PR", status: "closed", updatedAt: new Date().toISOString() },
    ]),
  );
  const inventory = await discover(s, Date.now());
  expect(inventory.items[0]?.phase).toBe(phase.unknown);
});
test("Rex sessions include child windows and blocks, with partial coverage for offline sources", async () => {
  const { s } = setup();
  s.runtime = runtime.rex;
  const bin = join(s.cwd, "rex");
  writeFileSync(
    bin,
    `#!/bin/sh
 case "$*" in
 "ls "*) echo '{"sessions":[{"session_id":"s1","label":"work"}]}' ;;
 "window ls -s s1 "*) echo '{"windows":[{"window_id":"w1","label":"review"}]}' ;;
 "block ls -s s1 "*) echo '{"blocks":[{"block_id":"b1","label":"check"}]}' ;;
 *) exit 2 ;;
 esac`,
    { mode: 0o700 },
  );
  const original = { ...process.env };
  try {
    for (const host of ["REX", "HERDR"])
      process.env["GETTOMO_" + host + "_BIN"] = host === "REX" ? bin : "/missing";
    const snapshot = await discover(s, Date.now());
    expect(snapshot.items.map((w) => w.title).toSorted()).toEqual(["check", "review", "work"]);
    expect(snapshot.missing).toContain("Paseo");
    expect(JSON.stringify(snapshot)).not.toMatch(/orca/i);
  } finally {
    for (const host of ["REX", "HERDR"]) {
      const k = "GETTOMO_" + host + "_BIN";
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  }
});

test("discovery excludes retired sessions, tasks and queued runs from the morning report", async () => {
  const { s } = setup();
  const host = "orca:retired:local";
  const updatedAt = new Date().toISOString();
  const records = {
    sessions: [
      { host, agentId: "old", updatedAt },
      { host: "current", agentId: "current", updatedAt },
    ],
    tasks: [{ task: { host, agentId: "other", id: 2, status: status.completed, updatedAt } }],
    run: [
      {
        run: { host, id: 3, runtime: runtime.orca, state: runStatus.queued, createdAt: updatedAt },
      },
    ],
  };
  writeFileSync(
    s.entry,
    "const records=" +
      JSON.stringify(records) +
      ";console.log(JSON.stringify(records[process.argv[2]]??[]))",
  );
  const snapshot = await discover(s, Date.now());
  expect(snapshot.items.map((item) => item.id)).toEqual(["current"]);
  expect(snapshot.missing).toEqual([]);
});

test("upgrade retires cached work before replies, alert navigation and refresh", async () => {
  const { s, sessions } = setup();
  sessions([]);
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const work = {
    source: runtime.scripted,
    host: "test-host",
    id: "current",
    cwd: s.cwd,
    title: "Current",
    reply: "",
    updated: day,
    phase: phase.finished,
  };
  const current = { work, action: "Current", category: category.decision, reason: "", priority: 1 };
  const old = {
    ...current,
    work: { ...work, source: runtime.orca },
    category: category.ready,
    action: "Retired",
  };
  const alert = key({ ...old.work, id: "pending" });
  const file = join(s.dataDir, "state.json");
  writeFileSync(
    file,
    JSON.stringify({
      sent: { slack: day },
      alerts: { slack: [alert + ":request", key(work) + ":request"] },
      pendingSlack: [
        { id: alert, source: runtime.orca, title: "Retired" },
        { id: key(work), source: work.source, title: "Current" },
      ],
      plan: {
        id: "before",
        day,
        items: [old, current],
        missing: ["orca live status"],
        other: "1 running · 0 queued · 0 status unknown",
        pinned: [2],
        focus: [{ number: 1, why: "Retired" }],
      },
      started: {},
      reviewed: [],
      deferred: {},
      priorities: [key(work)],
      backlog: [{ ...old, work: { ...work, host: "orca:local" } }],
    }),
  );
  const messages: string[] = [];
  const open = () =>
    manager(s, async (_network, text, _context, buttons) => {
      messages.push([text, ...(buttons ?? [])].join("\n"));
    });
  const m = open();
  await m.reply(service.discord, "");
  expect(messages[0]).toContain("Current");
  expect(messages[0]).not.toContain("1 running");
  expect(messages[0]).not.toMatch(/Retired|orca|Start all ready work/);
  await m.interact({ replace: "1" }, "before", JSON.stringify({ command: "reviewed 1" }));
  expect(messages.at(-1)).toContain("No action taken");
  await m.interact({ replace: "1" }, "alert", "{}");
  expect(messages.at(-1)).toContain("Current");
  const saved = await Bun.file(file).json();
  expect(saved.plan.pinned).toEqual([1]);
  expect(saved.plan.focus).toEqual([]);
  expect(saved.alerts.slack).toEqual([key(work) + ":request"]);
  expect(saved.sent.slack).toBe(day);
  await open().reply(service.discord, "refresh");
  expect(messages.at(-1)).toContain("Current");
  expect(messages.at(-1)).not.toMatch(/Retired|orca|Start all ready work/);
});

test("upgrade discards unattributed counts once even without any cached tasks", async () => {
  const { s, sessions } = setup();
  sessions([]);
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const other = "1 running · 0 queued · 0 status unknown";
  writeFileSync(
    join(s.dataDir, "state.json"),
    JSON.stringify({
      plan: { day, id: "legacy", items: [], missing: [], other },
      sent: {},
      alerts: {},
      started: {},
      reviewed: [],
      deferred: {},
      priorities: [],
      backlog: [],
    }),
  );
  let body = "";
  const open = () =>
    manager(s, async (_network, text) => {
      body = text;
    });
  const m = open();
  await m.reply(service.discord, "");
  expect(body).not.toContain("1 running");
  await m.reply(service.discord, "refresh");
  await open().reply(service.discord, "");
  expect(body).toContain("0 running · 0 queued · 0 status unknown");
});

test("offline delivery retries but an uncertain delivery stays claimed", async () => {
  const { s, sessions } = setup();
  sessions(["decision"]);
  const messages: string[] = [];
  const events = ["offline", "uncertain"] as const;
  const send = async (_n: string, text: string) => {
    messages.push(text);
    return events[messages.length - 1] ?? ("sent" as const);
  };
  for (let i = 0; i < 3; i++) await manager(s, send).tick(s.channels);
  expect(messages).toHaveLength(2);
});
test("generic waiting stays quiet and changed requests on the same session both notify", async () => {
  const { s } = setup();
  const messages: string[] = [];
  const m = manager(s, async (_n, text) => {
    messages.push(text);
  });
  const day = Date.now();
  for (const [index, state] of [
    "permission",
    "permission",
    "permission",
    "waiting",
    "needs-attention",
  ].entries()) {
    writeFileSync(
      join(s.cwd, "sessions.json"),
      JSON.stringify([
        {
          agentId: "work",
          title: "task",
          cwd: s.cwd,
          host: "test-host",
          updatedAt: new Date(day + index).toISOString(),
          requestId: index < 2 ? "old" : "new",
          status: state,
        },
      ]),
    );
    await m.tick(s.channels);
  }
  expect(messages).toHaveLength(2);
});

test("Slack skips covered requests and keeps one fallback across reorder, partial resolution and restart", async () => {
  const { s } = setup();
  s.layouts = true;
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  writeFileSync(
    join(s.dataDir, "state.json"),
    JSON.stringify({
      sent: { slack: day },
      alerts: {},
      started: {},
      reviewed: [],
      deferred: {},
      priorities: [],
      backlog: [],
    }),
  );
  const messages: string[] = [];
  const post = async (_n: string, text: string) => {
    messages.push(text);
  };
  let covered = ["a", "b", "c"];
  const tick = async (...requestIds: string[]) => {
    writeFileSync(
      join(s.cwd, "sessions.json"),
      JSON.stringify([
        {
          host: "host",
          agentId: "qa",
          status: "permission",
          requestIds,
          updatedAt: new Date().toISOString(),
        },
      ]),
    );
    await manager(s, post, async () => covered).tick(s.channels);
  };
  await tick("a", "b", "c");
  await tick("c", "b");
  expect(messages).toHaveLength(0);
  await tick("b", "c", "question");
  await tick("question", "c");
  expect(messages).toHaveLength(1);
  covered = [];
  await tick("c", "question");
  await tick("question", "c");
  await tick("c");
  expect(messages).toHaveLength(2);
  await tick("new");
  expect(messages).toHaveLength(3);
});

test("delegate results stay under their lead and offline outcomes stay visible", async () => {
  const { s } = setup();
  const updatedAt = new Date().toISOString();
  const tasks = [
    { id: 11, kind: "group", agentId: "lead", result: "planned", target: "@engineering" },
    { id: 12, kind: "delegated", parentId: 11, agentId: "child", result: "done" },
    { id: 13, kind: "direct", agentId: "offline", result: "ready" },
  ].map((t) => ({
    _tag: "Task",
    task: { host: "test-host", updatedAt, status: "completed", friend: "max", ...t },
  }));
  writeFileSync(
    s.entry,
    "const output=" +
      JSON.stringify({
        tasks,
        sessions: ["lead", "child"].map((agentId) => ({
          agentId,
          host: "test-host",
          status: "idle",
          cwd: s.cwd,
          updatedAt,
        })),
      }) +
      ";console.log(JSON.stringify(output[process.argv[2]]??[]))",
  );
  const inventory = await discover(s, Date.now());
  expect(inventory.items.find((item) => item.id === "lead")?.phase).toBe(phase.running);
  expect(inventory.items.some((item) => item.id === "child")).toBe(false);
  expect(inventory.items.find((item) => item.id === "offline")?.reply).toBe("ready");
});

test("a live scan drops a resolved blocker from today's priorities but missing data never clears it", async () => {
  const { s, sessions } = setup();
  s.layouts = true;
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  sessions(["decision"]);
  const item = (await discover(s, Date.now())).items[0]!;
  const { blocker } = await import("../src/report.ts");
  const plan = { day, id: "same-plan", items: [blocker(item)], other: "1 running", missing: [] };
  writeFileSync(
    join(s.dataDir, "state.json"),
    JSON.stringify({
      plan,
      sent: { slack: day },
      alerts: {},
      started: {},
      reviewed: [],
      deferred: {},
      priorities: [],
      backlog: [],
    }),
  );
  let body = "";
  const m = manager(s, async (_n, text) => {
    body = text;
  });
  sessions([]);
  await m.tick(s.channels);
  await m.reply(service.slack, "");
  expect(body).toContain("Priority 1 of 1");
  writeFileSync(
    join(s.cwd, "sessions.json"),
    JSON.stringify([
      {
        agentId: "decision",
        host: "test-host",
        status: "running",
        updatedAt: new Date().toISOString(),
      },
    ]),
  );
  await m.tick(s.channels);
  await m.reply(service.slack, "");
  expect(body).not.toContain("Priority 1 of 1");
  sessions(["decision"]);
  await m.tick(s.channels);
  await m.reply(service.slack, "");
  expect(body).toContain("Priority 1 of 1");
});

test("Slack pages simultaneous live blockers in one message and never re-alerts on navigation", async () => {
  const { s, sessions } = setup();
  s.layouts = true;
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  writeFileSync(
    join(s.dataDir, "state.json"),
    JSON.stringify({
      sent: { slack: day },
      alerts: {},
      started: {},
      reviewed: [],
      deferred: {},
      priorities: [],
      backlog: [],
    }),
  );
  sessions(["signup", "billing"]);
  const deliveries: { text: string; context: string; next?: string; replace?: string }[] = [];
  const m = manager(s, async (_n, text, context, _buttons, card) => {
    const next = card?.layout.sections
      .flatMap((row) => row.actions ?? [])
      .find((a) => a.label === "Next")?.value;
    deliveries.push({
      text,
      context,
      ...(next ? { next } : {}),
      ...(card?.replace ? { replace: card.replace } : {}),
    });
  });
  await m.tick(s.channels);
  expect(deliveries).toHaveLength(1);
  const first = deliveries[0]!;
  expect(first.text).toContain("billing");
  expect(first.text).not.toContain("signup");
  expect(first.next).toBeDefined();
  await m.interact({ replace: "900.1" }, first.context, first.next);
  expect(deliveries[1]!.text).toContain("signup");
  expect(deliveries[1]!.replace).toBe("900.1");
  await m.tick(s.channels);
  expect(deliveries).toHaveLength(2);
});
test("coverage loss does not duplicate an existing reminder", async () => {
  const { s } = setup();
  s.layouts = true;
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  writeFileSync(
    join(s.dataDir, "state.json"),
    JSON.stringify({
      sent: { slack: day },
      alerts: {},
      started: {},
      reviewed: [],
      deferred: {},
      priorities: [],
      backlog: [],
    }),
  );
  writeFileSync(
    join(s.cwd, "sessions.json"),
    JSON.stringify([
      {
        host: "host",
        agentId: "qa",
        status: "permission",
        requestIds: ["a"],
        updatedAt: new Date().toISOString(),
      },
    ]),
  );
  const messages: string[] = [];
  for (const covered of [[], ["a"], []])
    await manager(
      s,
      async (_n, text) => {
        messages.push(text);
      },
      async () => covered,
    ).tick(s.channels);
  expect(messages).toHaveLength(1);
  const work = (await discover(s, Date.now(), false)).items[0]!;
  const restarted = manager(s, async (_n, text) => {
    messages.push(text);
  });
  await restarted.interact({ replace: "900.1" }, "alert", JSON.stringify({ alert: key(work) }));
  expect(messages.at(-1)).toContain("Waiting for your decision");
});
