import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtime } from "@gettomo/sdk";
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
    for (const host of ["ORCA", "REX", "HERDR"])
      process.env["GETTOMO_" + host + "_BIN"] = host === "REX" ? bin : "/missing";
    const snapshot = await discover(s, Date.now());
    expect(snapshot.items.map((w) => w.title).toSorted()).toEqual(["check", "review", "work"]);
    expect(snapshot.missing).toContain("Paseo");
  } finally {
    for (const host of ["ORCA", "REX", "HERDR"]) {
      const k = "GETTOMO_" + host + "_BIN";
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  }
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

test("Orca wakes only for opted-in morning scans, reads every run and keeps other sources on failure", async () => {
  const { s, sessions } = setup();
  sessions([]);
  s.runtime = runtime.orca;
  const bin = join(s.cwd, "orca");
  writeFileSync(
    bin,
    `#!/bin/sh
 case "$*" in
 "status --environment local --json") if test -e running; then echo '{"result":{"app":{"running":true},"runtime":{"state":"ready","reachable":true}}}'; else echo '{"result":{"app":{"running":false},"runtime":{"state":"not_running"}}}';fi;exit;;
 "open --environment local --json") echo yes >> running; echo '{"ok":true}';exit;;
 esac
 test -e running || exit 1
 case "$*" in
 "agent list "*) echo '{"result":{"agents":[{"orca_session_id":"orca_session_id:1","state":"waiting","title":"Pick an approach"},{"orca_session_id":"orca_session_id:2","state":"done","title":"Release notes"}]}}';;
 "agent read orca_session_id:2 "*) echo '{"result":{"entries":[{"role":"assistant","text":"Ready to test"}]}}';;
 "terminal list "*) echo '{"result":{"terminals":[{"handle":"one","title":"Editor","preview":"must not be copied"},{"handle":"two","title":"Editor"}]}}';;
 "automations list "*) echo '{"result":{"automations":[{"id":"a","name":"Schedule"}]}}';;
 "automations runs "*) echo '{"result":{"runs":[{"id":"run","automationId":"a","name":"Night build","status":"running"},{"id":"run2","automationId":"a","name":"Retry","status":"running"}]}}';;
 "orchestration run-list "*"--cursor next "*) echo '{"result":{"runs":[{"id":"second"},{"id":"unavailable"}],"nextCursor":null}}';;
 "orchestration run-list "*) echo '{"result":{"runs":[{"id":"first"}],"nextCursor":"next"}}';;
 "orchestration task-list --run first "*) echo '{"result":{"tasks":[{"id":"1","runId":"first","title":"A"},{"id":"2","runId":"first","title":"C"}]}}';;
 "orchestration task-list --run second "*) echo '{"result":{"tasks":[{"id":"1","title":"B"}]}}';;
 *) exit 1;;
 esac`,
    { mode: 0o700 },
  );
  const original = { ...process.env };
  try {
    for (const host of ["ORCA", "HERDR", "REX"])
      process.env["GETTOMO_" + host + "_BIN"] = host === "ORCA" ? bin : "/missing";
    const get = async (morning = false) => discover(s, Date.now(), true, new Set(), morning);
    expect((await get(true)).missing).toContain("orca offline");
    writeFileSync(join(s.dataDir, "orca.json"), JSON.stringify({ openForMorning: true }));
    expect((await get()).missing).toContain("orca offline");
    expect((await discover(s, Date.now(), false)).items).toHaveLength(0);
    const inventory = await get(true);
    expect(inventory.items.filter((i) => i.title === "Editor")).toHaveLength(2);
    expect(inventory.items.map((i) => i.title)).toContain("Night build");
    expect(inventory.items.map((i) => i.title)).toContain("A");
    expect(inventory.items.map((i) => i.title)).toContain("B");
    expect(inventory.items.map((i) => i.title)).toContain("C");
    expect(inventory.items.map((i) => i.title)).toContain("Retry");
    expect(inventory.items.find((i) => i.title === "Pick an approach")?.phase).toBe(phase.blocked);
    expect(inventory.items.find((i) => i.title === "Release notes")?.reply).toBe("Ready to test");
    expect(JSON.stringify(inventory)).not.toContain("must not be copied");
    expect(inventory.missing.filter((label) => label.startsWith("orca"))).toEqual([
      "orca orchestration",
    ]);
    await get(true);
    expect(await Bun.file(join(s.cwd, "running")).text()).toBe("yes\n");
  } finally {
    for (const host of ["ORCA", "REX", "HERDR"]) {
      const k = "GETTOMO_" + host + "_BIN";
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  }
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
