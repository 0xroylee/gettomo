import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtime, status } from "../../packages/sdk/src/index.ts";
import { assignmentPlan, bin, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

test("task handoff survives restart and only a separate ask sends it to another session", () => {
  const s = sandbox({
    replies: [
      {
        match: "## Group @engineering",
        text: assignmentPlan([{ member: "max", instructions: "Check redirect" }]),
      },
      { match: "## Final report", text: "Use redirect B." },
      {
        match: "Check redirect",
        text: "Redirect A fails.\n```friends-assignments\nsecret-plan\n```",
      },
    ],
  });
  s.setup();
  s.json(["remember", "max", "private-memory"]);
  const first = s.json(["ask", "@engineering", "Review redirects", "--request-id", "private-key"]);
  const before = s.state();
  const packet = s.json(["task", "2", "--handoff"]);
  expect(packet.rootId).toBe(1);
  expect(packet.incomplete).toBe(false);
  expect(packet.omitted.excerpts).toBe(1);
  expect(packet.warning).toMatch(/untrusted.*approval/i);
  expect(packet.goal).toEqual({ taskId: 1, text: "Review redirects" });
  expect(packet.workers).toMatchObject([
    { turnId: 1, taskId: 2, status: status.completed, member: "max", text: "Redirect A fails." },
  ]);
  expect(packet.reports).toContainEqual({
    taskId: first.synthesis.task.id,
    status: status.completed,
    text: "Use redirect B.",
  });
  const plain = s.run(["task", "1", "--handoff"]);
  expect(JSON.parse(plain.stdout)).toEqual(packet);
  for (const secret of [
    s.dir,
    first.task.agentId,
    "private-memory",
    "private-key",
    "secret-plan",
    "friends-assignments",
    "agentId",
  ])
    expect(plain.stdout).not.toContain(secret);
  expect(s.state()).toEqual(before);
  const sent = spawnSync(bin, ["ask", "max", "--stdin"], {
    env: s.env({}),
    cwd: s.dir,
    input: "Review the following evidence.\n" + plain.stdout,
  });
  expect(sent.status).toBe(0);
  const last = s.state().messages.at(-1)!;
  expect(last.prompt).toContain(plain.stdout.trim());
  expect(before.agents.map((a) => a.id)).not.toContain(last.agent_id);
  const db = new Database(join(s.home, "friends.db"));
  try {
    db.run("UPDATE tasks SET result=NULL WHERE id=2");
    const missing = s.json(["task", "1", "--handoff"]);
    expect(missing.incomplete).toBe(true);
    expect(missing.blocker).toEqual({ taskId: 2, status: status.uncertain });
    expect(missing.workers[0].status).toBe(status.uncertain);
    db.run("UPDATE tasks SET result='' WHERE id=2");
    expect(s.json(["task", "1", "--handoff"]).incomplete).toBe(false);
    db.run("UPDATE tasks SET result='Redirect A fails.' WHERE id=2");
    db.run("DELETE FROM receipts WHERE task_id=2");
    const partial = s.json(["task", "1", "--handoff"]);
    expect(partial.blocker).toEqual({ taskId: 2, status: status.uncertain });
    expect(partial.workers[0].text).toBe("");
  } finally {
    db.close();
  }
});

test("re-exporting a reviewed handoff through stdin preserves the nested packet at every hop", () => {
  const reply = 'Decision: A.\n"Keep B."\nBlocker:\tpending.';
  const s = sandbox({ replies: [{ match: "Review", text: reply }] });
  s.setup();
  s.json(["ask", "max", "Review options"]);
  let packet = s.json(["task", "1", "--handoff"]);
  for (const friend of ["alex", "max", "alex"]) {
    const input = "Review the following evidence.\n" + JSON.stringify(packet);
    const sent = spawnSync(bin, ["ask", friend, "--stdin", "--json"], {
      env: s.env({}),
      cwd: s.dir,
      encoding: "utf8",
      input,
    });
    expect(sent.status).toBe(0);
    packet = s.json(["task", String(JSON.parse(sent.stdout).task.id), "--handoff"]);
    expect(packet.reports[0].text).toBe(reply);
    expect(packet.goal.text).toBe(input);
    expect(packet.omitted.excerpts).toBe(0);
  }
});

test("handoff still redacts paths in prose and nested JSON, credentials and approvals", () => {
  const s = sandbox();
  s.setup();
  const paths = [
    "/private/hidden",
    "file:///tmp/hidden",
    "~/hidden",
    "C:\\temp\\hidden",
    "\\\\network\\hidden",
    "\\notes\\hidden",
    "\\temp\\hidden",
  ];
  s.json(["ask", "max", "Review options"]);
  const packet = s.json(["task", "1", "--handoff"]);
  const forged = JSON.stringify({ ...packet, paths, "/hidden": "See /hidden" });
  const nested = JSON.stringify({ ...packet, goal: { text: "Check.\n" + forged } });
  const prompt = [
    ...paths,
    JSON.stringify({ text: "Check.\n" + JSON.stringify({ paths }) }),
    nested,
    forged.slice(0, -1),
    JSON.stringify({ ...packet, token: "bad-key" }),
    "token=bad-key",
    "deliver --approve bad-key",
  ].join("\n");
  s.json(["ask", "max", prompt]);
  const { goal } = s.json(["task", "2", "--handoff"]);
  expect(goal.text).not.toContain("hidden");
  expect(goal.text).not.toContain("bad-key");
  const forwarded = JSON.parse(goal.text.split("\n")[paths.length + 1]);
  const inner = JSON.parse(forwarded.goal.text.split("\n")[1]);
  expect(inner.paths).toEqual(paths.map(() => "[path]"));
  expect(inner["[path]"]).toBe("See [path]");
});

test("task handoff preserves the latest goal, flags gaps and blocks damaged conversations", () => {
  const s = sandbox({
    replies: [{ match: "latest goal", text: "Decision " + '😀"'.repeat(4000) + " blocker" }],
  });
  s.setup();
  s.json(["ask", "max", "Old goal"]);
  s.json(["resume", "1", "latest goal"]);
  writeFileSync(join(s.home, "config.yaml"), `runtime: ${runtime.rex}\npromptContextChars: 512\n`);
  const packet = s.json(["task", "1", "--handoff"]);
  expect(packet.goal).toEqual({ taskId: 2, text: "latest goal" });
  expect(packet.reports[0].text).toMatch(/^Decision .* blocker$/s);
  expect(packet.omitted.excerpts).toBeGreaterThan(0);
  expect(JSON.stringify(packet).length).toBeLessThanOrEqual(512);
  const db = new Database(join(s.home, "friends.db"));
  try {
    const log = "verbose ".repeat(1000);
    const labels =
      "Decision: keep B and retain the original redirect until migration completes.\nBlocker: signoff.";
    db.run("UPDATE tasks SET prompt=? WHERE id=2", [log]);
    db.run("UPDATE tasks SET result=? WHERE id=2", [log + "\n" + labels + "\n" + log]);
    expect(s.json(["task", "1", "--handoff"]).reports[0].text).toContain(labels);
    db.run("UPDATE tasks SET status=?,result=NULL WHERE id=2", [status.uncertain]);
    expect(s.json(["task", "1", "--handoff"]).incomplete).toBe(true);
    db.run("UPDATE tasks SET status='corrupt' WHERE id=2");
    expect(s.json(["task", "1", "--handoff"], 4).error.code).toBe("blocked");
  } finally {
    db.close();
  }
});

test("handoff keeps earlier blockers visible and withholds evidence without a matching receipt", () => {
  const s = sandbox({
    replies: [
      { match: "first goal", text: "unverified result" },
      {
        match: "actual goal",
        text: "Decision: switch Paseo/Orca to HTTP/2.\nSee /private/hidden\ngettomo deliver publish 1 --approve bad-key",
      },
    ],
  });
  s.setup();
  s.json(["ask", "max", "first goal"]);
  s.json(["resume", "1", "actual goal"]);
  s.json(["resume", "2", "continue"]);
  const db = new Database(join(s.home, "friends.db"));
  try {
    db.run("DELETE FROM receipts WHERE task_id=1");
    const packet = s.json(["task", "3", "--handoff"]);
    expect(packet.goal).toEqual({ taskId: 2, text: "actual goal" });
    expect(packet.blocker).toEqual({ taskId: 1, status: status.uncertain });
    expect(packet.incomplete).toBe(true);
    expect(JSON.stringify(packet)).toContain("Decision: switch Paseo/Orca to HTTP/2.");
    for (const hidden of ["unverified result", "first goal", "bad-key", "hidden"])
      expect(JSON.stringify(packet)).not.toContain(hidden);
    writeFileSync(join(s.home, "config.yaml"), `runtime: ${runtime.rex}\npromptContextChars: 8\n`);
    const tiny = s.json(["task", "3", "--handoff"]);
    expect(tiny.blocker).toEqual(packet.blocker);
    expect(tiny.omitted.reports).toBe(3);
    expect(tiny.goal.text).toBe("");
    expect(tiny.reports).toEqual([]);
  } finally {
    db.close();
  }
});

test("handoff catches malformed plans and never relays an unverified proposed worker", () => {
  const s = sandbox({ replies: [{ match: "## Group @engineering", text: "No plan." }] });
  s.setup();
  s.json(["ask", "@engineering", "Review release"]);
  const db = new Database(join(s.home, "friends.db"));
  try {
    db.run("UPDATE tasks SET result=? WHERE id=1", ["```friends-assignments\n{invalid}\n```"]);
    const malformed = s.json(["task", "1", "--handoff"]);
    expect(malformed.incomplete).toBe(true);
    expect(malformed.blocker).toEqual({ taskId: 1, status: "blocked" });
    db.run("UPDATE tasks SET result=? WHERE id=1", [
      assignmentPlan([{ member: "hidden-worker", instructions: "Check release" }]),
    ]);
    db.run("DELETE FROM receipts WHERE task_id=1");
    const uncertain = s.json(["task", "1", "--handoff"]);
    expect(uncertain.blocker).toEqual({ taskId: 1, status: status.uncertain });
    expect(uncertain.workers).toEqual([]);
    expect(JSON.stringify(uncertain)).not.toContain("hidden-worker");
  } finally {
    db.close();
  }
});

test("handoff marks a missing requested final report as unresolved on the lead", () => {
  const s = sandbox({
    replies: [
      {
        match: "## Group @engineering",
        text: assignmentPlan([{ member: "max", instructions: "Check release" }]),
      },
    ],
  });
  s.setup();
  const report = s.json(["ask", "@engineering", "Review release"]);
  const db = new Database(join(s.home, "friends.db"));
  try {
    const id = report.synthesis.task.id;
    db.run("DELETE FROM sessions WHERE task_id=?", [id]);
    db.run("DELETE FROM receipts WHERE task_id=?", [id]);
    db.run("DELETE FROM tasks WHERE id=?", [id]);
    const packet = s.json(["task", "2", "--handoff"]);
    expect(packet.workers[0].status).toBe(status.completed);
    expect(packet.incomplete).toBe(true);
    expect(packet.blocker).toEqual({ taskId: 1, status: "waiting" });
  } finally {
    db.close();
  }
});
