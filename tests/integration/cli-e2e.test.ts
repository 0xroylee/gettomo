import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assignmentPlan,
  bin,
  buildCli,
  COORDINATOR_REPLY,
  sandbox,
  type Run,
} from "./cli-sandbox.ts";

beforeAll(buildCli);

// Recreate the v1 layout around real CLI-generated rows in an isolated test home.
const restoreV1Layout = (home: string) => {
  const path = join(home, "friends.db");
  using db = new Database(path);
  db.exec(`PRAGMA journal_mode=DELETE;
    DROP INDEX tasks_retry;
    DROP INDEX tasks_agent;
    DROP INDEX tasks_updated;
    ALTER TABLE tasks DROP COLUMN retry_of_id;
    ALTER TABLE tasks DROP COLUMN origin;
    PRAGMA user_version=1;`);
  return path;
};

test("v1 ledger upgrades once across concurrent CLI opens, preserving public views and routing", async () => {
  const s = sandbox({ replies: [{ match: "## Group", text: COORDINATOR_REPLY }] });
  s.setup();
  const origins = ["slack", "telegram", "discord", "discord-slash", "daemon", "panel"];
  const lead = s.json([
    "ask",
    "@engineering",
    "audit login redirect",
    "--request-id",
    "panel:lead",
  ]).task;
  for (const origin of origins)
    s.json(["ask", "max", "fix login redirect", "--request-id", origin + ":entry"]);
  const args = ["ask", "max", "unique ordinary topic", "--request-id", "retry-of:1"];
  s.json(args);
  // Keep the original team lead outside the latest fifteen task IDs.
  for (let i = 0; i < 10; i++) s.json(["ask", "alex", "unrelated " + i]);
  const inspect = () => ({
    repeated: s.json(args),
    resume: s.json(["resume", String(lead.id)]),
    panel: s.json(["panel"]),
    thread: s.json(["panel", "--thread", String(lead.id)]).thread,
    tasks: s.json(["tasks"]),
  });
  const expected = inspect();
  expect(
    expected.panel.sessions.find((row: { taskId: number }) => row.taskId === lead.id)?.canCollect,
  ).toBe(true);
  const sent = s.state().messages.length;
  const path = restoreV1Layout(s.home);
  const rows = () => {
    using db = new Database(path, { readonly: true });
    return ["receipts", "sessions", "decisions"].map((table) =>
      db.query("SELECT * FROM " + table + " ORDER BY rowid").all(),
    );
  };
  const saved = rows();
  const opens = await Promise.all(Array.from({ length: 4 }, () => s.runAsync(["tasks", "--json"])));
  for (const result of opens) {
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(expected.tasks);
  }
  expect(rows()).toEqual(saved);
  expect(inspect()).toEqual(expected);
  const roster = join(s.home, "groups", "engineering.yaml");
  const group = readFileSync(roster);
  unlinkSync(roster);
  expect(s.json(["panel", "--thread", String(lead.id)]).thread).toEqual(expected.thread);
  writeFileSync(roster, group);
  expect(s.state().messages).toHaveLength(sent);
  using db = new Database(path, { readonly: true });
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  for (const origin of origins)
    expect(
      db.query("SELECT origin,retry_of_id FROM tasks WHERE request_id=?").get(origin + ":entry"),
    ).toEqual({ origin, retry_of_id: null });
  expect(
    db.query("SELECT origin,retry_of_id FROM tasks WHERE request_id='retry-of:1'").get(),
  ).toEqual({ origin: "local", retry_of_id: null });
  expect(s.json(["ask", "max", "fix login redirect", "--reuse"]).task.parentId).toBeNull();
}, 60000);

test("the CLI refuses foreign and future task database layouts without changing their bytes", () => {
  for (const schema of [
    "CREATE TABLE not_friends(value); PRAGMA user_version=1",
    "CREATE TABLE tasks(x); CREATE TABLE receipts(x); CREATE TABLE sessions(x); CREATE TABLE decisions(x); PRAGMA user_version=1",
    "CREATE TABLE tasks(x); CREATE TABLE receipts(x); CREATE TABLE sessions(x); CREATE TABLE decisions(x); PRAGMA user_version=2",
    "CREATE TABLE tasks(origin TEXT,retry_of_id INTEGER); CREATE TABLE receipts(x); CREATE TABLE sessions(x); CREATE TABLE decisions(x); PRAGMA user_version=2",
    "CREATE VIEW unrelated AS SELECT 42 AS x",
    "PRAGMA user_version=3",
  ]) {
    const s = sandbox();
    s.setup();
    const path = join(s.home, "friends.db");
    unlinkSync(path);
    {
      using db = new Database(path, { create: true });
      db.exec(schema);
    }
    const before = readFileSync(path);
    expect(s.json(["tasks"], 4).error.code).toBe("blocked");
    expect(readFileSync(path)).toEqual(before);
  }
});

test("friend avatars are editable, visible and safely rejected when invalid", () => {
  const s = sandbox();
  s.setup();
  const config = join(s.home, "friends", "max", "friend.yaml");
  const avatar = "https://cdn.example.com/max.png";
  const show = () => s.json<{ friend: { avatar?: string } }>(["show", "max"]).friend;
  const panelFriend = (...args: string[]) => {
    const result = s.run(["panel", "--json", ...args]);
    expect(result.status).toBe(0);
    const snapshot = JSON.parse(result.stdout) as {
      agents: { friends: Array<{ name: string; avatar?: string }> };
    };
    return snapshot.agents.friends.find((friend) => friend.name === "max");
  };

  expect(s.json(["set", "max", "avatar", avatar])).toEqual({
    friend: "max",
    key: "avatar",
    previous: "off",
    value: avatar,
  });
  const output = s.run(["show", "max"]);
  expect(output.status).toBe(0);
  expect(output.stdout).toContain(`  Avatar:      ${avatar}`);
  expect(show().avatar).toBe(avatar);
  expect(panelFriend("--agents")).toHaveProperty("avatar", avatar);
  expect(
    panelFriend("--update-friend", "max", "--model", "codex/gpt-6.2-sol", "--", "Updated", "Role"),
  ).toHaveProperty("avatar", avatar);
  expect(show().avatar).toBe(avatar);

  expect(s.run(["set", "max", "avatar", ":rocket:"]).status).toBe(0);
  expect(show().avatar).toBe(":rocket:");
  expect(s.run(["set", "max", "avatar", "off"]).status).toBe(0);
  expect(readFileSync(config, "utf8")).not.toMatch(/^avatar:/m);
  expect(show()).not.toHaveProperty("avatar");
  expect(panelFriend("--agents")).not.toHaveProperty("avatar");

  const secret = "avatar-test-secret";
  const invalid = `https://user:${secret}@example.com/a.png`;
  const clean = readFileSync(config);
  const rejected = s.run(["set", "max", "avatar", invalid]);
  expect(rejected.status).toBe(2);
  expect(rejected.stderr).toContain("or off");
  expect(rejected.stdout + rejected.stderr).not.toContain(secret);
  expect(readFileSync(config)).toEqual(clean);

  for (const value of [`"${invalid}"`, "off"]) {
    const damaged = Buffer.concat([clean, Buffer.from(`avatar: ${value}\n`)]);
    writeFileSync(config, damaged);
    const blocked = s.run(["set", "max", "avatar", "off"]);
    expect(blocked.status).toBe(4);
    expect(blocked.stderr).toContain("Remove the avatar key to use the default.");
    expect(blocked.stderr).not.toContain("or off");
    expect(blocked.stdout + blocked.stderr).not.toContain(secret);
    expect(readFileSync(config)).toEqual(damaged);
  }
});

test("Winkfold avatars support collision-free friend overrides and optional team style", () => {
  const s = sandbox();
  s.setup();
  const panelAgents = () =>
    s.json<{ agents: { friends: Array<{ name: string; avatar?: string }> } }>(["panel", "--agents"])
      .agents.friends;

  // Create a custom friend with a Winkfold pack and assign another friend to the same pack.
  const created = s.json<{ friend: { name: string; avatar?: string } }>([
    "create",
    "nova",
    "--preset",
    "engineer",
    "--model",
    "codex/gpt-6.2-sol",
    "--avatar",
    "winkfold:bloom",
  ]);
  expect(created.friend.avatar).toMatch(
    /^https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=bloom\/[a-z0-9-]+&format=png&size=128$/,
  );

  const maxSet = s.json<{ value: string }>(["set", "max", "avatar", "winkfold:bloom"]);
  expect(maxSet.value).toMatch(
    /^https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=bloom\/[a-z0-9-]+&format=png&size=128$/,
  );
  expect(maxSet.value).not.toBe(created.friend.avatar);

  // Pin a specific Winkfold character ID.
  const pinned = s.json<{ value: string }>(["set", "max", "avatar", "winkfold:doodles/winking"]);
  expect(pinned.value).toBe(
    "https://winkfold.akoder.xyz/api/avatar?avatar=doodles/winking&format=png&size=128",
  );

  // Reject invalid Winkfold pack or character IDs without changing config.
  const maxYaml = join(s.home, "friends", "max", "friend.yaml");
  const before = readFileSync(maxYaml);
  expect(s.run(["set", "max", "avatar", "winkfold:nope"]).status).toBe(2);
  expect(s.run(["set", "max", "avatar", "winkfold:doodles/not-real"]).status).toBe(2);
  expect(readFileSync(maxYaml)).toEqual(before);

  // Team-wide avatarStyle applies to teammates without explicit overrides (e.g. alex)
  // while preserving explicit per-friend overrides (max, nova).
  const configPath = join(s.home, "config.yaml");
  writeFileSync(configPath, "runtime: rex\navatarStyle: winkfold:blocks\n");
  const alexShow = s.run(["show", "alex"]);
  expect(alexShow.status).toBe(0);
  expect(alexShow.stdout).toMatch(
    /Avatar:\s+https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=blocks\/[a-z0-9-]+&format=png&size=128 \(winkfold:blocks\)/,
  );
  // JSON show keeps FriendConfig clean (no synthetic avatar key written to alex/friend.yaml).
  expect(s.json<{ friend: { avatar?: string } }>(["show", "alex"]).friend).not.toHaveProperty(
    "avatar",
  );
  const agents = panelAgents();
  expect(agents.find((f) => f.name === "alex")?.avatar).toMatch(
    /^https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=blocks\/[a-z0-9-]+&format=png&size=128$/,
  );
  expect(agents.find((f) => f.name === "max")?.avatar).toBe(pinned.value);
  expect(agents.find((f) => f.name === "nova")?.avatar).toBe(created.friend.avatar);
});

describe("coordinated group work", () => {
  const plan = assignmentPlan([
    { member: "qa", instructions: "Verify the fix", dependsOn: ["max"] },
    { member: "luna", instructions: "Check the copy" },
    { member: "max", instructions: "Fix the redirect" },
  ]);
  const replies = [
    { match: "## Group @team", text: plan },
    { match: "## Final report", text: "Redirect fixed and verified." },
    { match: "Fix the redirect", text: "MAX-RESULT" },
    { match: "Check the copy", text: "LUNA-RESULT" },
    { match: "Verify the fix", text: "QA-RESULT" },
  ];
  const setup = () => {
    const s = sandbox({ replies });
    s.setup();
    for (const name of ["luna", "qa"])
      s.json(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
    s.json(["group", "create", "team", "--lead", "alex", "--members", "alex,max,luna,qa"]);
    return s;
  };
  test("independent starts overlap, dependencies see only named results and the lead answers once", async () => {
    const s = setup();
    s.json(["remember", "max", "private-worker-note"]);
    const workers = ["luna", "max"];
    const holds = workers.map((n) => s.scenarioPath + ".hold-worker-" + n);
    for (const path of holds) writeFileSync(path, "");
    s.setScenario({ replies, holdWorkers: workers });
    const pending = s.runAsync(["ask", "@team", "Review login", "--json"]);
    try {
      await eventually(
        () => workers.every((n) => existsSync(s.scenarioPath + ".worker-" + n + "-ready")),
        4500,
      );
      expect(s.state().messages).toHaveLength(1);
      unlinkSync(holds[1]!);
      await eventually(
        () =>
          s
            .state()
            .messages.some(
              (m) =>
                m.prompt.includes("## Assignment from alex") && m.prompt.includes("Verify the fix"),
            ),
        4000,
      );
      expect(s.state().messages).toHaveLength(3);
    } finally {
      for (const path of holds) if (existsSync(path)) unlinkSync(path);
      await pending;
    }
    const result = await pending;
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.assignments.map((a: any) => a.member)).toEqual(["qa", "luna", "max"]);
    expect(report.synthesis.task).toMatchObject({
      kind: "synthesis",
      parentId: 1,
      agentId: report.task.agentId,
      status: "completed",
      result: "Redirect fixed and verified.",
    });
    const messages = s.state().messages;
    expect(messages).toHaveLength(5);
    const qa = messages[2]!.prompt;
    expect(qa).toContain("Verify the fix");
    expect(qa).toContain("MAX-RESULT");
    expect(qa).not.toContain("LUNA-RESULT");
    expect(qa).not.toContain("private-worker-note");
    for (const value of ["MAX-RESULT", "LUNA-RESULT", "QA-RESULT"])
      expect(messages[4]!.prompt).toContain(value);
    expect(messages[4]!.prompt).not.toContain("private-worker-note");
    expect(s.json(["resume", "1"]).synthesis.task.id).toBe(report.synthesis.task.id);
    expect(s.state().messages).toHaveLength(5);
  }, 15000);
  test("failed prerequisites block only their dependents and never generate a success report", () => {
    const s = setup();
    const assignments = [
      { member: "missing", instructions: "absent" },
      { member: "qa", instructions: "wait", dependsOn: ["missing"] },
      { member: "max", instructions: "independent" },
    ];
    s.setScenario({ replies: [{ match: "## Group @team", text: assignmentPlan(assignments) }] });
    const report = s.json(["ask", "@team", "check"], 1);
    expect(report.assignments.map((a: any) => a.outcome)).toEqual([
      "rejected",
      "blocked",
      "assigned",
    ]);
    expect(report.synthesis).toBeUndefined();
    expect(s.state().messages).toHaveLength(2);
  });
  test("headless panel keeps collection available when group workers outlive the lead", () => {
    const s = setup();
    s.json(["ask", "@team", "review", "--no-wait"]);
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE tasks SET status='completed',result=? WHERE id=1", [plan]);
    db.close();
    s.setScenario({ replies, faults: { await: "timeout" } });
    const collect = () => s.json(["panel", "--host-id", "scripted-host", "--collect", "1"]);
    expect(collect().sessions.find((x: any) => x.taskId === 1).canCollect).toBe(true);
    s.setScenario({ replies });
    collect();
    expect(s.state().messages).toHaveLength(5);
    expect(s.json(["task", "5"]).task.kind).toBe("synthesis");
  }, 12000);
  test("worker permission gates downstream tasks and a final answer cannot create more work", () => {
    const s = setup();
    s.json(["ask", "@team", "review", "--no-wait"]);
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE tasks SET status='completed',result=? WHERE id=1", [plan]);
    db.close();
    s.setScenario({ replies, faults: { await: "permission" } });
    const paused = s.json(["resume", "1"]);
    expect(paused.assignments[0].outcome).toBe("waiting");
    expect(paused.assignments[1].child.task.status).toBe("needs-attention");
    expect(s.state().messages).toHaveLength(3);
    s.setScenario({
      replies: [
        {
          match: "## Final report",
          text: assignmentPlan([{ member: "max", instructions: "recursive" }]),
        },
        ...replies,
      ],
    });
    const done = s.json(["resume", "1"]);
    expect(done.synthesis.task.status).toBe("completed");
    expect(s.json(["resume", String(done.synthesis.task.id)]).assignments).toEqual([]);
    expect(s.state().messages).toHaveLength(5);
  });
  test("an unconfirmed synthesis is never automatically resent", () => {
    const s = setup();
    s.setScenario({ replies, faults: { send: "uncertain-after" } });
    const report = s.json(["ask", "@team", "review"], 5);
    expect(report.synthesis.task.status).toBe("uncertain");
    s.setScenario({ replies });
    expect(s.run(["resume", "1"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(5);
  });
  const pendingChain = () => {
    const s = setup();
    const chain = assignmentPlan([
      { member: "max", instructions: "original" },
      { member: "qa", instructions: "dependent", dependsOn: ["max"] },
    ]);
    s.setScenario({ replies: [{ match: "## Group @team", text: chain }] });
    s.json(["ask", "@team", "chain", "--no-wait"]);
    return s;
  };
  test("synthesis recovers a delivered receipt without a second follow-up", () => {
    const s = setup();
    const final = s.json(["ask", "@team", "review"]).synthesis.task;
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE tasks SET status='dispatching',result=NULL WHERE id=?", [final.id]);
    db.close();
    const resumed = s.json(["resume", "1"]);
    expect(resumed.synthesis.task.result).toBe("Redirect fixed and verified.");
    expect(s.state().messages).toHaveLength(5);
    expect(s.json(["task", String(final.id)]).receipt.attempts).toBe(1);
  });
  test("a blocked dependent preserves the prerequisite's uncertain delivery code", () => {
    const s = pendingChain();
    s.setScenario({ faults: { start: "uncertain-before" } });
    const r = s.json(["resume", "1"], 5);
    expect(r.assignments[1].outcome).toBe("blocked");
    expect(s.state().messages).toHaveLength(1);
  });
  test("a manually repaired assignment cannot forward another session's snapshot", () => {
    const s = pendingChain();
    s.setScenario({ faults: { start: "uncertain-before" } });
    s.run(["resume", "1"]);
    s.setScenario({ sessions: [{ id: "manual", lastMessage: "UNRELATED PRIVATE RESULT" }] });
    s.json(["link", "2", "--agent", "manual"]);
    expect(s.json(["resume", "2"]).task.result).toBe("UNRELATED PRIVATE RESULT");
    expect(s.run(["resume", "1"]).status).toBe(4);
    expect(s.state().messages).toHaveLength(1);
  });
  test("removing a prerequisite before resume stops downstream sharing", () => {
    const s = pendingChain();
    const db = new Database(join(s.home, "friends.db"));
    const chain = assignmentPlan([
      { member: "max", instructions: "original" },
      { member: "qa", instructions: "dependent", dependsOn: ["max"] },
    ]);
    db.run("UPDATE tasks SET status='completed',result=? WHERE id=1", [chain]);
    db.close();
    s.setScenario({ faults: { await: "permission" } });
    s.json(["resume", "1"]);
    const path = join(s.home, "groups", "team.yaml");
    const before = readFileSync(path, "utf8");
    writeFileSync(path, before.replace(/\n\s*- max/, ""));
    s.setScenario({ replies });
    expect(s.run(["resume", "1"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(2);
    writeFileSync(path, before);
    expect(s.json(["resume", "1"]).synthesis.task.status).toBe("completed");
    expect(s.state().messages).toHaveLength(4);
  });
  test("invalid dependency graphs fail before dispatch", () => {
    const s = setup();
    for (const assignments of [
      [{ member: "max", instructions: "x", dependsOn: ["missing"] }],
      [
        { member: "max", instructions: "x", dependsOn: ["luna"] },
        { member: "luna", instructions: "y", dependsOn: ["max"] },
      ],
      [{ member: "max", instructions: "x", dependsOn: "luna" }],
      [{ member: "max", instructions: "x", dependsOn: ["max"] }],
    ]) {
      s.setScenario({ replies: [{ match: "## Group @team", text: assignmentPlan(assignments) }] });
      const result = s.json(["ask", "@team", "broken graph"]);
      expect(result.assignmentProblem).toBeTruthy();
      expect(result.assignments).toEqual([]);
    }
    expect(s.state().messages).toHaveLength(4);
  });
  test("a permission pause survives restart and racing resumes cannot repeat synthesis", async () => {
    const s = setup();
    s.json(["ask", "@team", "Review login", "--no-wait"]);
    s.setScenario({ replies, faults: { await: "permission" } });
    expect(s.json(["resume", "1"]).task.status).toBe("needs-attention");
    s.setScenario({ replies, delayMs: 120 });
    await Promise.all([1, 2].map(() => s.runAsync(["resume", "1"])));
    const report = s.json(["resume", "1"]);
    expect(report.synthesis.task.status).toBe("completed");
    expect(s.state().messages).toHaveLength(5);
    expect(s.json(["task", String(report.synthesis.task.id)]).receipt.attempts).toBe(1);
  }, 15000);
});

describe("gettomo e2e (scripted runtime)", () => {
  test("routing advice ranks ready sessions, refuses weak, tied or busy matches and falls back to expertise", () => {
    const s = sandbox();
    s.setup();
    s.json([
      "create",
      "sam",
      "--preset",
      "engineer",
      "--model",
      "codex/gpt-6.2-sol",
      "--description",
      "invoice billing accounting",
    ]);
    const first = s.json(["ask", "max", "private-note login redirect timeout"]);
    const suggest = (...args: string[]) => s.json(["suggest", ...args]);
    const result = suggest("login redirect");
    expect(result).toMatchObject({ decision: "session", friend: "max", taskId: first.task.id });
    for (const secret of ["private-note", first.task.agentId, s.dir])
      expect(JSON.stringify(result)).not.toContain(secret);
    expect(suggest("plan the release")).toMatchObject({ decision: "friend", friend: "alex" });
    expect(suggest("refactor the code").decision).toBe("ambiguous");
    expect(suggest("@engineering", "refactor the code")).toMatchObject({
      decision: "friend",
      friend: "max",
    });
    expect(suggest("redirect").decision).toBe("ambiguous");
    expect(suggest("invoices billing accounting")).toMatchObject({
      decision: "friend",
      friend: "sam",
      taskId: null,
    });
    expect(suggest("@engineering", "billing accounting").decision).toBe("none");
    expect(suggest("unrelated topic").decision).toBe("none");
    s.setScenario({ sessions: [{ id: first.task.agentId, status: "running" }] });
    const busy = suggest("login redirect");
    expect(busy.decision).toBe("blocked");
    expect(busy.reason).toContain("running");
    s.setScenario({});
    s.json(["ask", "max", "login redirect failure"]);
    expect(suggest("login redirect").decision).toBe("ambiguous");
    expect(s.state().messages).toHaveLength(2);
  }, 15000);
  test("routing advice includes group sessions but refuses mismatched links and excludes other directories", () => {
    const s = sandbox();
    s.setup();
    const { task } = s.json(["ask", "@engineering", "search indexing"]);
    expect(s.json(["suggest", "search indexing"])).toMatchObject({
      decision: "session",
      taskId: task.id,
      friend: "alex",
    });
    s.setScenario({ sessions: [{ id: task.agentId, cwd: "/elsewhere" }] });
    expect(s.json(["suggest", "search indexing"]).decision).toBe("none");
    s.setScenario({});
    const other = s.json(["ask", "alex", "different session"]);
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE sessions SET task_id=? WHERE agent_id=?", [other.task.id, task.agentId]);
    db.close();
    const mismatch = s.json(["suggest", "search indexing"]);
    expect(mismatch.decision).toBe("blocked");
    expect(mismatch.reason).toContain("session link");
    expect(s.state().messages).toHaveLength(2);
  }, 10000);
  test("daily briefing includes open work across days and recent outcomes without private content", () => {
    const s = sandbox();
    s.setup();
    const old = s.json(["ask", "max", "old secret"]);
    s.json(["ask", "max", "new secret"]);
    s.json(["ask", "alex", "waiting secret", "--no-wait"]);
    s.setScenario({ faults: { await: "error" } });
    s.run(["ask", "max", "failed secret"]);
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE tasks SET updated_at='2000-01-01T00:00:00.000Z' WHERE id IN (1,3)");
    db.close();
    const data = s.json(["briefing"]);
    expect(data.completed.map((t: any) => t.id)).toEqual([2]);
    expect(data.open.map((t: any) => t.id)).toEqual([3]);
    expect(data.failed.map((t: any) => t.id)).toEqual([4]);
    for (const secret of ["secret", old.task.agentId, s.dir])
      expect(JSON.stringify(data)).not.toContain(secret);
    expect(s.state().messages).toHaveLength(4);
  }, 12000);
  test("headless panel scopes work by host and workspace, deduplicates requests and redacts output", () => {
    const s = sandbox();
    s.setup();
    const panel = (...args: string[]) => {
      const result = s.run(["panel", "--json", "--host-id", "scripted-host", ...args]);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(panel().targets.map((t: any) => t.name)).toContain("@engineering");
    expect(
      s.run(["panel", "--json", "--host-id", "other", "--request-id", "a", "max", "do not send"])
        .status,
    ).not.toBe(0);
    const ask = ["--request-id", "sample", "--", "max", "--home private-prompt"];
    const first = panel(...ask);
    expect(first.receipt.id).toBe(1);
    expect(panel(...ask).receipt.id).toBe(1);
    expect(first.sessions[0].canCollect).toBe(true);
    const id = first.sessions[0].agentId;
    s.setScenario({ sessions: [{ id, cwd: "/elsewhere" }] });
    expect(panel().sessions).toHaveLength(0);
    expect(
      s.run(["panel", "--json", "--host-id", "scripted-host", "--collect", "1"]).status,
    ).not.toBe(0);
    s.setScenario({});
    const finish = panel("--collect", "1");
    expect(finish.receipt.status).toBe("completed");
    expect(JSON.stringify(finish)).not.toContain("private-prompt");
    expect(s.state().messages).toHaveLength(1);
  }, 15000);
  test("panel works without --host-id, rejects mismatched --host-id, and manages profiles on uninitialized home without leaks", () => {
    const s = sandbox();
    const panel = (...args: string[]) => {
      const result = s.run(["panel", "--json", ...args]);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    // Fresh uninitialized GETTOMO_HOME: list and --agents succeed without running `init`.
    expect(panel()).toEqual({ targets: [], sessions: [], receipt: null });

    const mismatch = s.run(["panel", "--json", "--host-id", "other-host"]);
    expect(mismatch.status).toBe(5);
    expect(JSON.parse(mismatch.stdout).error).toEqual({
      code: "conflict",
      message: "Paseo host mismatch.",
    });

    const emptyAgents = panel("--agents");
    expect(emptyAgents.agents.friends).toEqual([]);
    expect(emptyAgents.agents.groups).toEqual([]);
    expect(emptyAgents.agents.models.length).toBeGreaterThan(0);

    // Create a friend with --preset, and a custom friend with flag-like positional values after `--`.
    const createdLead = panel(
      "--create-friend",
      "alex",
      "--model",
      "claude/claude-opus-5-5",
      "--preset",
      "manager",
      "--",
      "Leads engineering",
      "",
    );
    const createdWorker = panel(
      "--create-friend",
      "nova",
      "--model",
      "codex/gpt-6.2-sol",
      "--",
      "--home not-a-flag",
      "--runtime not-a-flag",
    );
    expect(createdLead.agents.friends.find((f: any) => f.name === "alex")).toMatchObject({
      name: "alex",
      preset: "manager",
      model: "claude/claude-opus-5-5",
      description: "Leads engineering",
      readable: true,
    });
    expect(createdWorker.agents.friends.find((f: any) => f.name === "nova")).toMatchObject({
      name: "nova",
      preset: "custom",
      model: "codex/gpt-6.2-sol",
      description: "--home not-a-flag",
      role: "--runtime not-a-flag\n",
      readable: true,
    });

    // --create-friend never overwrites an existing friend.
    const duplicateCreate = s.run([
      "panel",
      "--json",
      "--create-friend",
      "nova",
      "--model",
      "claude/claude-sonnet-5-5",
      "--",
      "Overwrite attempt",
      "Overwrite role",
    ]);
    expect(duplicateCreate.status).toBe(5);
    expect(JSON.parse(duplicateCreate.stdout).error.code).toBe("conflict");
    expect(duplicateCreate.stdout + duplicateCreate.stderr).not.toContain(s.home);

    // --update-friend rejects unknown friends and rejects --preset.
    const missingUpdate = s.run([
      "panel",
      "--json",
      "--update-friend",
      "ghost",
      "--model",
      "claude/claude-sonnet-5-5",
      "--",
      "desc",
      "role",
    ]);
    expect(missingUpdate.status).toBe(3);
    expect(JSON.parse(missingUpdate.stdout).error.code).toBe("not-found");
    expect(
      s.run([
        "panel",
        "--json",
        "--update-friend",
        "nova",
        "--model",
        "claude/claude-sonnet-5-5",
        "--preset",
        "engineer",
        "--",
        "desc",
        "role",
      ]).status,
    ).toBe(2);

    // Update existing friend model, description and role.
    const updatedWorker = panel(
      "--update-friend",
      "nova",
      "--model",
      "claude/claude-sonnet-5-5",
      "--",
      "Updated description",
      "Updated role instructions",
    );
    expect(updatedWorker.agents.friends.find((f: any) => f.name === "nova")).toMatchObject({
      name: "nova",
      model: "claude/claude-sonnet-5-5",
      description: "Updated description",
      role: "Updated role instructions\n",
      readable: true,
    });

    // Create a group via panel.
    const grouped = panel("--create-group", "core", "--lead", "alex", "--", "alex,nova");
    expect(grouped.agents.groups).toEqual([
      { name: "core", lead: "alex", members: ["alex", "nova"], readable: true },
    ]);
    expect(grouped.targets.map((t: any) => t.name)).toContain("@core");

    // Memory entries and filesystem paths never leak through panel responses or errors.
    expect(s.run(["remember", "nova", "PANEL-MEMORY-SECRET"]).status).toBe(0);
    const afterMemory = panel("--agents");
    const rawAgents = JSON.stringify(afterMemory);
    expect(rawAgents).not.toContain("PANEL-MEMORY-SECRET");
    expect(rawAgents).not.toContain(s.home);
    expect(rawAgents).not.toContain("MEMORY.md");
    expect(rawAgents).not.toContain("friend.yaml");

    writeFileSync(join(s.home, "friends", "nova", "friend.yaml"), ":\n  bad: [\n");
    const unreadable = s.json(["panel", "--agents"]);
    expect(unreadable.agents.friends.find((f: any) => f.name === "nova")).toEqual({
      name: "nova",
      preset: "custom",
      model: "",
      description: "",
      role: "",
      readable: false,
    });
    const failedUpdate = s.run([
      "panel",
      "--json",
      "--update-friend",
      "nova",
      "--model",
      "codex/gpt-6.2-sol",
      "--",
      "desc",
      "role",
    ]);
    expect(failedUpdate.status).toBe(4);
    expect(failedUpdate.stdout + failedUpdate.stderr).not.toContain(s.home);

    // Damaged projects.db inside a Git checkout fails with exit 4 (blocked) and leaks no database path.
    expect(spawnSync("git", ["init", "-q"], { cwd: s.dir }).status).toBe(0);
    writeFileSync(join(s.home, "projects.db"), "corrupt notes db", { mode: 0o600 });
    const damagedNotes = s.run([
      "panel",
      "--json",
      "--request-id",
      "notes-check",
      "--",
      "alex",
      "hello",
    ]);
    expect(damagedNotes.status).toBe(4);
    expect(JSON.parse(damagedNotes.stdout).error.code).toBe("blocked");
    expect(damagedNotes.stdout + damagedNotes.stderr).not.toContain(s.home);
  }, 15000);
  test("panel --thread reads group turns, workers and synthesis without sending messages or leaking secrets", () => {
    const replies = [
      {
        match: "## Group @team",
        text: [
          "Delegating to max and luna.",
          "```friends-assignments",
          JSON.stringify({
            synthesize: true,
            assignments: [
              { member: "max", instructions: "Inspect backend API" },
              { member: "luna", instructions: "Inspect frontend UI" },
            ],
          }),
          "```",
          "Waiting on results.",
        ].join("\n"),
      },
      { match: "Inspect backend API", text: "MAX-THREAD-REPLY" },
      { match: "Inspect frontend UI", text: "LUNA-THREAD-REPLY" },
      { match: "## Final report", text: "SYNTHESIS-THREAD-REPLY" },
      { match: "Secret unrelated", text: "UNRELATED-CONVO-SECRET" },
    ];
    const s = sandbox({ replies });
    s.run(["init"]);
    s.run(["create", "alex", "--preset", "manager", "--model", "claude/claude-opus-5-5"]);
    s.run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
    s.run(["create", "luna", "--preset", "engineer", "--model", "claude/claude-sonnet-5-5"]);
    s.run(["group", "create", "team", "--lead", "alex", "--members", "alex,max,luna"]);
    expect(s.run(["remember", "max", "THREAD-MEMORY-SECRET"]).status).toBe(0);

    const askReport = s.json(["ask", "@team", "Audit auth flow"]);
    expect(askReport.synthesis.task.status).toBe("completed");
    const resumed = s.json(["resume", String(askReport.task.id)]);
    expect(resumed.task).toEqual(askReport.task);
    expect(resumed.assignments.map((a: any) => a.child.task)).toEqual(
      askReport.assignments.map((a: any) => a.child.task),
    );
    const unrelated = s.json(["ask", "max", "Secret unrelated"]);
    expect(unrelated.task.status).toBe("completed");
    const sentBeforeThread = s.state().messages.length;
    expect(sentBeforeThread).toBe(5);

    // Default panel list snapshot omits prompt and reply text.
    const snapshot = s.json(["panel"]);
    const rawSnapshot = JSON.stringify(snapshot);
    expect(rawSnapshot).not.toContain("Audit auth flow");
    expect(rawSnapshot).not.toContain("MAX-THREAD-REPLY");
    expect(rawSnapshot).not.toContain("SYNTHESIS-THREAD-REPLY");
    expect(rawSnapshot).not.toContain("THREAD-MEMORY-SECRET");

    // --thread returns lead prompt, prose before/after fence, worker instructions + replies, and synthesis without sending messages.
    const view = s.json(["panel", "--thread", "1"]);
    expect(s.state().messages).toHaveLength(sentBeforeThread);
    expect(view.thread.rootId).toBe(1);
    expect(view.thread.target).toBe("@team");
    expect(view.thread.turns).toHaveLength(1);
    const turn = view.thread.turns[0];
    expect(turn.prompt).toBe(askReport.task.prompt);
    expect(turn.reply).toBe("Delegating to max and luna.\n\nWaiting on results.");
    expect(turn.workers).toHaveLength(2);
    expect(turn.workers[0]).toMatchObject({
      ordinal: 1,
      member: "max",
      instructions: "Inspect backend API",
      status: "completed",
      reply: "MAX-THREAD-REPLY",
    });
    expect(turn.workers[1]).toMatchObject({
      ordinal: 2,
      member: "luna",
      instructions: "Inspect frontend UI",
      status: "completed",
      reply: "LUNA-THREAD-REPLY",
    });
    expect(turn.synthesis).toMatchObject({
      friend: "alex",
      status: "completed",
      reply: "SYNTHESIS-THREAD-REPLY",
    });
    const rawThread = JSON.stringify(view);
    expect(rawThread).not.toContain("THREAD-MEMORY-SECRET");
    expect(rawThread).not.toContain("UNRELATED-CONVO-SECRET");
    expect(rawThread).not.toContain(s.home);

    // Stricter workspace visibility: if ANY live session of the conversation lives in another cwd, refuse --thread.
    const leadId = turn.agentId;
    const worker1Id = turn.workers[0].agentId;
    const worker2Id = turn.workers[1].agentId;
    s.setScenario({
      replies,
      sessions: [
        { id: leadId, cwd: "/elsewhere" },
        { id: worker1Id, cwd: s.dir },
        { id: worker2Id, cwd: s.dir },
      ],
    });
    const partialElsewhere = s.run(["panel", "--json", "--thread", "1"]);
    expect(partialElsewhere.status).toBe(5);
    expect(JSON.parse(partialElsewhere.stdout).error.code).toBe("conflict");

    s.setScenario({
      replies,
      sessions: [
        { id: leadId, cwd: "/elsewhere" },
        { id: worker1Id, cwd: "/elsewhere" },
        { id: worker2Id, cwd: "/elsewhere" },
      ],
    });
    const wrongCwd = s.run(["panel", "--json", "--thread", "1"]);
    expect(wrongCwd.status).toBe(5);
    expect(JSON.parse(wrongCwd.stdout).error.code).toBe("conflict");

    // Refused when the active runtime host differs from the conversation host.
    s.setScenario({ replies, host: "other-host" });
    const wrongHost = s.run(["panel", "--json", "--thread", "1"]);
    expect(wrongHost.status).toBe(5);
    expect(JSON.parse(wrongHost.stdout).error.code).toBe("conflict");
    expect(s.state().messages).toHaveLength(sentBeforeThread);

    // Arbitrary runtime/option inputs are sanitized by allowlist and never echoed back.
    const badRuntime = s.run(["panel", "--json"], { GETTOMO_RUNTIME: "secret-bad-runtime" });
    expect(badRuntime.status).toBe(2);
    expect(JSON.parse(badRuntime.stdout).error.message).toBe("Unknown runtime selection.");
    expect(badRuntime.stdout + badRuntime.stderr).not.toContain("secret-bad-runtime");
    const badFlag = s.run(["panel", "--json", "--unknown-secret-flag"]);
    expect(badFlag.status).toBe(2);
    expect(JSON.parse(badFlag.stdout).error.message).toBe("Invalid panel arguments.");
    expect(badFlag.stdout + badFlag.stderr).not.toContain("unknown-secret-flag");

    // Cross-turn reclaimed delegated child in the same conversation stays readable, and >64 planned ordinals fail with blocked.
    s.setScenario({ replies });
    const followup = s.json(["resume", "1", "follow up on the review"]);
    const dbReclaim = new Database(join(s.home, "friends.db"));
    try {
      dbReclaim.run(
        "INSERT INTO decisions(task_id,ordinal,coordinator,member,instructions,outcome,reason,child_task_id,created_at) VALUES(?,1,'alex','max','reclaimed task','assigned',NULL,?,?)",
        [followup.task.id, turn.workers[0].taskId, "2026-01-01T00:00:00.000Z"],
      );
    } finally {
      dbReclaim.close();
    }
    const reclaimedView = s.json(["panel", "--thread", "1"]);
    expect(reclaimedView.thread.turns).toHaveLength(2);
    expect(reclaimedView.thread.turns[1].workers[0].taskId).toBe(turn.workers[0].taskId);

    const overPlanned = assignmentPlan(
      Array.from({ length: 65 }, (_, i) => ({ member: "max", instructions: `step-${i}` })),
    );
    const dbPlanned = new Database(join(s.home, "friends.db"));
    const savedFollowupResult = followup.task.result;
    try {
      dbPlanned.run("UPDATE tasks SET result=? WHERE id=?", [overPlanned, followup.task.id]);
    } finally {
      dbPlanned.close();
    }
    const tooManyPlanned = s.run(["panel", "--json", "--thread", "1"]);
    expect(tooManyPlanned.status).toBe(4);
    expect(JSON.parse(tooManyPlanned.stdout).error.code).toBe("blocked");
    const dbRestore = new Database(join(s.home, "friends.db"));
    try {
      dbRestore.run("UPDATE tasks SET result=? WHERE id=?", [
        savedFollowupResult,
        followup.task.id,
      ]);
    } finally {
      dbRestore.close();
    }

    // Tampered cross-conversation decision.child_task_id fails with exit status 4 (blocked) and leaks nothing.
    const db = new Database(join(s.home, "friends.db"));
    try {
      db.run("UPDATE decisions SET child_task_id=? WHERE task_id=1 AND ordinal=1", [
        unrelated.task.id,
      ]);
    } finally {
      db.close();
    }
    const crossConvo = s.run(["panel", "--json", "--thread", "1"]);
    expect(crossConvo.status).toBe(4);
    expect(JSON.parse(crossConvo.stdout).error.code).toBe("blocked");
    expect(crossConvo.stdout + crossConvo.stderr).not.toContain("UNRELATED-CONVO-SECRET");

    // Invalid decision ordinal and damaged ledger rows fail with exit status 4 (blocked) without hanging.
    const db2 = new Database(join(s.home, "friends.db"));
    try {
      db2.run(
        "UPDATE decisions SET child_task_id=?, ordinal=999999999 WHERE task_id=1 AND ordinal=1",
        [turn.workers[0].taskId],
      );
    } finally {
      db2.close();
    }
    const hugeOrdinal = s.run(["panel", "--json", "--thread", "1"]);
    expect(hugeOrdinal.status).toBe(4);
    expect(JSON.parse(hugeOrdinal.stdout).error.code).toBe("blocked");

    const db3 = new Database(join(s.home, "friends.db"));
    try {
      db3.run("UPDATE decisions SET ordinal=1 WHERE task_id=1 AND ordinal=999999999");
      db3.run("UPDATE tasks SET status='corrupt' WHERE id=2");
    } finally {
      db3.close();
    }
    const damaged = s.run(["panel", "--json", "--thread", "1"]);
    expect(damaged.status).toBe(4);
    expect(JSON.parse(damaged.stdout).error.code).toBe("blocked");
    expect(damaged.stdout + damaged.stderr).not.toContain(s.home);
  }, 15000);

  test("a resumed group collects its acknowledged child after a crash without assigning twice", () => {
    const s = sandbox({ replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }] });
    s.setup();
    s.json(["ask", "@engineering", "review"]);
    const db = new Database(join(s.home, "friends.db"));
    db.exec(
      "DELETE FROM sessions WHERE task_id=2; UPDATE tasks SET status='dispatching',result=NULL WHERE id=2",
    );
    db.close();
    const turn = s.json(["resume", "1"]);
    expect(turn.assignments[0].child.task.status).toBe("completed");
    expect(s.state().messages).toHaveLength(2);
    expect(s.json(["sessions"])).toHaveLength(2);
  });

  test("collection never assigns a later client's result to an earlier group turn", () => {
    const s = sandbox();
    s.setup();
    const group = s.json(["ask", "@engineering", "audit checkout", "--no-wait"]).task;
    const db = new Database(s.scenarioPath + ".state.db");
    db.run("INSERT INTO messages (agent_id,message_id,prompt,created_at) VALUES(?,?,?,?)", [
      group.agentId,
      "other-client",
      "unrelated",
      new Date().toISOString(),
    ]);
    db.run("UPDATE agents SET last_message=? WHERE id=?", [COORDINATOR_REPLY, group.agentId]);
    db.close();
    expect(s.run(["resume", "1"]).status).toBe(5);
    expect(s.json(["task", "1"]).task).toMatchObject({ result: null, status: "running" });
    expect(s.state().agents).toHaveLength(1);
    expect(s.state().messages).toHaveLength(2);
  });
  test("a follow-up cannot consume a missing or different message ID after restart", () => {
    const s = sandbox();
    s.setup();
    s.json(["ask", "max", "first"]);
    s.json(["resume", "1", "second", "--no-wait"]);
    const db = new Database(s.scenarioPath + ".state.db");
    const actual = s.json(["task", "2"]).receipt.messageId;
    for (const bad of [null, "not-mine"]) {
      db.run("UPDATE messages SET message_id=? WHERE seq=2", [bad]);
      expect(s.run(["resume", "2"]).status).toBe(5);
      expect(s.json(["task", "2"]).task.result).toBeNull();
    }
    db.run("UPDATE messages SET message_id=? WHERE seq=2", [actual]);
    db.close();
    expect(s.json(["resume", "2"]).task.result).toContain("second");
    expect(s.state().messages).toHaveLength(2);
  });
  test("ask --reuse starts on a miss and reuses one strong match with a pinned retry", () => {
    const s = sandbox();
    s.setup();
    const a = s.json(["ask", "max", "login redirect issue", "--reuse", "--request-id", "first"]);
    const args = ["ask", "max", "investigate login redirect", "--reuse", "--request-id", "second"];
    const b = s.json(args);
    expect(b.task).toMatchObject({
      agentId: a.task.agentId,
      parentId: a.task.id,
      kind: "followup",
    });
    expect(s.json(["ask", "max", "billing invoice", "--reuse"]).task.kind).toBe("direct");
    s.json(["ask", "max", "login redirect issue"]);
    expect(s.json(args).task.id).toBe(b.task.id);
    expect(s.run(["ask", "max", "login redirect", "--reuse"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(4);
    expect(s.state().agents).toHaveLength(3);
  });
  test("group reuse keeps the lead, excludes personal and adapter sessions and refuses busy matches", () => {
    const s = sandbox();
    s.setup();
    s.json(["ask", "alex", "login redirect"]);
    for (const requestId of [
      "slack:workspace:event",
      "telegram:bot:1",
      "discord:bot:1",
      "discord-slash:2003",
      "daemon:tok:1",
    ]) {
      s.json(["ask", "@engineering", "login redirect", "--request-id", requestId]);
    }
    const panelOut = s.json(["panel", "--request-id", "p1", "@engineering", "login redirect"]);
    expect(panelOut.receipt.id).toBe(7);
    s.json(["resume", "7"]);
    const a = s.json(["ask", "@engineering", "login redirect", "--reuse"]);
    expect(a.task).toMatchObject({ kind: "group", friend: "alex", id: 8 });
    const b = s.json(["ask", "@engineering", "fix login redirect", "--reuse"]);
    expect(b.task).toMatchObject({
      agentId: a.task.agentId,
      parentId: 8,
      friend: "alex",
      target: "@engineering",
    });
    s.setScenario({ sessions: [{ id: a.task.agentId, status: "running" }] });
    expect(s.run(["ask", "@engineering", "login redirect", "--reuse"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(9);
  });
  test("reuse rejects external drift and never redirects a failed retry", () => {
    const s = sandbox();
    s.setup();
    const original = s.json(["ask", "max", "investigate checkout failure"]).task;
    const db = new Database(s.scenarioPath + ".state.db");
    db.run("INSERT INTO messages(agent_id,message_id,prompt,created_at) VALUES(?,?,?,?)", [
      original.agentId,
      "outside",
      "new topic",
      new Date().toISOString(),
    ]);
    db.close();
    const args = ["ask", "max", "checkout failure", "--reuse", "--request-id", "drift"];
    expect(s.run(args).status).toBe(5);
    s.json(["ask", "max", "checkout failure"]);
    expect(s.run(args).status).toBe(5);
    expect(s.state().messages).toHaveLength(3);
    expect(s.json(["task", "2"]).task.agentId).toBe(original.agentId);
  });
  test("reuse requires two topic words and the current model", () => {
    const s = sandbox();
    s.setup();
    s.json(["ask", "max", "checkout redirect"]);
    expect(s.run(["ask", "max", "checkout", "--reuse"]).status).toBe(5);
    s.json(["set", "max", "model", "claude/claude-opus-5-5"]);
    const fresh = s.json(["ask", "max", "checkout redirect", "--reuse"]).task;
    expect(fresh.kind).toBe("direct");
    expect(s.state().agents).toHaveLength(2);
    expect(s.run(["ask", "max", "checkout redirect", "--reuse"]).stdout).toContain(
      "Reused the session from task #2",
    );
    expect(s.state().agents).toHaveLength(2);
  });
  test("reuse cannot reclaim a request observed in flight when it fails during host validation", async () => {
    const s = sandbox();
    s.setup();
    s.json(["ask", "max", "checkout redirect"]);
    const args = ["ask", "max", "checkout redirect", "--reuse", "--request-id", "race"];
    s.setScenario({ faults: { send: "busy" } });
    expect(s.run(args).status).toBe(5);
    const db = new Database(join(s.home, "friends.db"));
    const gate = s.scenarioPath + ".hold-host";
    try {
      db.exec(
        "PRAGMA busy_timeout=3000; UPDATE receipts SET status='sending' WHERE task_id=2; UPDATE tasks SET status='dispatching' WHERE id=2",
      );
      s.setScenario({ holdHost: true });
      writeFileSync(gate, "");
      const retry = s.runAsync(args);
      await eventually(() => existsSync(s.scenarioPath + ".host-ready"), 4000);
      db.exec(
        "UPDATE receipts SET status='failed' WHERE task_id=2; UPDATE tasks SET status='failed' WHERE id=2",
      );
      unlinkSync(gate);
      expect((await retry).status).toBe(5);
      expect(s.state().messages).toHaveLength(1);
    } finally {
      if (existsSync(gate)) unlinkSync(gate);
      db.close();
    }
  }, 12000);
  test("unsupported manual links never change receipts or block the original session", () => {
    const s = sandbox();
    s.setup();
    const orig = s.json(["ask", "alex", "first"]);
    s.setScenario({ faults: { start: "unavailable" } });
    expect(s.run(["ask", "alex", "second"]).status).toBe(6);
    expect(s.run(["ask", "@engineering", "third"]).status).toBe(6);
    s.setScenario({ sessions: [{ id: "untracked", lastMessage: COORDINATOR_REPLY }] });
    for (const [id, agent] of [
      ["2", orig.task.agentId],
      ["3", "untracked"],
    ]) {
      expect(s.run(["link", id, "--agent", agent]).status).toBe(5);
      expect(s.json(["task", id]).receipt.status).toBe("failed");
    }
    expect(s.json(["resume", "1", "continue"]).task.status).toBe("completed");
  });
  test("competing manual repairs cannot both take the same session", async () => {
    const s = sandbox();
    s.setup();
    s.setScenario({ faults: { start: "unavailable" } });
    for (const name of ["first", "second"]) expect(s.run(["ask", "max", name]).status).toBe(6);
    const sessions = [{ id: "shared", lastMessage: "recovered" }];
    const gate = s.scenarioPath + ".hold-host";
    s.setScenario({ sessions, holdHost: true });
    writeFileSync(gate, "");
    const delayed = s.runAsync(["link", "2", "--agent", "shared"]);
    try {
      await eventually(() => existsSync(s.scenarioPath + ".host-ready"), 4000);
      s.setScenario({ sessions });
      s.json(["link", "1", "--agent", "shared"]);
      expect(s.json(["resume", "1"]).task.result).toBe("recovered");
    } finally {
      unlinkSync(gate);
    }
    expect((await delayed).status).toBe(5);
    expect(s.json(["task", "2"]).receipt.status).toBe("failed");
    expect(s.json(["resume", "1", "continue"]).task.status).toBe("completed");
  }, 12000);
  test("the demo commands: two models, delegated work, tasks, sessions, resume", () => {
    const s = sandbox({ replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }] });
    expect(s.run(["init"]).stdout).toContain("Initialized.");
    const models = s.run(["models"]);
    expect(models.status).toBe(0);
    expect(models.stdout).toContain("claude/claude-opus-5-5");
    expect(models.stdout).toContain("codex/gpt-6.2-sol");
    expect(models.stdout).not.toContain("copilot");
    s.setup();

    const asked = s.run(["ask", "@engineering", "Investigate the login issue"]);
    expect(asked.status).toBe(0);
    expect(asked.stdout).toContain("Task #1 → alex (@engineering lead): completed");
    expect(asked.stdout).toContain("Task #2 → max: completed");

    const tasks = s.json<Array<any>>(["tasks"]);
    expect(
      tasks.map((t) => [t.task.id, t.task.kind, t.task.friend, t.task.status, t.task.parentId]),
    ).toEqual([
      [1, "group", "alex", "completed", null],
      [2, "delegated", "max", "completed", 1],
    ]);
    const sessions = s.json<Array<any>>(["sessions"]);
    expect(sessions.map((x) => [x.friend, x.model])).toEqual([
      ["alex", "claude/claude-opus-5-5"],
      ["max", "codex/gpt-6.2-sol"],
    ]);
    expect(s.state().agents.map((a) => a.model)).toEqual([
      "claude/claude-opus-5-5",
      "codex/gpt-6.2-sol",
    ]);

    // Resume after the previous processes exited: same agents, no duplicate dispatch.
    const resumed = s.run(["resume", "1"]);
    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toContain("already delivered");
    expect(s.state().agents).toHaveLength(2);
    expect(s.json<Array<any>>(["tasks"])).toHaveLength(2);

    // A follow-up on main task #1 continues alex's original session.
    const followUp = s.json(["resume", "1", "Summarize what max found"]);
    expect(followUp.task).toMatchObject({
      id: 3,
      kind: "followup",
      parentId: 1,
      agentId: sessions[0].agentId,
    });
    const { agents, messages } = s.state();
    expect(agents).toHaveLength(2);
    expect(messages.filter((m) => m.agent_id === sessions[0].agentId).at(-1)?.prompt).toBe(
      "Summarize what max found",
    );

    const direct = s.json(["ask", "max", "Run the unit tests"]);
    expect(direct.task).toMatchObject({ kind: "direct", friend: "max", status: "completed" });
    expect(direct.task.result).toBe("Done: Run the unit tests");
  });

  test("memory stays private: lead notes stay out of group dispatch and never reach a worker", () => {
    const s = sandbox({ replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }] });
    s.setup();
    expect(s.run(["remember", "alex", "Manager-only note: ORCHID-7"]).status).toBe(0);
    expect(s.run(["remember", "max", "Worker note: COBALT-3"]).status).toBe(0);
    expect(s.json(["memory", "alex"]).entries).toEqual([expect.stringContaining("ORCHID-7")]);
    expect(s.json(["memory", "max"]).entries).toEqual([expect.stringContaining("COBALT-3")]);
    expect(s.run(["ask", "@engineering", "Investigate the login issue"]).status).toBe(0);
    expect(s.run(["resume", "1", "Any update?"]).status).toBe(0);
    const sessions = s.json<Array<any>>(["sessions"]);
    const prompts = (friend: string) =>
      s
        .state()
        .messages.filter((m) => m.agent_id === sessions.find((x) => x.friend === friend).agentId)
        .map((m) => m.prompt)
        .join("\n");
    // The lead's reply turns into members' instructions, so its private notes are not in its group prompt.
    expect(prompts("alex")).toContain("Investigate the login issue");
    expect(prompts("alex")).not.toContain("ORCHID-7");
    expect(prompts("alex")).not.toContain("COBALT-3");
    expect(prompts("max")).toContain("COBALT-3");
    expect(prompts("max")).toContain("Check the auth logs for the login failure");
    expect(prompts("max")).not.toContain("ORCHID-7");
    // A direct ask still opens with the friend's own memory.
    const direct = s.json(["ask", "alex", "Plan the release"]);
    const directPrompt = s.state().messages.find((m) => m.agent_id === direct.task.agentId)?.prompt;
    expect(directPrompt).toContain("ORCHID-7");
    expect(directPrompt).not.toContain("COBALT-3");
  });

  test("only valid members get work, once each, and workers cannot delegate further", () => {
    const assignments = [
      { member: "max", instructions: "Read the auth module" },
      { member: "alex", instructions: "Do it yourself" },
      { member: "zed", instructions: "Not a member" },
      { member: "@engineering", instructions: "Recursive" },
      { member: "max", instructions: "Duplicate" },
    ];
    const s = sandbox({
      replies: [
        {
          match: "## Group @engineering",
          text: `Plan\n\`\`\`friends-assignments\n${JSON.stringify({ assignments })}\n\`\`\``,
        },
        {
          // A worker that tries to delegate: its reply must never be parsed for assignments.
          match: "## Assignment from alex",
          text: `Delegating\n\`\`\`friends-assignments\n${JSON.stringify({ assignments: [{ member: "alex", instructions: "loop" }] })}\n\`\`\``,
        },
      ],
    });
    s.setup();
    const report = s.json(["ask", "@engineering", "Investigate the login issue"]);
    expect(report.assignments.map((a: any) => [a.member, a.outcome, a.reason])).toEqual([
      ["max", "assigned", null],
      ["alex", "rejected", "the coordinator cannot assign work to itself"],
      ["zed", "rejected", "zed is not a member of @engineering"],
      ["@engineering", "rejected", "groups cannot be assigned; delegation is one level deep"],
      ["max", "rejected", "duplicate assignment for max in this turn"],
    ]);
    expect(s.json<Array<any>>(["tasks"])).toHaveLength(2);
    expect(s.json(["task", "1"]).decisions).toHaveLength(5);
    // Re-settling the turn does not dispatch again.
    expect(s.run(["resume", "1"]).status).toBe(0);
    expect(s.run(["resume", "2"]).status).toBe(0);
    expect(s.json<Array<any>>(["tasks"])).toHaveLength(2);
    expect(s.state().agents).toHaveLength(2);
  });

  test("concurrent retries with one request ID execute exactly once", async () => {
    const s = sandbox({ delayMs: 400 });
    s.setup();
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6, 7, 8].map(() =>
        s.runAsync(["ask", "max", "Fix the flaky test", "--request-id", "fix-1"]),
      ),
    );
    const codes = results.map((r) => r.status).toSorted();
    expect(codes.filter((c) => c === 0).length).toBeGreaterThanOrEqual(1);
    expect(codes.every((c) => c === 0 || c === 5)).toBe(true);
    for (const r of results.filter((x) => x.status === 5)) {
      expect(r.stderr).toContain("it was not sent again");
    }
    // Lock contention must wait, never be mistaken for an unreadable database.
    expect(results.map((r) => r.stderr).join("")).not.toContain("unreadable");
    expect(s.state().agents).toHaveLength(1);
    expect(s.state().messages).toHaveLength(1);
    const again = s.run(["ask", "max", "Fix the flaky test", "--request-id", "fix-1"]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already delivered");
    expect(s.state().agents).toHaveLength(1);
    expect(s.json<Array<any>>(["tasks"])).toHaveLength(1);
    // Reusing the ID for a different prompt is a conflict, not a silent replay.
    expect(s.run(["ask", "max", "Something else", "--request-id", "fix-1"]).status).toBe(5);
  });

  test("a lost acknowledgement is confirmed at once by looking up the pre-assigned agent ID", () => {
    const s = sandbox({ faults: { start: "uncertain-after" } });
    s.setup();
    const result = s.json(["ask", "max", "Investigate"]);
    expect(result).toMatchObject({ delivery: "sent", task: { status: "completed" } });
    expect(s.state().agents.map((a) => a.id)).toEqual([result.task.agentId]);
  });

  test("an unconfirmed send is never resent; resume confirms it by the original agent ID", () => {
    const s = sandbox({ faults: { start: "uncertain-after", inspect: "unavailable" } });
    s.setup();
    const first = s.run(["ask", "max", "Investigate", "--request-id", "r1"]);
    expect(first.status).toBe(5);
    expect(first.stderr).toContain("unconfirmed");
    const task = s.json(["task", "1"]).task;
    expect(task.status).toBe("uncertain");
    expect(s.state().agents.map((a) => a.id)).toEqual([task.agentId]);

    s.setScenario({});
    const retry = s.run(["ask", "max", "Investigate", "--request-id", "r1"]);
    expect(retry.status).toBe(5);
    expect(s.state().agents).toHaveLength(1);
    expect(s.state().messages).toHaveLength(1);

    const resumed = s.json(["resume", "1"]);
    expect(resumed.task).toMatchObject({ id: 1, status: "completed", agentId: task.agentId });
    expect(s.json<Array<any>>(["sessions"]).map((x) => x.agentId)).toEqual([task.agentId]);
    expect(s.json(["task", "1"]).receipt.status).toBe("delivered");
    expect(s.state().messages).toHaveLength(1);
  });

  test("a lost request stays blocked until an operator links a session", () => {
    const s = sandbox({
      faults: { start: "uncertain-before" },
      sessions: [
        { id: "manual-1", model: "codex/gpt-6.2-sol", lastMessage: "Manual run finished" },
      ],
    });
    s.setup();
    expect(s.run(["ask", "max", "Investigate", "--request-id", "r1"]).status).toBe(5);
    s.setScenario({
      sessions: [
        { id: "manual-1", model: "codex/gpt-6.2-sol", lastMessage: "Manual run finished" },
      ],
    });
    const resumed = s.run(["resume", "1"]);
    expect(resumed.status).toBe(5);
    expect(resumed.stderr).toContain("will not be resent");
    expect(s.run(["ask", "max", "Investigate", "--request-id", "r1"]).status).toBe(5);
    expect(s.run(["resume", "1", "follow up"]).status).toBe(5);
    expect(s.state().agents.map((a) => a.id)).toEqual(["manual-1"]);

    const linked = s.json(["link", "1", "--agent", "manual-1"]);
    expect(linked.task).toMatchObject({ id: 1, status: "running", agentId: "manual-1" });
    expect(s.json(["resume", "1"]).task).toMatchObject({
      status: "completed",
      result: "Manual run finished",
    });
    expect(s.state().messages).toHaveLength(0);
  });

  test("a definite failure can be retried with the same request ID", () => {
    const s = sandbox({ faults: { start: "rejected" } });
    s.setup();
    expect(s.run(["ask", "max", "Investigate", "--request-id", "r1"]).status).toBe(1);
    expect(s.json(["task", "1"]).task.status).toBe("failed");
    expect(s.state().agents).toHaveLength(0);
    s.setScenario({});
    const retry = s.json(["ask", "max", "Investigate", "--request-id", "r1"]);
    expect(retry.task).toMatchObject({ id: 1, status: "completed" });
    expect(s.json(["task", "1"]).receipt).toMatchObject({ status: "delivered", attempts: 2 });
    expect(s.state().agents).toHaveLength(1);
  });

  test("an unreachable runtime fails with exit 6 and nothing is sent", () => {
    const s = sandbox({ faults: { start: "unavailable" } });
    s.setup();
    const result = s.run(["ask", "max", "Investigate"]);
    expect(result.status).toBe(6);
    expect(s.state().agents).toHaveLength(0);
  });

  test("an unreadable friend file is flagged, preserved and blocks only affected work", () => {
    const s = sandbox();
    s.setup();
    const config = join(s.home, "friends", "max", "friend.yaml");
    writeFileSync(config, "name: [unclosed\n");
    const before = readFileSync(config);
    const list = s.run(["list"]);
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/max\s+-\s+-\s+UNREADABLE/);
    for (const args of [
      ["ask", "max", "hi"],
      ["ask", "@engineering", "hi"],
      ["set", "max", "model", "claude/claude-opus-5-5"],
      ["remember", "max", "x"],
      ["show", "max"],
    ]) {
      const result = s.run(args);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain("left unchanged");
    }
    expect(readFileSync(config)).toEqual(before);
    expect(s.run(["ask", "alex", "Unrelated work"]).status).toBe(0);

    // Editing is the repair path, even while the friend is unreadable.
    const fixed = join(s.dir, "fixed.yaml");
    writeFileSync(
      fixed,
      "name: max\npreset: engineer\nmodel: codex/gpt-6.2-sol\ndescription: repaired\ncreatedAt: 2026-01-01T00:00:00Z\n",
    );
    expect(s.run(["edit", "max", "--file", "config"], { EDITOR: `cp ${fixed}` }).status).toBe(0);
    expect(s.run(["ask", "max", "hi"]).status).toBe(0);
  });

  test("an unreadable task database is left byte-for-byte unchanged", () => {
    const s = sandbox();
    s.setup();
    const db = join(s.home, "friends.db");
    writeFileSync(db, "this is not a sqlite database, keep me\n".repeat(200));
    const before = readFileSync(db);
    for (const args of [["tasks"], ["sessions"], ["ask", "max", "hi"], ["resume", "1"], ["init"]]) {
      const result = s.run(args);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain("left unchanged");
    }
    expect(readFileSync(db)).toEqual(before);
    expect(s.run(["list"]).status).toBe(0);
  });

  test("link <friend> tracks an existing session and resume refuses another host", () => {
    const s = sandbox({
      host: "host-a",
      sessions: [
        { id: "existing-1", model: "claude/claude-sonnet-5-5", lastMessage: "Earlier work done" },
      ],
    });
    s.setup();
    const attached = s.json(["link", "max", "--agent", "existing-1"]);
    expect(attached.task).toMatchObject({
      id: 1,
      kind: "attached",
      friend: "max",
      host: "host-a",
      status: "running",
    });
    expect(attached.session).toMatchObject({
      agentId: "existing-1",
      model: "claude/claude-sonnet-5-5",
      origin: "linked",
    });
    expect(s.state().messages).toHaveLength(0);
    expect(s.json(["link", "max", "--agent", "existing-1"]).delivery).toBe("already-sent");
    expect(s.json<Array<any>>(["tasks"])).toHaveLength(1);

    expect(s.json(["resume", "1"]).task).toMatchObject({
      status: "completed",
      result: "Earlier work done",
    });
    expect(s.json(["resume", "1", "Continue with the next step"]).task).toMatchObject({
      kind: "followup",
      agentId: "existing-1",
      status: "completed",
    });
    expect(s.state().messages.map((m) => [m.agent_id, m.prompt])).toEqual([
      ["existing-1", "Continue with the next step"],
    ]);

    expect(s.run(["link", "alex", "--agent", "existing-1"]).status).toBe(5);
    expect(s.run(["link", "max", "--agent", "missing-9"]).status).toBe(3);
    expect(s.run(["link", "@engineering", "--agent", "existing-1"]).status).toBe(2);

    s.setScenario({
      host: "host-b",
      sessions: [{ id: "existing-1", model: "claude/claude-sonnet-5-5" }],
    });
    const moved = s.run(["resume", "1", "Again"]);
    expect(moved.status).toBe(5);
    expect(moved.stderr).toContain("host-a");
    expect(moved.stderr).toContain("host-b");
    expect(s.run(["link", "max", "--agent", "existing-1"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(1);
  });

  test("a busy session is refused without sending; the follow-up can be retried", () => {
    const s = sandbox();
    s.setup();
    expect(s.run(["ask", "max", "Start"]).status).toBe(0);
    s.setScenario({ faults: { send: "busy" } });
    const busy = s.run(["resume", "1", "Next", "--request-id", "n1"]);
    expect(busy.status).toBe(5);
    expect(busy.stderr).toContain("busy");
    expect(s.state().messages).toHaveLength(1);
    s.setScenario({});
    expect(s.json(["resume", "1", "Next", "--request-id", "n1"]).task).toMatchObject({
      id: 2,
      status: "completed",
    });
    expect(s.state().messages).toHaveLength(2);
  });

  test("a model change applies to new sessions only", () => {
    const s = sandbox();
    s.setup();
    expect(s.run(["ask", "max", "First"]).status).toBe(0);
    const set = s.run(["set", "max", "model", "claude/claude-sonnet-5-5"]);
    expect(set.status).toBe(0);
    expect(set.stdout).toContain("new sessions only");
    expect(s.run(["resume", "1", "Continue"]).status).toBe(0);
    expect(s.run(["ask", "max", "Second"]).status).toBe(0);
    expect(s.state().agents.map((a) => a.model)).toEqual([
      "codex/gpt-6.2-sol",
      "claude/claude-sonnet-5-5",
    ]);
    expect(s.json<Array<any>>(["sessions"]).map((x) => x.model)).toEqual([
      "codex/gpt-6.2-sol",
      "claude/claude-sonnet-5-5",
    ]);
    expect(readFileSync(join(s.home, "friends", "max", "friend.yaml"), "utf8")).toContain(
      "model: claude/claude-sonnet-5-5",
    );
  });

  test("models are validated against the runtime's live catalog", () => {
    const s = sandbox();
    expect(s.run(["init"]).status).toBe(0);
    for (const [model, message] of [
      ["nope/x", 'unknown provider "nope"'],
      ["claude/claude-nope", 'has no model "claude-nope"'],
      ["copilot/gpt", 'provider "copilot" is not available'],
      ["claude", "must look like provider/model"],
    ] as const) {
      const result = s.run(["create", "zed", "--preset", "engineer", "--model", model]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(message);
    }
    expect(s.json<Array<any>>(["list"])).toEqual([]);
    expect(
      s.run(["create", "zed", "--role", "Custom reviewer", "--model", "codex/gpt-6.1-terra"])
        .status,
    ).toBe(0);
    expect(readFileSync(join(s.home, "friends", "zed", "ROLE.md"), "utf8")).toBe(
      "Custom reviewer\n",
    );
    expect(
      s.run(["create", "zed", "--preset", "engineer", "--model", "codex/gpt-6.1-terra"]).status,
    ).toBe(5);
    expect(
      s.run(["create", "Bad_Name", "--preset", "engineer", "--model", "codex/gpt-6.1-terra"])
        .status,
    ).toBe(2);
  });

  test("--no-wait and timeouts leave work running; resume settles it without duplicates", () => {
    const s = sandbox({ replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }] });
    s.setup();
    const queued = s.json(["ask", "@engineering", "Investigate the login issue", "--no-wait"]);
    expect(queued.task.status).toBe("running");
    expect(queued.assignments).toEqual([]);
    s.setScenario({
      replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }],
      faults: { await: "timeout" },
    });
    const pending = s.run(["resume", "1"]);
    expect(pending.status).toBe(0);
    expect(pending.stdout).toContain("No reply yet");
    s.setScenario({ replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }] });
    const settled = s.json(["resume", "1"]);
    expect(settled.task.status).toBe("completed");
    expect(settled.assignments[0].child.task).toMatchObject({
      id: 2,
      friend: "max",
      status: "completed",
    });
    expect(s.json(["resume", "1"]).assignments[0].child.delivery).toBe("already-sent");
    expect(s.state().agents).toHaveLength(2);
  });

  test("friends are customized through editable files and noninteractive flags", () => {
    const s = sandbox();
    s.setup();
    expect(s.run(["edit", "max", "--role", "# Role: reviewer\nReview carefully."]).status).toBe(0);
    expect(readFileSync(join(s.home, "friends", "max", "ROLE.md"), "utf8")).toBe(
      "# Role: reviewer\nReview carefully.\n",
    );
    expect(s.run(["edit", "max"]).status).toBe(2);
    expect(s.run(["set", "max", "description", "Reviews PRs"]).status).toBe(0);
    const shown = s.json(["show", "max"]);
    expect(shown.friend).toMatchObject({
      name: "max",
      description: "Reviews PRs",
      model: "codex/gpt-6.2-sol",
    });
    expect(shown.role).toContain("Review carefully.");
    expect(s.json(["group", "show", "engineering"]).group).toMatchObject({
      lead: "alex",
      members: ["alex", "max"],
    });
    expect(
      s.run(["group", "create", "bad", "--lead", "alex", "--members", "@engineering"]).status,
    ).toBe(2);
    expect(
      s.run(["group", "create", "ghosts", "--lead", "alex", "--members", "nobody"]).status,
    ).toBe(3);
  });

  test("review: each turn keeps its own reply and an assignment is dispatched once across turns", () => {
    const s = sandbox({ replies: [{ match: "group prompt", text: COORDINATOR_REPLY }] });
    s.setup();
    expect(s.run(["ask", "@engineering", "first group prompt", "--no-wait"]).status).toBe(0);
    // Task #1 has no recorded reply yet, so a follow-up would make its reply ambiguous.
    const early = s.run(["resume", "1", "second group prompt"]);
    expect(early.status).toBe(5);
    expect(early.stderr).toContain("gettomo resume 1");
    expect(s.state().messages).toHaveLength(1);

    const first = s.json(["resume", "1"]);
    expect(first.assignments.map((a: any) => [a.member, a.outcome])).toEqual([["max", "assigned"]]);
    // The lead repeats the same assignment in its follow-up reply: it is not dispatched again.
    const second = s.json(["resume", "1", "second group prompt"]);
    expect(second.task).toMatchObject({ id: 3, kind: "followup", status: "completed" });
    expect(second.assignments.map((a: any) => [a.member, a.outcome, a.reason])).toEqual([
      ["max", "rejected", "max already received this assignment as task #2 in an earlier turn"],
    ]);
    expect(s.json(["resume", "1"]).assignments).toHaveLength(1);
    expect(s.json(["resume", "3"]).assignments[0].outcome).toBe("rejected");
    const workerPrompts = s
      .state()
      .messages.filter((m) => m.prompt.includes("Check the auth logs"));
    expect(workerPrompts).toHaveLength(1);
    expect(s.json<Array<any>>(["tasks"]).map((t) => t.task.kind)).toEqual([
      "group",
      "delegated",
      "followup",
    ]);
  });

  test("review: a retried request is checked for its prompt and host before anything is sent", () => {
    const s = sandbox({ host: "host-a", faults: { start: "rejected" } });
    s.setup();
    expect(s.run(["ask", "max", "same prompt", "--request-id", "retry-1"]).status).toBe(1);
    s.setScenario({ host: "host-a" });
    const changed = s.run(["ask", "max", "different payload", "--request-id", "retry-1"]);
    expect(changed.status).toBe(5);
    expect(changed.stderr).toContain("different request");
    s.setScenario({ host: "host-b" });
    const moved = s.run(["ask", "max", "same prompt", "--request-id", "retry-1"]);
    expect(moved.status).toBe(5);
    expect(moved.stderr).toContain("host-a");
    expect(s.state().messages).toHaveLength(0);
    expect(s.json(["task", "1"]).task).toMatchObject({ prompt: "same prompt", status: "failed" });
    expect(s.json(["task", "1"]).receipt).toMatchObject({ status: "failed", attempts: 1 });
    expect(s.json<Array<any>>(["sessions"])).toEqual([]);
    s.setScenario({ host: "host-a" });
    expect(s.json(["ask", "max", "same prompt", "--request-id", "retry-1"]).task.status).toBe(
      "completed",
    );
  });

  test("review: a completed lead turn settles assignments only on its own host", () => {
    const s = sandbox({
      host: "host-a",
      replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }],
    });
    s.setup();
    expect(s.run(["ask", "@engineering", "Investigate the login issue", "--no-wait"]).status).toBe(
      0,
    );
    const group = join(s.home, "groups", "engineering.yaml");
    const original = readFileSync(group);
    writeFileSync(group, "name: [broken\n");
    expect(s.run(["resume", "1"]).status).toBe(4);
    expect(s.json(["task", "1"]).task.status).toBe("completed");
    writeFileSync(group, original);
    s.setScenario({
      host: "host-b",
      replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }],
    });
    const moved = s.run(["resume", "1"]);
    expect(moved.status).toBe(5);
    expect(moved.stderr).toContain("host-a");
    expect(s.state().agents).toHaveLength(1);
    s.setScenario({
      host: "host-a",
      replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }],
    });
    expect(s.json(["resume", "1"]).assignments[0].child.task.host).toBe("host-a");
  });

  test("review: an unreadable delivery receipt blocks work and is never overwritten", () => {
    for (const status of ["delivered", "uncertain"] as const) {
      const s = sandbox(status === "uncertain" ? { faults: { start: "uncertain-before" } } : {});
      s.setup();
      s.run(["ask", "max", "original", "--request-id", "original"]);
      s.setScenario({});
      const dbPath = join(s.home, "friends.db");
      const db = new Database(dbPath);
      db.run("UPDATE receipts SET status = 'broken_state', detail = 'keep me'");
      db.close();
      const before = s.state().messages.length;
      for (const args of [
        ["task", "1"],
        ["ask", "max", "original", "--request-id", "original"],
        ["resume", "1"],
        ["resume", "1", "continued despite corrupt receipt"],
        ["link", "1", "--agent", "anything"],
      ]) {
        const result = s.run(args);
        expect(result.status).toBe(4);
        expect(result.stderr).toContain("receipt");
      }
      const check = new Database(dbPath, { readonly: true });
      expect(check.query("SELECT status, detail FROM receipts").get()).toEqual({
        status: "broken_state",
        detail: "keep me",
      });
      check.close();
      expect(s.state().messages).toHaveLength(before);
    }
  });

  test("review: overlapping settlements of two turns dispatch an assignment once", async () => {
    const replies = [{ match: "group prompt", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "first group prompt", "--no-wait"]).status).toBe(0);
    // Turn #1 settles slowly: its worker start is still in flight when turn #3 settles.
    const gate = s.scenarioPath + ".hold-start";
    writeFileSync(gate, "");
    s.setScenario({ replies, holdStart: true });
    const slow = s.runAsync(["resume", "1", "--json"]);
    let first: Run;
    try {
      await eventually(() => existsSync(s.scenarioPath + ".start-ready"), 5000);
      const second = s.json(["resume", "1", "second group prompt"]);
      expect(second.assignments.map((a: any) => [a.member, a.outcome, a.reason])).toEqual([
        [
          "max",
          "rejected",
          "this assignment is already being sent to max as task #2 by an earlier turn",
        ],
      ]);
    } finally {
      unlinkSync(gate);
      first = await slow;
    }
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout).assignments[0]).toMatchObject({ outcome: "assigned" });
    const workerPrompts = s
      .state()
      .messages.filter((m) => m.prompt.includes("Check the auth logs"));
    expect(workerPrompts).toHaveLength(1);
    // Control: a different instruction for the same member in a later turn is new work.
    s.setScenario({
      replies: [
        {
          match: "third group prompt",
          text: COORDINATOR_REPLY.replace("Check the auth logs", "Check the session cookies"),
        },
        ...replies,
      ],
    });
    const third = s.json(["resume", "1", "third group prompt"]);
    expect(third.assignments[0]).toMatchObject({ member: "max", outcome: "assigned" });
    expect(s.state().messages.filter((m) => m.prompt.includes("Check the"))).toHaveLength(2);
  }, 25000);

  test("review: an unreadable coordinator decision blocks a worker retry and is kept", () => {
    const replies = [{ match: "## Group @engineering", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "Investigate the login issue", "--no-wait"]).status).toBe(
      0,
    );
    s.setScenario({ replies, faults: { start: "rejected" } });
    s.run(["resume", "1"]);
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "failed", attempts: 1 });
    const dbPath = join(s.home, "friends.db");
    const db = new Database(dbPath);
    db.run("UPDATE decisions SET outcome = 'broken_state' WHERE task_id = 1 AND ordinal = 1");
    db.close();
    s.setScenario({ replies });
    for (const args of [
      ["resume", "1"],
      ["task", "1"],
    ]) {
      const result = s.run(args);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain("decision");
    }
    expect(s.state().messages.filter((m) => m.prompt.includes("Check the auth logs"))).toEqual([]);
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "failed", attempts: 1 });
    const check = new Database(dbPath);
    expect(check.query("SELECT outcome FROM decisions").get()).toEqual({ outcome: "broken_state" });
    // Control: once repaired, the failed worker request is retried exactly once.
    check.run("UPDATE decisions SET outcome = 'assigned'");
    check.close();
    expect(s.json(["resume", "1"]).assignments[0]).toMatchObject({ outcome: "assigned" });
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "delivered", attempts: 2 });
    expect(s.state().messages.filter((m) => m.prompt.includes("Check the auth logs"))).toHaveLength(
      1,
    );
  });

  test("review: an unreadable session link blocks a follow-up and is kept", () => {
    const s = sandbox();
    s.setup();
    expect(s.run(["ask", "max", "hello"]).status).toBe(0);
    const dbPath = join(s.home, "friends.db");
    const db = new Database(dbPath);
    db.run("UPDATE sessions SET origin = 'broken_state'");
    db.close();
    const before = s.state().messages.length;
    for (const args of [["resume", "1", "follow up"], ["sessions"]]) {
      const result = s.run(args);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain("session link");
    }
    expect(s.state().messages).toHaveLength(before);
    const check = new Database(dbPath, { readonly: true });
    expect(check.query("SELECT origin FROM sessions").get()).toEqual({ origin: "broken_state" });
    check.close();
  });

  test("review: an unreadable decision blocks a later turn's worker retry", () => {
    const replies = [{ match: "group turn", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "first group turn", "--no-wait"]).status).toBe(0);
    s.setScenario({ replies, faults: { start: "rejected" } });
    s.run(["resume", "1"]);
    const dbPath = join(s.home, "friends.db");
    const db = new Database(dbPath);
    db.run("UPDATE decisions SET outcome = 'broken_state' WHERE task_id = 1");
    db.close();
    s.setScenario({ replies });
    const later = s.run(["resume", "1", "second group turn"]);
    expect(later.status).toBe(4);
    expect(later.stderr).toContain("left unchanged");
    const workerPrompts = () =>
      s.state().messages.filter((m) => m.prompt.includes("Check the auth logs"));
    expect(workerPrompts()).toEqual([]);
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "failed", attempts: 1 });
    const check = new Database(dbPath);
    expect(check.query("SELECT outcome FROM decisions").get()).toEqual({ outcome: "broken_state" });
    // Control: after repair, one settlement retries the failed worker exactly once, and
    // settling either turn again reports the stored decision.
    check.run("UPDATE decisions SET outcome = 'assigned'");
    check.close();
    expect(s.json(["resume", "1"]).assignments[0]).toMatchObject({ outcome: "assigned" });
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "delivered", attempts: 2 });
    expect(s.json(["resume", "1", "second group turn"]).assignments[0]).toMatchObject({
      outcome: "rejected",
      reason: "max already received this assignment as task #2 in an earlier turn",
    });
    const third = s.json<Array<any>>(["tasks"]).at(-1).task.id;
    expect(s.json(["resume", String(third)]).assignments[0].outcome).toBe("rejected");
    expect(s.json(["task", String(third)]).decisions[0].outcome).toBe("rejected");
    expect(workerPrompts()).toHaveLength(1);
  });

  test("review: a bare resume is blocked by an unreadable session link in its conversation", () => {
    const replies = [{ match: "## Group @engineering", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "Investigate the login issue", "--no-wait"]).status).toBe(
      0,
    );
    const dbPath = join(s.home, "friends.db");
    const lead = s.json(["task", "1"]).task.agentId;
    const db = new Database(dbPath);
    db.query("UPDATE sessions SET origin = 'broken_state' WHERE agent_id = ?").run(lead);
    db.close();
    const blocked = s.run(["resume", "1"]);
    expect(blocked.status).toBe(4);
    expect(blocked.stderr).toContain("session link");
    expect(s.state().agents).toHaveLength(1);
    expect(s.json(["task", "1"]).task.status).toBe("running");
    // Unrelated work stays usable.
    expect(s.run(["ask", "max", "Unrelated work"]).status).toBe(0);
    const fix = new Database(dbPath);
    fix.query("UPDATE sessions SET origin = 'created' WHERE agent_id = ?").run(lead);
    fix.close();
    expect(s.json(["resume", "1"]).assignments[0]).toMatchObject({ outcome: "assigned" });
  });

  test("review: a parent-link cycle blocks its conversation without looping", () => {
    const replies = [{ match: "## Group @engineering", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.json(["ask", "@engineering", "Investigate the login issue"]).assignments).toHaveLength(
      1,
    );
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE tasks SET parent_id = 2 WHERE id = 1");
    db.close();
    const before = s.state().messages.length;
    for (const args of [
      ["resume", "1"],
      ["resume", "2", "follow up"],
      ["link", "2", "--agent", "other-agent"],
    ]) {
      const result = s.run(args);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain("cycle");
    }
    expect(s.state().messages).toHaveLength(before);
    expect(s.run(["tasks"]).status).toBe(0);
    expect(s.run(["ask", "max", "Unrelated work"]).status).toBe(0);
  });

  test("review: a recorded assignment is not retried to a member who left the group", () => {
    const replies = [{ match: "## Group @engineering", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "Investigate the login issue", "--no-wait"]).status).toBe(
      0,
    );
    s.setScenario({ replies, faults: { start: "rejected" } });
    s.run(["resume", "1"]);
    const group = join(s.home, "groups", "engineering.yaml");
    const original = readFileSync(group, "utf8");
    writeFileSync(group, original.replace(/\n\s*- max/, ""));
    expect(s.json(["group", "show", "engineering"]).group.members).toEqual(["alex"]);
    s.setScenario({ replies });
    // Exit 1: the recorded assignment's work did not happen and was not retried.
    const report = s.json(["resume", "1"], 1).assignments[0];
    expect(report).toMatchObject({ member: "max", outcome: "assigned" });
    expect(report.child.error.message).toContain("not retried");
    const workerPrompts = () =>
      s.state().messages.filter((m) => m.prompt.includes("Check the auth logs"));
    expect(workerPrompts()).toEqual([]);
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "failed", attempts: 1 });
    // Control: once max is a member again, the failed request is retried exactly once.
    writeFileSync(group, original);
    expect(s.json(["resume", "1"]).assignments[0].child.task.status).toBe("completed");
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "delivered", attempts: 2 });
    expect(workerPrompts()).toHaveLength(1);
  });

  test("review: a member leaving the group keeps an unconfirmed assignment unconfirmed", () => {
    const replies = [{ match: "## Group @engineering", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "Investigate the login issue", "--no-wait"]).status).toBe(
      0,
    );
    s.setScenario({ replies, faults: { start: "uncertain-before" } });
    expect(s.run(["resume", "1"]).status).toBe(5);
    const group = join(s.home, "groups", "engineering.yaml");
    const original = readFileSync(group, "utf8");
    writeFileSync(group, original.replace(/\n\s*- max/, ""));
    s.setScenario({ replies });
    const removed = s.run(["resume", "1", "--json"]);
    expect(removed.status).toBe(5);
    const child = JSON.parse(removed.stdout).assignments[0].child;
    expect(child.delivery).toBe("uncertain");
    expect(child.error.code).toBe("uncertain");
    expect(s.state().messages.filter((m) => m.prompt.includes("Check the auth logs"))).toEqual([]);
    expect(s.json(["task", "2"]).receipt).toMatchObject({ status: "uncertain", attempts: 1 });
    // Control: with max restored the same command still reports exit 5 without resending.
    writeFileSync(group, original);
    expect(s.run(["resume", "1"]).status).toBe(5);
  });

  test("review: a later turn reports an unconfirmed earlier assignment as unconfirmed", () => {
    const replies = [{ match: "group turn", text: COORDINATOR_REPLY }];
    const s = sandbox({ replies });
    s.setup();
    expect(s.run(["ask", "@engineering", "first group turn", "--no-wait"]).status).toBe(0);
    s.setScenario({ replies, faults: { start: "uncertain-before" } });
    s.run(["resume", "1"]);
    expect(s.json(["task", "2"]).receipt.status).toBe("uncertain");
    s.setScenario({ replies });
    const later = s.json(["resume", "1", "second group turn"]).assignments[0];
    expect(later.outcome).toBe("rejected");
    expect(later.reason).toContain("unconfirmed");
    expect(later.reason).toContain("gettomo resume 2");
    expect(s.state().messages.filter((m) => m.prompt.includes("Check the auth logs"))).toEqual([]);
    expect(s.json(["task", "2"]).receipt.status).toBe("uncertain");
  });

  test("review: a repeated request reports damaged local data before contacting the runtime", () => {
    const s = sandbox();
    s.setup();
    expect(s.run(["ask", "max", "hello", "--request-id", "same-1"]).status).toBe(0);
    const db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE sessions SET origin = 'broken_state'");
    db.close();
    // An unusable runtime would fail any call; the guard must answer first.
    writeFileSync(s.scenarioPath, "not a scenario");
    const retry = s.run(["ask", "max", "hello", "--request-id", "same-1"]);
    expect(retry.status).toBe(4);
    expect(retry.stderr).toContain("session link");
  });

  test("help covers every command and errors are machine readable", () => {
    const s = sandbox();
    const help = s.run(["--help"]);
    for (const command of [
      "init",
      "models",
      "create",
      "list",
      "show",
      "edit",
      "set",
      "remember",
      "memory",
      "group",
      "ask",
      "tasks",
      "sessions",
      "resume",
      "link",
    ]) {
      expect(help.stdout).toContain(`  ${command}`);
      const own = s.run([command, "--help"]);
      expect(own.status).toBe(0);
      expect(own.stdout).toContain("Usage: gettomo");
    }
    const missing = s.run(["show", "nobody", "--json"]);
    expect(missing.status).toBe(3);
    expect(JSON.parse(missing.stdout)).toEqual({
      error: { code: "not-found", message: expect.any(String) },
    });
    expect(s.run(["ask", "max"]).status).toBe(2);
    expect(s.run(["resume", "x"]).status).toBe(2);
    expect(s.run(["tasks", "--bogus"]).status).toBe(2);
  });
});

describe("live session management", () => {
  test("discover and search visible sessions without linking, classify attention, keep offline output", () => {
    const s = sandbox();
    s.setup();
    s.setScenario({
      sessions: [
        {
          id: "login",
          title: "Fix login timeout",
          cwd: s.dir,
          permission: true,
          lastMessage: "private transcript",
        },
        { id: "other", title: "Investigate billing", cwd: "/another", status: "error" },
        { id: "worker", title: "Benchmark", cwd: s.dir, status: "running" },
        { id: "deleted", archived: true, cwd: s.dir },
        { id: "helper", background: true, cwd: s.dir },
      ],
    });
    const rows = s.json(["sessions", "--live"]);
    expect(rows.map((row: any) => row.agentId)).toEqual(["login", "worker"]);
    expect(rows[0]).toMatchObject({
      host: "scripted-host",
      friend: null,
      status: "permission",
      summary: "Fix login timeout",
    });
    expect(JSON.stringify(rows)).not.toContain("private transcript");
    expect(s.json(["sessions", "--all", "--search", "BILLING"]).map((r: any) => r.agentId)).toEqual(
      ["other"],
    );
    expect(s.json(["inbox"]).map((r: any) => r.agentId)).toEqual(["login"]);
    expect(s.json(["inbox", "--all"])).toHaveLength(2);
    expect(s.json(["sessions"])).toEqual([]);
    expect(s.state().messages).toEqual([]);
  });
  test("preview and reuse one linked topic across processes, once per request", () => {
    const s = sandbox();
    s.setup();
    const login = s.json(["ask", "max", "Investigate login redirect failure"]);
    s.json(["ask", "max", "Investigate billing receipt"]);
    const args = ["route", "@engineering", "Continue debugging login redirect"];
    expect(s.json(args)).toMatchObject({
      decision: "reuse",
      match: { friend: "max", agentId: login.task.agentId, taskId: 1 },
    });
    expect(s.state().messages).toHaveLength(2);
    const send = [...args, "--send", "--request-id", "again"];
    const continued = s.json(send);
    expect(continued.task).toMatchObject({
      parentId: 1,
      agentId: login.task.agentId,
      status: "completed",
    });
    expect(s.json(send).task.id).toBe(continued.task.id);
    expect(s.state().agents).toHaveLength(2);
    expect(s.state().messages).toHaveLength(3);
    expect(s.json(["sessions", "--search", "redirect"])[0].taskId).toBe(continued.task.id);
  });
  test("ambiguous, busy, unrelated and wrong-host matches never send or create work", () => {
    const s = sandbox();
    s.setup();
    const a = s.json(["ask", "max", "login redirect web"]);
    s.json(["ask", "max", "login redirect mobile"]);
    const args = ["route", "max", "check login redirect"];
    expect(s.json(args).decision).toBe("ambiguous");
    expect(s.run([...args, "--send"]).status).toBe(5);
    expect(s.json(["route", "max", "unrelated banana"]).decision).toBe("none");
    s.setScenario({ sessions: [{ id: a.task.agentId, status: "running" }] });
    expect(s.json(["route", "max", "login redirect web"]).decision).toBe("blocked");
    expect(s.run(["route", "max", "login redirect web", "--send"]).status).toBe(5);
    s.setScenario({ host: "new-host" });
    expect(s.run(["route", "max", "login redirect web", "--send"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(2);
  });
});

describe("session routing protections", () => {
  test("search finds the end of a long assignment but never searches another Friend's memory", () => {
    const s = sandbox();
    s.setup();
    s.json(["remember", "max", "private-marker"]);
    const prompt = "Investigate ".repeat(25) + "search pagination";
    s.json(["ask", "max", prompt]);
    expect(s.json(["sessions", "--search", "pagination"])).toHaveLength(1);
    expect(s.json(["sessions", "--search", "private-marker"])).toEqual([]);
    expect(s.json(["route", "max", "continue search pagination"]).match.taskId).toBe(1);
    expect(s.json(["route", "max", "check search addresses"]).decision).toBe("ambiguous");
    expect(s.state().messages).toHaveLength(1);
  });
  test("matching expertise breaks a tie, but a removed worker never receives a failed retry", () => {
    const s = sandbox();
    s.setup();
    s.json(["create", "sam", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
    s.json(["set", "sam", "description", "SQLite performance"]);
    s.json(["group", "create", "data", "--lead", "alex", "--members", "alex,max,sam"]);
    for (const friend of ["alex", "max", "sam"]) s.json(["ask", friend, "billing latency"]);
    const args = ["route", "@data", "Investigate SQLite billing latency"];
    const plan = s.json(args);
    expect(plan.match.friend).toBe("sam");
    expect(plan.candidates.map((c: any) => c.session.friend)).toEqual(["sam", "max"]);
    const send = [...args, "--send", "--request-id", "try1"];
    s.setScenario({ faults: { send: "rejected" } });
    expect(s.run(send).status).toBe(1);
    s.setScenario({});
    writeFileSync(
      join(s.home, "groups/data.yaml"),
      'name: data\nlead: alex\nmembers: [alex, max]\ncreatedAt: "2026-12-21"\n',
    );
    expect(s.run(send).status).toBe(5);
    expect(s.state().messages).toHaveLength(3);
  });
  test("concurrent routes share a receipt, mismatched requests and retries on another host fail", async () => {
    const s = sandbox({ delayMs: 120 });
    s.setup();
    s.json(["ask", "max", "login redirect"]);
    const send = ["route", "max", "diagnose login redirect", "--send", "--request-id", "shared"];
    const codes = (await Promise.all([1, 2, 3].map(() => s.runAsync(send)))).map((r) => r.status);
    expect(codes).toContain(0);
    expect(codes.every((code) => code === 0 || code === 5)).toBe(true);
    expect(s.run(["route", "max", "other prompt", "--send", "--request-id", "shared"]).status).toBe(
      5,
    );
    s.setScenario({ host: "elsewhere" });
    expect(s.run(send).status).toBe(5);
    expect(s.state().messages).toHaveLength(2);
  });
  test("inbox watch prints changed snapshots without sending or reading transcripts", async () => {
    const s = sandbox({ sessions: [{ id: "observed", title: "Fix sync", permission: true }] });
    s.setup();
    const monitor = Bun.spawn([bin, "inbox", "--watch", "--json"], {
      cwd: s.dir,
      env: s.env({}),
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const lines: string[] = [];
      let pending = "";
      for await (const chunk of monitor.stdout) {
        pending += new TextDecoder().decode(chunk);
        const parts = pending.split("\n");
        pending = parts.pop() ?? "";
        lines.push(...parts);
        if (lines.length >= 2) break;
        if (lines.length === 1)
          s.setScenario({ sessions: [{ id: "observed", title: "Fix sync", status: "idle" }] });
      }
      expect(JSON.parse(lines[0] ?? "null")[0].action).toBe("Answer in Paseo");
      expect(JSON.parse(lines[1] ?? "null")).toEqual([]);
      expect(s.state().messages).toEqual([]);
    } finally {
      monitor.kill();
      await monitor.exited;
    }
  }, 15000);
});

test("route recovery stays in its directory and rejected sends do not retire the original session", () => {
  const s = sandbox();
  s.setup();
  const first = s.json(["ask", "max", "login timeout"]);
  const retry = ["route", "max", "investigate login timeout", "--send", "--request-id", "unique"];
  s.setScenario({ faults: { send: "rejected" } });
  expect(s.run(retry).status).toBe(1);
  s.setScenario({});
  const other = mkdtempSync(join(tmpdir(), "friends-route-other-"));
  const wrongDir = spawnSync(bin, retry, { cwd: other, env: s.env({}), encoding: "utf8" });
  expect(wrongDir.status).toBe(5);
  expect(s.state().messages).toHaveLength(1);
  expect(s.json(["route", "max", "login timeout"]).match.taskId).toBe(first.task.id);
  s.setScenario({ sessions: [{ id: first.task.agentId, permission: true }] });
  expect(s.run(retry).status).toBe(5);
  expect(s.state().messages).toHaveLength(1);
  s.setScenario({});
  expect(s.json(retry).task.agentId).toBe(first.task.agentId);
  expect(s.state().messages).toHaveLength(2);
});

const eventually = async (condition: () => boolean, timeout = 9000) => {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Coordinator condition did not become true");
    await Bun.sleep(120);
  }
};

describe("local coordinator", () => {
  test("stalled work alerts once per quiet period across restarts and clears on progress", async () => {
    const s = sandbox();
    s.setup();
    const { task } = s.json(["ask", "max", "look", "--no-wait"]);
    const running = { id: task.agentId, status: "running" };
    s.setScenario({ sessions: [running] });
    const blockers = () => s.json(["daemon", "blockers"]);
    const start = () => s.json(["daemon", "start", "--interval", "1", "--stall-after", "2s"]);
    const events = () => s.json(["daemon", "events"]).filter((e: any) => e.kind === "stalled");
    try {
      expect(s.run(["daemon", "start", "--stall-after", "0s"]).status).toBe(2);
      start();
      await eventually(() =>
        blockers().some((b: any) => b.kind === "stalled" && b.task === task.id),
      );
      expect(s.json(["daemon", "status"]).stalled).toBe(1);
      s.json(["daemon", "stop"]);
      start();
      await eventually(() => s.json(["daemon", "status"]).lastScan !== null);
      expect(events()).toHaveLength(1);
      s.setScenario({ sessions: [{ ...running, updatedAt: new Date().toISOString() }] });
      await eventually(() => blockers().length === 0);
      await eventually(() => events().length === 2);
      s.setScenario({ sessions: [{ ...running, status: "unavailable" }] });
      await eventually(() => blockers()[0]?.kind === "unavailable");
      expect(s.json(["daemon", "status"]).stalled).toBe(0);
      expect(s.state().messages).toHaveLength(1);
    } finally {
      s.run(["daemon", "stop"]);
    }
  }, 20000);
  test("one detached monitor per home, durable watches, transitions and no auto-send", async () => {
    const s = sandbox();
    s.setup();
    const started = s.json(["ask", "max", "audit"]);
    const session = { id: started.task.agentId };
    const status = () => s.json(["daemon", "status"]);
    const events = () => s.json(["daemon", "events"]);
    expect(status().running).toBe(false);
    expect(s.json(["watch", "@engineering"]).group).toBe("engineering");
    try {
      const runs = await Promise.all(
        [1, 2].map(() => s.runAsync(["daemon", "start", "--interval", "1", "--json"])),
      );
      expect(runs.map((r) => r.status)).toEqual([0, 0]);
      const first = status();
      expect(first.running).toBe(true);
      expect(runs.map((r) => JSON.parse(r.stdout).pid)).toEqual([first.pid, first.pid]);
      await eventually(() => status().monitored === 1);
      s.setScenario({ sessions: [{ ...session, permission: true }] });
      await eventually(() => events().some((e: any) => e.kind === "permission"));
      expect(s.json(["daemon", "digest"]).attention).toBe(1);
      expect(s.json(["daemon", "stop"]).running).toBe(false);
      expect(status().running).toBe(false);
      s.json(["daemon", "start", "--interval", "1"]);
      await eventually(() => status().monitored === 1);
      expect(events().filter((e: any) => e.kind === "permission")).toHaveLength(1);
      s.setScenario({ sessions: [{ ...session, status: "running" }] });
      await eventually(() => events().some((e: any) => e.kind === "running"));
      s.setScenario({ sessions: [{ ...session, status: "idle" }] });
      await eventually(() => events().some((e: any) => e.kind === "idle"));
      expect(s.state().messages).toHaveLength(1);
      expect(status().group).toBe("engineering");
      expect(s.json(["watch", "--all"]).group).toBeNull();
    } finally {
      s.run(["daemon", "stop"]);
    }
  }, 30000);
  test("durable follow-up waits for permissions, survives restart and only sends once", async () => {
    const s = sandbox();
    s.setup();
    const task = s.json(["ask", "max", "investigate"]).task;
    const job = s.json(["daemon", "follow", "1", "check the fix"]);
    s.setScenario({ sessions: [{ id: task.agentId, permission: true }] });
    const jobs = () => s.json(["daemon", "jobs"]);
    try {
      s.json(["daemon", "start", "--interval", "1"]);
      await eventually(() => jobs()[0].state === "waiting");
      s.json(["daemon", "stop"]);
      expect(s.state().messages).toHaveLength(1);
      s.setScenario({});
      s.json(["daemon", "start", "--interval", "1"]);
      await eventually(() => jobs()[0].state === "sent");
      expect(jobs()[0].id).toBe(job.id);
      s.json(["daemon", "stop"]);
      s.json(["daemon", "start", "--interval", "1"]);
      await eventually(() => s.json(["daemon", "status"]).monitored === 1);
      expect(
        s
          .state()
          .messages.map((m) => m.prompt)
          .slice(1),
      ).toEqual(["check the fix"]);
    } finally {
      s.run(["daemon", "stop"]);
    }
  }, 25000);
});

test("recurring jobs enforce host ownership, resume without a burst, and can be cancelled", async () => {
  const s = sandbox();
  s.setup();
  const schedule = ["daemon", "schedule", "max", "routine", "--every"];
  expect(s.run([...schedule, "10s"]).status).toBe(2);
  expect(s.run(["daemon", "schedule", "@engineering", "no", "--every", "1h"]).status).toBe(2);
  const first = s.json([...schedule, "1h", "--after", "0s"]);
  const job = () => s.json(["daemon", "jobs"])[0];
  try {
    s.setScenario({ host: "other" });
    s.json(["daemon", "start", "--interval", "1"]);
    await eventually(() => job().state === "waiting");
    expect(s.state().messages).toHaveLength(0);
    s.setScenario({ faults: { inspect: "unavailable" } });
    await eventually(() => Boolean(s.json(["daemon", "status"]).problem));
    s.setScenario({});
    await eventually(() => job().lastTask === 1);
    expect(job().due).toBe(first.due + 3600000);
    expect(s.state().messages).toHaveLength(1);
    expect(s.json(["daemon", "cancel", String(first.id)]).state).toBe("cancelled");
    s.json(["daemon", "stop"]);
    expect(job().state).toBe("cancelled");
    expect(s.json(["daemon", "events"]).some((e: any) => e.kind === "reconnected")).toBe(true);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 30000);

test("a killed coordinator releases its lock and retains a pending job", async () => {
  const s = sandbox();
  s.setup();
  s.json(["daemon", "schedule", "max", "future", "--every", "1d"]);
  const status = () => s.json(["daemon", "status"]);
  try {
    const first = s.json(["daemon", "start"]);
    expect(first.pid).toBeGreaterThan(1);
    expect(first.pid).not.toBe(process.pid);
    process.kill(first.pid, "SIGKILL");
    await eventually(() => !status().running);
    const second = s.json(["daemon", "start"]);
    expect(second.pid).not.toBe(first.pid);
    expect(status().pending).toBe(1);
    expect(s.json(["daemon", "jobs"])[0].state).toBe("queued");
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 20000);

test("a pair of queued follow-ups use the same session in order and preserve the second job", async () => {
  const s = sandbox();
  s.setup();
  const original = s.json(["ask", "max", "start"]).task;
  s.json(["daemon", "follow", "1", "first"]);
  s.json(["daemon", "follow", "1", "second"]);
  try {
    s.json(["daemon", "start", "--interval", "1"]);
    await eventually(
      () => s.json(["daemon", "jobs"]).every((job: any) => job.state === "sent"),
      6500,
    );
    const messages = s.state().messages.slice(1);
    expect(messages.map((m) => m.prompt)).toEqual(["first", "second"]);
    expect(messages.every((m) => m.agent_id === original.agentId)).toBe(true);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 15000);

test("restart reconciles a recurring send acknowledged only in the delivery ledger", async () => {
  const s = sandbox();
  s.setup();
  const job = s.json(["daemon", "schedule", "max", "heartbeat", "--every", "1h", "--after", "0s"]);
  const db = new Database(join(s.home, "coordinator.db"));
  const { token } = db.query("SELECT token FROM jobs").get() as { token: string };
  const turn = s.json(["ask", "max", "heartbeat", "--request-id", `daemon:${token}:${job.due}`]);
  // Simulate a crash immediately after the durable receipt, before core
  // linked the new session or changed the task from dispatching to running.
  const ledger = new Database(join(s.home, "friends.db"));
  ledger.run("DELETE FROM sessions");
  ledger.run("UPDATE tasks SET status='dispatching',result=NULL");
  ledger.close();
  db.run("UPDATE jobs SET state='sending'");
  db.close();
  try {
    s.json(["daemon", "start", "--interval", "1"]);
    await eventually(() => s.json(["daemon", "status"]).lastScan !== null);
    expect(s.json(["daemon", "jobs"])[0]).toMatchObject({
      state: "queued",
      lastTask: turn.task.id,
      due: job.due + 3600000,
    });
    expect(s.json(["sessions"])[0].agentId).toBe(turn.task.agentId);
    expect(s.json(["task", "1"]).task.status).toBe("running");
    expect(s.state().messages).toHaveLength(1);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 15000);

test("restart preserves pending jobs but never resends an unconfirmed delivery", async () => {
  const s = sandbox();
  s.setup();
  for (let n = 0; n < 2; n++) s.json(["daemon", "schedule", "max", "heartbeat", "--every", "1d"]);
  const db = new Database(join(s.home, "coordinator.db"));
  db.run("UPDATE jobs SET state='sending' WHERE id=1");
  db.close();
  try {
    for (let n = 0; n < 2; n++) {
      s.json(["daemon", "start", "--interval", "1"]);
      await eventually(() => s.json(["daemon", "status"]).lastScan !== null);
      expect(s.json(["daemon", "jobs"]).map((job: any) => job.state)).toEqual([
        "uncertain",
        "queued",
      ]);
      expect(s.state().messages).toHaveLength(0);
      s.json(["daemon", "stop"]);
    }
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 20000);

test("a delivered receipt with an uncertain task and missing session cannot advance a schedule", async () => {
  const s = sandbox();
  s.setup();
  const job = s.json(["daemon", "schedule", "max", "heartbeat", "--every", "1h", "--after", "0s"]);
  const db = new Database(join(s.home, "coordinator.db"));
  const { token } = db.query("SELECT token FROM jobs").get() as { token: string };
  s.json(["ask", "max", "heartbeat", "--request-id", `daemon:${token}:${job.due}`]);
  db.run("UPDATE jobs SET state='sending'");
  db.close();
  const ledger = new Database(join(s.home, "friends.db"));
  ledger.run("DELETE FROM sessions");
  ledger.run("UPDATE tasks SET status='uncertain'");
  ledger.close();
  const runtime = new Database(s.scenarioPath + ".state.db");
  runtime.run("DELETE FROM agents");
  runtime.close();
  try {
    s.json(["daemon", "start", "--interval", "1"]);
    await eventually(() => s.json(["daemon", "status"]).lastScan !== null);
    expect(s.json(["daemon", "jobs"])[0]).toMatchObject({ state: "uncertain", due: job.due });
    expect(s.state().messages).toHaveLength(1);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 15000);

describe("queued group runs", () => {
  const plan = assignmentPlan([
    { capability: "copy", instructions: "Check the copy" },
    { member: "max", instructions: "Fix the redirect" },
    { member: "qa", instructions: "Verify the fix", dependsOn: ["max"] },
  ]);
  const replies = [
    { match: "## Group @team", text: plan },
    { match: "## Final report", text: "Redirect fixed and verified." },
    { match: "", text: "WORKER-RESULT" },
  ];
  const setup = () => {
    const s = sandbox({ replies });
    s.setup();
    s.json(["create", "qa", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
    s.json(["create", "luna", "--role", "writer", "--model", "codex/gpt-6.2-sol"]);
    s.json(["set", "luna", "description", "copy editing and docs"]);
    s.json(["group", "create", "team", "--lead", "alex", "--members", "alex,max,luna,qa"]);
    return s;
  };

  test("runs are durable, pinned to their host, delegate by capability and retry safely", () => {
    const s = setup();
    expect(s.run(["run", "add", "@team", "Review login", "--limit", "9"]).status).toBe(2);
    const add = ["run", "add", "@team", "Review login", "--limit", "2", "--request-id", "one"];
    const added = s.json(add);
    expect(added).toMatchObject({ _tag: "Added", run: { id: 1, state: "queued", limit: 2 } });
    expect(s.json(add)).toMatchObject({ _tag: "Existing", run: { id: 1 } });
    expect(s.state().messages).toHaveLength(0);
    // Another host leaves it queued and unsent.
    s.setScenario({ replies, host: "host-b" });
    expect(s.run(["run", "step", "1"]).status).not.toBe(0);
    expect(s.json(["run", "show", "1"]).run.state).toBe("queued");
    expect(s.state().messages).toHaveLength(0);
    // max fails definitely: its dependent is blocked, the capability assignment goes to luna.
    s.setScenario({ replies, rejectWorkers: ["max"] });
    const blocked = s.json(["run", "step", "1"]);
    expect(blocked.run.state).toBe("blocked");
    expect(blocked.plan.slots.map((x: any) => [x.key, x.member, x.state])).toEqual([
      ["copy", "luna", "completed"],
      ["max", "max", "failed"],
      ["qa", "qa", "blocked"],
    ]);
    expect(blocked.plan.synthesis).toBeNull();
    expect(s.state().messages).toHaveLength(2);
    // Repeating a step sends nothing new.
    s.json(["run", "step", "1"]);
    expect(s.state().messages).toHaveLength(2);
    // Reassign the failed assignment; a repeated retry returns the same attempt.
    s.setScenario({ replies });
    const retried = s.json(["run", "retry", "1", "max", "--to", "luna"]);
    expect(s.json(["run", "retry", "1", "max", "--to", "luna"]).result.task.id).toBe(
      retried.result.task.id,
    );
    expect(s.run(["run", "retry", "1", "copy"]).status).toBe(5);
    const done = s.json(["run", "step", "1"]);
    expect(done.run.state).toBe("completed");
    expect(done.plan.slots.map((x: any) => x.member)).toEqual(["luna", "luna", "qa"]);
    expect(done.plan.synthesis.status).toBe("completed");
    const messages = s.state().messages;
    expect(messages).toHaveLength(5);
    expect(messages.filter((m) => m.prompt.includes("Fix the redirect"))).toHaveLength(1);
    s.json(["run", "step", "1"]);
    expect(s.state().messages).toHaveLength(5);
    // A queued run is cancelled without sending.
    s.json(["run", "add", "@team", "Second"]);
    expect(s.json(["run", "cancel", "2"]).run.state).toBe("cancelled");
    s.json(["run", "step", "2"]);
    expect(s.state().messages).toHaveLength(5);
    expect(s.json(["run", "list"]).map((e: any) => e.run.state)).toEqual([
      "completed",
      "cancelled",
    ]);
  });

  test("a changed group or lead before the first send stops the run unsent", () => {
    const s = setup();
    s.json(["run", "add", "@team", "First"]);
    s.json(["run", "add", "@team", "Second"]);
    const file = join(s.home, "groups", "team.yaml");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("lead: alex", "lead: max"));
    s.run(["run", "step", "1"]);
    expect(s.json(["run", "show", "1"]).run.state).toBe("failed");
    unlinkSync(file);
    s.run(["run", "step", "2"]);
    expect(["failed", "blocked"]).toContain(s.json(["run", "show", "2"]).run.state);
    writeFileSync(file, original);
    s.run(["run", "step", "2"]);
    expect(s.state().messages).toHaveLength(0);
  });
});

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });
describe("project notes", () => {
  test("Friends in one project share notes; unrelated checkouts and private memory stay out", () => {
    const s = sandbox();
    s.setup();
    s.json(["create", "luna", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
    s.json(["remember", "max", "max-private-memory"]);
    const project = join(s.dir, "project");
    const other = join(s.dir, "other");
    for (const dir of [project, other]) {
      git(s.dir, "init", "-q", dir);
      git(dir, "commit", "-q", "--allow-empty", "-m", "base");
    }
    git(project, "remote", "add", "origin", "https://user:secret@git.example:8443/team/app.git");
    const at = (cwd: string, args: string[]) => {
      const r = spawnSync(bin, [...args, "--json"], { cwd, env: s.env({}), encoding: "utf8" });
      return { status: r.status, json: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
    };
    const added = at(project, ["notes", "add", "Use the staging database for tests"]);
    expect(added.status).toBe(0);
    expect(added.json.project.label).toBe("git.example:8443/team/app");
    expect(JSON.stringify(added.json)).not.toContain("secret");
    // A linked worktree of the same project sees the note.
    const linked = join(s.dir, "linked");
    git(project, "worktree", "add", "-q", linked);
    expect(at(linked, ["notes"]).json.entries).toHaveLength(1);
    expect(at(other, ["notes"]).json.entries).toHaveLength(0);
    expect(at(s.dir, ["notes"]).status).not.toBe(0);
    for (const friend of ["max", "luna"])
      expect(at(project, ["ask", friend, "hello"]).status).toBe(0);
    expect(at(other, ["ask", "luna", "elsewhere"]).status).toBe(0);
    const [maxPrompt, lunaPrompt, otherPrompt] = s.state().messages.map((m) => m.prompt);
    for (const prompt of [maxPrompt, lunaPrompt])
      expect(prompt).toContain("Use the staging database for tests");
    expect(lunaPrompt).not.toContain("max-private-memory");
    expect(otherPrompt).not.toContain("staging database");
    // An unreadable note is kept and blocks new work in its project only.
    const db = new Database(join(s.home, "projects.db"));
    db.run("UPDATE notes SET text = 'tampered'");
    db.close();
    expect(at(project, ["notes"]).status).toBe(4);
    expect(at(project, ["ask", "max", "blocked"]).status).toBe(4);
    expect(at(other, ["ask", "max", "fine"]).status).toBe(0);
    expect(s.state().messages).toHaveLength(4);
    const kept = new Database(join(s.home, "projects.db"), { readonly: true });
    expect(kept.query("SELECT text FROM notes").get()).toEqual({ text: "tampered" });
    kept.close();
    expect(at(project, ["notes", "remove", "1"]).status).toBe(0);
    expect(at(project, ["ask", "max", "unblocked"]).status).toBe(0);
  });
});

const held = async (s: ReturnType<typeof sandbox>, stage: string, args: string[]) => {
  writeFileSync(`${s.scenarioPath}.hold-${stage}`, "");
  const child = Bun.spawn([bin, ...args], {
    env: s.env({}),
    stdout: "pipe",
    stderr: "pipe",
  });
  await eventually(() => existsSync(`${s.scenarioPath}.${stage}-ready`), 9000);
  return child;
};
const inFlight = (view: any) =>
  view.plan.slots.filter((x: any) => ["sending", "running", "uncertain"].includes(x.state)).length;

describe("group run limits and races", () => {
  // Identical instructions for two members and no synthesis requested by the plan.
  const plan =
    "Plan\n```friends-assignments\n" +
    JSON.stringify({
      synthesize: false,
      assignments: [
        { member: "max", instructions: "check the idea" },
        { member: "luna", instructions: "check the idea" },
      ],
    }) +
    "\n```";
  const replies = [
    { match: "## Group @team", text: plan },
    { match: "## Final report", text: "final answer" },
    { match: "", text: "worker response" },
  ];
  const setup = (extra: Record<string, unknown> = {}) => {
    const s = sandbox({ replies, ...extra });
    s.setup();
    for (const f of ["luna", "backup"])
      s.json(["create", f, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
    s.json(["group", "create", "team", "--lead", "alex", "--members", "alex,max,luna,backup"]);
    return s;
  };
  test("--limit holds across step and bare resume; cancel stays member-scoped", async () => {
    const s = setup({ holdWorkers: ["max"] });
    s.json(["run", "add", "@team", "check", "--limit", "1", "--request-id", "capacity"]);
    const step = await held(s, "worker-max", ["run", "step", "1", "--json"]);
    // max's turn outlives the step; luna must not start while max is in flight.
    s.setScenario({ replies, faults: { await: "timeout" } });
    unlinkSync(`${s.scenarioPath}.hold-worker-max`);
    await step.exited;
    let view = s.json(["run", "show", "1"]);
    expect(inFlight(view)).toBe(1);
    expect(view.plan.slots[1]).toMatchObject({ member: "luna", attempts: [] });
    // `gettomo resume` on the run's lead keeps the run's cap.
    s.run(["resume", String(view.run.leadTask), "--timeout", "1"]);
    view = s.json(["run", "show", "1"]);
    expect(inFlight(view)).toBeLessThanOrEqual(1);
    expect(view.plan.slots[1]).toMatchObject({ member: "luna", attempts: [] });
    expect(s.state().messages.filter((m) => m.prompt.includes("check the idea"))).toHaveLength(1);
    // max's child has the same instructions; cancelling luna is still possible.
    s.json(["run", "cancel", "1", "luna"]);
    expect(s.json(["run", "show", "1"]).plan.slots[1].state).toBe("cancelled");
    // max finishes; the run stops at the cancelled assignment without a final report.
    s.setScenario({ replies });
    for (let i = 0; i < 3 && s.json(["run", "show", "1"]).run.state === "active"; i++)
      s.run(["run", "step", "1"]);
    view = s.json(["run", "show", "1"]);
    expect(view.run.state).toBe("blocked");
    expect(view.plan.slots.map((x: any) => x.state)).toEqual(["completed", "cancelled"]);
    expect(view.plan.synthesis).toBeNull();
    const report = s.json(["resume", String(view.run.leadTask)]);
    expect(report.assignments[1]).toMatchObject({
      outcome: "rejected",
      reason: "cancelled by the owner",
      child: null,
    });
    expect(s.state().messages.filter((m) => m.prompt.includes("check the idea"))).toHaveLength(1);
  }, 60000);

  test("a second step during an in-progress start does not fail the run, which ends with a forced final report", async () => {
    const s = setup({ holdStart: true });
    s.json(["run", "add", "@team", "overlap", "--limit", "1"]);
    const first = await held(s, "start", ["run", "step", "1", "--json"]);
    s.setScenario({ replies });
    // The overlapping step may wait or be refused, but it must not fail the run.
    s.run(["run", "step", "1"]);
    expect(s.json(["run", "show", "1"]).run.state).not.toMatch(/failed|blocked/);
    unlinkSync(`${s.scenarioPath}.hold-start`);
    await first.exited;
    for (let i = 0; i < 4 && s.json(["run", "show", "1"]).run.state !== "completed"; i++)
      s.run(["run", "step", "1"]);
    const view = s.json(["run", "show", "1"]);
    expect(view.run.state).toBe("completed");
    expect(view.plan.slots.map((x: any) => x.state)).toEqual(["completed", "completed"]);
    // The plan set synthesize: false; a queued run still ends with one final report.
    expect(view.plan.synthesis.status).toBe("completed");
    expect(s.state().messages.filter((m) => m.prompt.includes("## Final report"))).toHaveLength(1);
  }, 60000);

  test("a retry request id names one attempt even after the replacement fails", () => {
    const s = setup({ rejectWorkers: ["max", "backup"] });
    s.json(["run", "add", "@team", "retry", "--limit", "2"]);
    s.run(["run", "step", "1"]);
    expect(s.json(["run", "show", "1"]).plan.slots[0].state).toBe("failed");
    const retry = ["run", "retry", "1", "max", "--to", "backup", "--request-id", "owner-1"];
    s.run(retry);
    const attempts = () => s.json(["run", "show", "1"]).plan.slots[0].attempts.length;
    const after = attempts();
    expect(after).toBe(2);
    // The replacement failed; repeating the same request does not start a third attempt.
    s.run(retry);
    expect(attempts()).toBe(after);
    s.setScenario({ replies });
    s.run(retry);
    expect(attempts()).toBe(after);
    // A new request id is a new, deliberate retry.
    s.json(["run", "retry", "1", "max", "--to", "backup", "--request-id", "owner-2"]);
    expect(attempts()).toBe(after + 1);
    const view = s.json(["run", "show", "1"]);
    const chain: number[] = view.plan.slots[0].attempts;
    const sent = s.state().messages;
    const path = restoreV1Layout(s.home);
    const backup = readFileSync(path);
    // A replacement with a mismatched receipt must roll back DDL and backfill.
    {
      using damaged = new Database(path);
      damaged.query("UPDATE receipts SET agent_id='wrong' WHERE task_id=?").run(chain[2]!);
    }
    const broken = readFileSync(path);
    expect(s.run(["tasks"]).status).toBe(4);
    expect(readFileSync(path)).toEqual(broken);
    // Manual session repair records a linked session, leaving the original receipt intact.
    writeFileSync(path, backup);
    {
      using repaired = new Database(path);
      repaired
        .query(
          "INSERT INTO sessions(agent_id,host,friend,model,task_id,origin,created_at) SELECT 'manual-repair',host,friend,'test/model',id,'linked',created_at FROM tasks WHERE id=?",
        )
        .run(chain[2]!);
      repaired.query("UPDATE tasks SET agent_id='manual-repair' WHERE id=?").run(chain[2]!);
    }
    expect(s.json(["run", "show", "1"]).plan.slots[0].attempts).toEqual(chain);
    writeFileSync(path, backup);
    expect(s.json(["run", "show", "1"])).toEqual(view);
    const repeated = s.json([
      "run",
      "retry",
      "1",
      "max",
      "--to",
      "backup",
      "--request-id",
      "owner-2",
    ]);
    expect(repeated.result.task.id).toBe(chain[2]);
    expect(s.state().messages).toEqual(sent);
    using db = new Database(path, { readonly: true });
    expect(
      db.query("SELECT id,retry_of_id FROM tasks WHERE retry_of_id IS NOT NULL ORDER BY id").all(),
    ).toEqual([
      { id: chain[1], retry_of_id: chain[0] },
      { id: chain[2], retry_of_id: chain[1] },
    ]);
  }, 60000);

  test("a claimed assignment keeps its member after a crash and a roster change", async () => {
    const s = setup({ holdWorkers: ["luna"] });
    s.json(["run", "add", "@team", "crash", "--limit", "2"]);
    const step = await held(s, "worker-luna", ["run", "step", "1", "--json"]);
    step.kill("SIGKILL");
    await step.exited;
    unlinkSync(`${s.scenarioPath}.hold-worker-luna`);
    const file = join(s.home, "groups", "team.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace("alex,max,luna,backup", "alex,max,backup"),
    );
    const view = s.json(["run", "show", "1"]);
    const luna = view.plan.slots.find((x: any) => x.key === "luna");
    expect(luna).toMatchObject({ member: "luna" });
    expect(luna.attempts.length).toBe(1);
  }, 60000);
});

const planText = (plan: unknown) =>
  "Plan\n```friends-assignments\n" + JSON.stringify(plan) + "\n```";
const scenarioFor = (plan: unknown, extra: Record<string, unknown> = {}) => ({
  replies: [
    { match: "## Group @team", text: planText(plan) },
    { match: "## Final report", text: "final answer" },
    { match: "", text: "worker result" },
  ],
  ...extra,
});
const independent = {
  synthesize: true,
  assignments: [
    { member: "max", instructions: "check the idea" },
    { member: "luna", instructions: "review the idea" },
  ],
};
const setupQueuedGroup = (scenario: Record<string, unknown>) => {
  const s = sandbox(scenario);
  s.setup();
  for (const f of ["luna", "backup"])
    s.json(["create", f, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
  s.json(["group", "create", "team", "--lead", "alex", "--members", "alex,max,luna,backup"]);
  return s;
};
const runFromCheckout = (s: ReturnType<typeof sandbox>, cwd: string, args: string[]) =>
  spawnSync(bin, args, { cwd, env: s.env({}), encoding: "utf8", timeout: 30_000 });
const countDelegated = (s: ReturnType<typeof sandbox>) =>
  s.state().messages.filter((m) => !m.prompt.includes("## Group @team")).length;

const retryRunCommand = (key: string) => [
  "run",
  "retry",
  "1",
  key,
  "--to",
  "luna",
  "--request-id",
  "idem",
];

describe("queued runs own their conversation", () => {
  test("a run cancelled while its lead plans sends nothing, even through a bare resume", () => {
    const s = setupQueuedGroup(scenarioFor(independent, { faults: { await: "timeout" } }));
    s.json(["run", "add", "@team", "cancel me"]);
    const lead = s.json(["run", "step", "1"]).run.leadTask;
    s.json(["run", "cancel", "1"]);
    s.setScenario(scenarioFor(independent));
    s.run(["resume", String(lead)]);
    s.run(["run", "step", "1"]);
    expect(countDelegated(s)).toBe(0);
    const view = s.json(["run", "show", "1"]);
    expect(view.run.state).toBe("cancelled");
    expect(view.plan.slots.map((x: any) => x.state)).toEqual(["cancelled", "cancelled"]);
    expect(view.plan.synthesis).toBeNull();
  });

  test("a manual request ID cannot claim a queued run's lead request", () => {
    const s = setupQueuedGroup(scenarioFor(independent));
    const manual = s.json(["ask", "@team", "same words", "--request-id", "run:shared"]);
    s.json(["run", "add", "@team", "same words", "--request-id", "shared"]);
    const step = s.json(["run", "step", "1"]);
    expect(step.run.leadTask).not.toBe(manual.task.id);
    expect(s.json(["task", String(step.run.leadTask)]).task.requestScope).toBe("run:@team");
  });

  test("a bare resume from another checkout settles the run in its own project", () => {
    const s = setupQueuedGroup(scenarioFor(independent, { faults: { await: "timeout" } }));
    const [a, b] = ["a", "b"].map((name) => {
      const dir = join(s.dir, name);
      git(s.dir, "init", "-q", dir);
      git(dir, "commit", "-q", "--allow-empty", "-m", "base");
      expect(
        runFromCheckout(s, dir, ["notes", "add", `NOTE_FROM_${name.toUpperCase()}`]).status,
      ).toBe(0);
      return dir;
    });
    expect(runFromCheckout(s, a!, ["run", "add", "@team", "plan here"]).status).toBe(0);
    const lead = JSON.parse(runFromCheckout(s, a!, ["run", "step", "1", "--json"]).stdout).run
      .leadTask;
    s.setScenario(scenarioFor(independent));
    runFromCheckout(s, b!, ["resume", String(lead)]);
    const workers = s.state().messages.filter((m) => m.prompt.includes("check the idea"));
    expect(workers.length).toBeGreaterThan(0);
    for (const m of workers) {
      expect(m.prompt).toContain("NOTE_FROM_A");
      expect(m.prompt).not.toContain("NOTE_FROM_B");
    }
  });

  test("an unconfirmed assignment stops the run until it is confirmed, then the run finishes", () => {
    const s = setupQueuedGroup(scenarioFor(independent, { faults: { await: "timeout" } }));
    s.json(["run", "add", "@team", "uncertain", "--limit", "1"]);
    s.json(["run", "step", "1"]);
    s.setScenario(
      scenarioFor(independent, { faults: { start: "uncertain-after", inspect: "unavailable" } }),
    );
    let view = s.json(["run", "step", "1"]);
    // The unconfirmed worker holds the only slot; the run reports it instead of waiting.
    expect(view.run.state).toBe("uncertain");
    const sent = countDelegated(s);
    s.setScenario(scenarioFor(independent));
    s.run(["run", "step", "1"]);
    expect(countDelegated(s)).toBe(sent);
    s.run(["resume", String(view.plan.slots[0].taskId)]);
    for (let i = 0; i < 4 && s.json(["run", "show", "1"]).run.state !== "completed"; i++)
      s.run(["run", "step", "1"]);
    view = s.json(["run", "show", "1"]);
    expect(view.run.state).toBe("completed");
    expect(s.state().messages.filter((m) => m.prompt.includes("check the idea"))).toHaveLength(1);
  }, 60000);

  test("capability slots with identical instructions keep their own claims after a crash", async () => {
    const plan = {
      synthesize: true,
      assignments: [
        { capability: "api", instructions: "same task", dependsOn: ["backup"] },
        { capability: "ui", instructions: "same task" },
        { member: "backup", instructions: "prerequisite" },
      ],
    };
    const s = setupQueuedGroup(scenarioFor(plan, { holdWorkers: ["luna", "backup"] }));
    for (const [f, d] of [
      ["max", "api ui"],
      ["luna", "ui"],
      ["backup", "build"],
    ])
      s.json(["set", f!, "description", d!]);
    s.json(["run", "add", "@team", "slots", "--limit", "3"]);
    for (const w of ["luna", "backup"]) writeFileSync(`${s.scenarioPath}.hold-worker-${w}`, "");
    const step = Bun.spawn([bin, "run", "step", "1", "--json"], {
      env: s.env({}),
      stdout: "pipe",
      stderr: "pipe",
    });
    await eventually(
      () => ["luna", "backup"].every((w) => existsSync(`${s.scenarioPath}.worker-${w}-ready`)),
      9000,
    );
    step.kill("SIGKILL");
    await step.exited;
    for (const w of ["luna", "backup"]) unlinkSync(`${s.scenarioPath}.hold-worker-${w}`);
    const file = join(s.home, "groups", "team.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("  - luna\n", ""));
    s.setScenario(scenarioFor(plan));
    s.run(["run", "step", "1"]);
    const view = s.json(["run", "show", "1"]);
    expect(view.plan.slots.map((x: any) => [x.key, x.member])).toEqual([
      ["api", "max"],
      ["ui", "luna"],
      ["backup", "backup"],
    ]);
    const ui = view.plan.slots[1];
    expect(ui.attempts).toHaveLength(1);
    // The api slot waits for its prerequisite and never adopts luna's claim.
    expect(view.plan.slots[0].taskId).toBeNull();
  }, 60000);

  test("a repeated retry request returns its failed attempt by member or slot key", () => {
    const plan = {
      synthesize: true,
      assignments: [{ capability: "api", instructions: "build it" }],
    };
    const s = setupQueuedGroup(scenarioFor(plan, { rejectWorkers: ["max", "luna"] }));
    for (const f of ["max", "luna"]) s.json(["set", f, "description", "api"]);
    s.json(["run", "add", "@team", "retry"]);
    s.run(["run", "step", "1"]);
    const attempts = () => s.json(["run", "show", "1"]).plan.slots[0].attempts.length;
    expect(attempts()).toBe(1);
    const first = s.run(retryRunCommand("max"));
    expect(attempts()).toBe(2);
    s.setScenario(scenarioFor(plan));
    for (const key of ["max", "api", "luna"]) {
      const again = s.run(retryRunCommand(key));
      expect(again.status).toBe(first.status);
      expect(again.stderr).toContain("was not delivered");
      expect(attempts()).toBe(2);
    }
    s.json(["run", "retry", "1", "api", "--to", "luna", "--request-id", "idem-2"]);
    expect(attempts()).toBe(3);
  });
});

test("daemon start switches canonical project directories and is idempotent", async () => {
  const s = sandbox();
  s.setup();
  const secondDir = realpathSync(mkdtempSync(join(s.dir, "second-")));
  const runInSecond = (...args: string[]) =>
    spawnSync(bin, ["daemon", ...args], { cwd: secondDir, env: s.env({}), encoding: "utf8" });
  try {
    const first = s.json(["daemon", "start"]);
    expect(s.json(["daemon", "status"])).toMatchObject({
      cwd: realpathSync(s.dir),
      pid: first.pid,
    });
    const switchRun = runInSecond("start", "--json");
    expect(switchRun.status, switchRun.stderr).toBe(0);
    const second = JSON.parse(switchRun.stdout);
    expect(second).toMatchObject({
      running: true,
      cwd: secondDir,
      switchedFrom: realpathSync(s.dir),
    });
    expect(second.pid).not.toBe(first.pid);
    await eventually(() => {
      try {
        process.kill(first.pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    });
    const repeat = JSON.parse(runInSecond("start", "--json").stdout);
    expect(repeat).toMatchObject({ cwd: secondDir, pid: second.pid });
    expect(repeat.switchedFrom).toBeUndefined();
    const back = s.run(["daemon", "start"]);
    expect(back.status, back.stderr).toBe(0);
    expect(back.stdout).toStartWith("Switched GetTomo daemon to " + s.dir + " (PID ");
    expect(back.stdout).toContain("\nProject: " + s.dir);
  } finally {
    s.run(["daemon", "stop"]);
  }
  expect(s.json(["daemon", "status"])).toMatchObject({ running: false, cwd: null, pid: null });
  const file = join(s.home, "coordinator.db");
  const db = new Database(file);
  db.run("UPDATE control SET cwd=?", [s.dir + "\ninvalid"]);
  db.close();
  const before = readFileSync(file);
  expect(s.run(["daemon", "start"]).status).toBe(4);
  expect(readFileSync(file)).toEqual(before);
});

function coordinatorLockFixture() {
  const s = sandbox();
  expect(s.json(["daemon", "status"]).running).toBe(false);
  const db = new Database(join(s.home, "coordinator.db"));
  db.run("PRAGMA busy_timeout=1000");
  const lock = new Database(join(s.home, "coordinator.lock"));
  const oldCwd = join(s.dir, "old-project");
  db.run("UPDATE control SET instance='held', pid=123, cwd=?", [oldCwd]);
  lock.run("BEGIN IMMEDIATE");
  const stopRequested = () =>
    db.query<{ stopped: number }, []>("SELECT stopped FROM control").get()?.stopped === 1;
  const close = () => {
    lock.close();
    db.close();
  };
  return { s, db, oldCwd, stopRequested, close };
}

test("daemon stop and folder switches expire under coordinator database contention", async () => {
  await Promise.all(
    ["start", "stop"].map(async (action) => {
      const { s, db, stopRequested, close } = coordinatorLockFixture();
      const start = performance.now();
      const result = s.runAsync(["daemon", action]);
      try {
        await eventually(stopRequested);
        db.run("BEGIN IMMEDIATE");
        const done = await result;
        const elapsed = performance.now() - start;
        expect(done.status).toBe(5);
        expect(done.stderr).toContain("Stop is pending");
        expect(elapsed).toBeGreaterThanOrEqual(12_000);
        expect(elapsed).toBeLessThan(15_000);
        expect(db.query("SELECT instance, stopped FROM control").get()).toEqual({
          instance: "held",
          stopped: 1,
        });
      } finally {
        close();
        await result;
      }
    }),
  );
});

test.each(["same", "third", "legacy"])(
  "daemon start detects a concurrent %s directory after lock contention",
  async (winner) => {
    const { s, db, oldCwd, stopRequested, close } = coordinatorLockFixture();
    const cwd =
      winner === "same" ? s.dir : winner === "third" ? join(s.dir, "third-project") : null;
    const started = performance.now();
    const run = s.runAsync(["daemon", "start", "--json"]);
    try {
      await eventually(stopRequested);
      db.run("BEGIN IMMEDIATE");
      try {
        db.run("UPDATE control SET instance='replacement', pid=456, cwd=?, stopped=0", [cwd]);
        await Bun.sleep(650);
      } finally {
        db.run("COMMIT");
      }
      const result = await run;
      expect(performance.now() - started).toBeLessThan(6000);
      if (winner === "same") {
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          running: true,
          cwd,
          pid: 456,
          switchedFrom: oldCwd,
        });
      } else {
        expect(result.status).toBe(5);
        expect(result.stderr + result.stdout).toContain(
          "Another GetTomo daemon started in " + (cwd ?? "another directory"),
        );
      }
      expect(db.query("SELECT instance, stopped FROM control").get()).toEqual({
        instance: "replacement",
        stopped: 0,
      });
    } finally {
      close();
      await run;
    }
  },
);

describe("built CLI --color and rich format modes", () => {
  test("preserves piped plain parity and honors --color always/never/auto, COLORTERM, NO_COLOR, --version, and panel --json sanitization", () => {
    const s = sandbox({ replies: [{ match: "", text: "Fixed **login** redirect." }] });
    s.setup();

    // 1. Piped plain output has zero ANSI escapes and preserves classic Turn format
    const plainAsk = s.run(["ask", "max", "Check redirect"]);
    expect(plainAsk.status).toBe(0);
    expect(plainAsk.stdout).not.toContain("\x1b");
    expect(plainAsk.stdout).toBe("Task #1 → max: completed\n    Fixed **login** redirect.\n");

    const plainTasks = s.run(["tasks"]);
    expect(plainTasks.status).toBe(0);
    expect(plainTasks.stdout).not.toContain("\x1b");

    // 2. --color always enables rich ⏺ hierarchy and ANSI-16 by default, TrueColor with COLORTERM=truecolor
    const ansiAsk = s.run(["ask", "max", "Check redirect again", "--color", "always"]);
    expect(ansiAsk.status).toBe(0);
    expect(ansiAsk.stdout).toContain("\x1b[32m⏺\x1b[0m");
    expect(Bun.stripANSI(ansiAsk.stdout)).toBe(
      "⏺ max #2 · completed\n  Fixed **login** redirect.\n",
    );
    expect(ansiAsk.stderr).toBe("");

    const tcTasks = s.run(["tasks", "--color=always"], { COLORTERM: "truecolor" });
    expect(tcTasks.status).toBe(0);
    expect(tcTasks.stdout).toContain("\x1b[38;2;117;226;193mcompleted\x1b[0m");

    const tcTaskDetail = s.run(["task", "1", "--color", "always"], { COLORTERM: "truecolor" });
    expect(tcTaskDetail.status).toBe(0);
    expect(Bun.stripANSI(tcTaskDetail.stdout)).toContain("⏺ max #1 · completed\n  ⎿  Kind:");

    // 3. --color never and NO_COLOR=1 with --color auto suppress all ANSI escapes even under FORCE_COLOR
    const neverList = s.run(["list", "--color", "never"], {
      FORCE_COLOR: "3",
      COLORTERM: "truecolor",
    });
    expect(neverList.status).toBe(0);
    expect(neverList.stdout).not.toContain("\x1b");

    const noColorAuto = s.run(["--help", "--color", "auto"], {
      NO_COLOR: "1",
      FORCE_COLOR: "3",
      COLORTERM: "truecolor",
    });
    expect(noColorAuto.status).toBe(0);
    expect(noColorAuto.stdout).not.toContain("\x1b");

    // 4. --version always emits bare version text with zero ANSI bytes while still validating --color
    const verAlways = s.run(["--version", "--color", "always"], {
      FORCE_COLOR: "3",
      COLORTERM: "truecolor",
    });
    expect(verAlways.status).toBe(0);
    expect(verAlways.stdout).not.toContain("\x1b");
    expect(verAlways.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    // 5. Invalid --color value exits 2; panel --json sanitizes the error without echoing flag value or ANSI bytes
    const rainbow = s.run(["tasks", "--color", "rainbow"]);
    expect(rainbow.status).toBe(2);
    expect(rainbow.stderr).toContain("option --color must be auto, always or never");

    const rainbowVersion = s.run(["--version", "--color", "rainbow"]);
    expect(rainbowVersion.status).toBe(2);
    expect(rainbowVersion.stderr).toContain("option --color must be auto, always or never");

    const panelRainbow = s.run(["panel", "--json", "--color", "rainbow-secret"], {
      FORCE_COLOR: "3",
      COLORTERM: "truecolor",
    });
    expect(panelRainbow.status).toBe(2);
    expect(JSON.parse(panelRainbow.stdout)).toEqual({
      error: { code: "usage", message: "Invalid panel arguments." },
    });
    expect(panelRainbow.stdout + panelRainbow.stderr).not.toContain("rainbow-secret");
    expect(panelRainbow.stdout + panelRainbow.stderr).not.toContain("\x1b");
  });
});
