import { experimental } from "../../apps/cli/src/experimental.ts";
import {
  retiredRuntime,
  status as taskStatus,
  runState,
  runtimeName,
  orcaWorkRemoved,
} from "../../packages/core/src/index.ts";
import { removeTestDir } from "../support/tmp.ts";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assignmentPlan, bin, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

test("setup, plugin and bridge help explain the Discord opt-in", () => {
  const s = sandbox();
  try {
    for (const command of ["setup", "plugin", "bridge", "daemon"]) {
      const help = s.run([command, "--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("GETTOMO_EXPERIMENTAL=" + experimental.discord);
    }
  } finally {
    removeTestDir(s.dir);
  }
});

test("setup guards non-TTY, JSON, and damaged config before changing it", () => {
  const s = sandbox();
  try {
    expect(s.run(["setup"]).status).toBe(2);
    expect(s.json(["setup"], 2).error.message).toContain("--json requires");
    mkdirSync(s.home);
    const config = join(s.home, "config.yaml");
    const damaged = Buffer.from([255, 8, 0]);
    writeFileSync(config, damaged);
    expect(s.json(["setup", "--yes", "--runtime", "rex"], 4).error.code).toBe("blocked");
    expect(readFileSync(config)).toEqual(damaged);
  } finally {
    removeTestDir(s.dir);
  }
});

const runtime = { rex: "rex" } as const;
const taskKind = { group: "group" } as const;
const rexEnv = {
  GETTOMO_REX_BIN: "/bin/sh",
  GETTOMO_CODEX_BIN: "/bin/sh",
  GETTOMO_CODEX_MODELS: "fixture-model",
};

test("README quick start shows the starter team, delegated task and final report", () => {
  const testScript = "bun test";
  const answer = `The test command is ${testScript}.`;
  const s = sandbox({
    replies: [
      { match: "## Final report", text: answer },
      {
        match: "## Group @engineering",
        text: assignmentPlan([
          { member: "max", instructions: "Read scripts.test in package.json" },
        ]),
      },
      { match: "## Assignment from alex", text: testScript },
    ],
  });
  try {
    writeFileSync(join(s.dir, "package.json"), JSON.stringify({ scripts: { test: testScript } }));
    // Use the fixture model catalog for setup and the scripted runtime for all agent turns.
    const setup = s.run(["setup", "--yes", "--runtime", runtime.rex], rexEnv);
    expect(setup.status).toBe(0);
    expect(setup.stdout).toContain("Teammates: alex, max");
    expect(setup.stdout).toContain("Teams: @engineering");
    const readme = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");
    const prompt = readme.match(/^npx gettomo@latest ask @engineering "([^"\n]+)"$/m)?.[1];
    if (!prompt) throw new Error("Missing README team prompt");
    const ask = s.run(["ask", "@engineering", prompt]);
    expect(ask.status).toBe(0);
    expect(ask.stdout).toContain(answer);
    expect(readme).toContain("```console\n" + ask.stdout + "```");
    expect(s.state().messages.at(-1)?.prompt).toContain(testScript);
    const tasks = s.run(["tasks"]);
    expect(tasks.stdout).toContain("TEAMMATE");
    expect(tasks.stdout).toMatch(/#1\s+team\s+@engineering\s+alex/);
    expect(tasks.stdout).toMatch(/#2\s+delegated\s+max\s+max/);
    expect(s.json(["task", "1"]).task).toMatchObject({ kind: taskKind.group, friend: "alex" });
  } finally {
    removeTestDir(s.dir);
  }
});

test("setup bootstraps Rex, keeps existing memory and starts the daemon only on request", () => {
  const s = sandbox();
  const observedChild = join(s.dir, "daemon-child.json");
  const executable = join(s.dir, "setup.js");
  const project = join(s.dir, "project");
  mkdirSync(project);
  const bundled = readFileSync(bin, "utf8");
  const contextMarker =
    "const runtimeKind = selected?.runtime ?? resolveRuntime(parsed, io, defaults);";
  expect(bundled).toContain(contextMarker);
  writeFileSync(
    executable,
    bundled.replace(
      contextMarker,
      contextMarker +
        `
    if (process.argv.slice(2, 4).join(" ") === "daemon run") {
      Bun.write(${JSON.stringify(observedChild)}, JSON.stringify({
        cwd: process.cwd(), runtime: runtimeKind,
        inheritedRuntime: process.env.GETTOMO_RUNTIME ?? null
      }));
    }`,
    ),
  );
  const invoke = (args: string[]) =>
    Bun.spawnSync(["bun", executable, ...args], {
      cwd: project,
      env: { PATH: process.env["PATH"], HOME: s.dir, GETTOMO_HOME: s.home, ...rexEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
  const setup = (...args: string[]) => {
    const result = invoke(["setup", "-y", "--json", ...args]);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  try {
    const first = setup("--runtime", runtime.rex);
    expect(
      first.friends.map((friend: { name: string; model: string }) => [friend.name, friend.model]),
    ).toEqual([
      ["alex", "codex/fixture-model"],
      ["max", "codex/fixture-model"],
    ]);
    expect(first.groups[0].name).toBe("engineering");
    expect(first.daemon.running).toBe(false);
    const memory = join(s.home, "friends", "alex", "MEMORY.md");
    writeFileSync(memory, "# Memory\n\nKeep this.\n");
    const second = setup("--start-daemon");
    expect(second.action).toBe("kept");
    expect(second.daemon.running).toBe(true);
    expect(readFileSync(memory, "utf8")).toBe("# Memory\n\nKeep this.\n");
    expect(JSON.parse(readFileSync(observedChild, "utf8"))).toEqual({
      cwd: project,
      runtime: "rex",
      inheritedRuntime: null,
    });
  } finally {
    expect(invoke(["daemon", "stop"]).exitCode).toBe(0);
    removeTestDir(s.dir);
  }
});

test("setup skips damaged Discord state and omits the pairing suggestion", () => {
  const s = sandbox();
  try {
    mkdirSync(s.home);
    const file = join(s.home, "discord.db");
    writeFileSync(file, "damaged database", { mode: 0o600 });
    const result = s.run(["setup", "--yes", "--runtime", runtime.rex], rexEnv);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.toLowerCase()).not.toContain(experimental.discord);
    expect(readFileSync(file, "utf8")).toBe("damaged database");
  } finally {
    removeTestDir(s.dir);
  }
});

test.each(["runs.db", "projects.db", "slack.db", "discord.db"])(
  "setup refuses unreadable %s before writing defaults or profiles",
  (file) => {
    const s = sandbox(
      {},
      file === "discord.db" ? { GETTOMO_EXPERIMENTAL: experimental.discord } : {},
    );
    try {
      mkdirSync(s.home);
      const path = join(s.home, file);
      writeFileSync(path, "damaged database", { mode: 0o600 });
      const original = readFileSync(path);
      const result = s.json(["setup", "--yes", "--runtime", "rex"], 4);
      expect(result.error.code).toBe("blocked");
      expect(readFileSync(path)).toEqual(original);
      expect(existsSync(join(s.home, "config.yaml"))).toBe(false);
      expect(existsSync(join(s.home, "friends", "alex", "friend.yaml"))).toBe(false);
    } finally {
      removeTestDir(s.dir);
    }
  },
);

test("setup blocks damaged run and project note rows even outside their original checkout", () => {
  const s = sandbox();
  try {
    s.setup();
    expect(s.run(["run", "add", "@engineering", "fixture request"]).status).toBe(0);
    const runPath = join(s.home, "runs.db");
    const notesPath = join(s.home, "projects.db");
    const corrupt = (path: string, sql: string) => {
      const db = new Database(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      const bytes = readFileSync(path);
      expect(s.json(["setup", "--yes", "--runtime", "rex"], 4).error.code).toBe("blocked");
      expect(readFileSync(path)).toEqual(bytes);
    };
    corrupt(runPath, "UPDATE runs SET state='invalid'");
    rmSync(runPath);
    const project = join(s.dir, "notes-project");
    expect(Bun.spawnSync(["git", "init", "-q", project]).exitCode).toBe(0);
    expect(
      Bun.spawnSync(["bun", bin, "notes", "add", "fixture note"], {
        cwd: project,
        env: s.env({}),
        stdout: "pipe",
        stderr: "pipe",
      }).exitCode,
    ).toBe(0);
    corrupt(notesPath, "UPDATE notes SET text='edited without updating integrity'");
    expect(existsSync(join(s.home, "config.yaml"))).toBe(false);
  } finally {
    removeTestDir(s.dir);
  }
});

test("an invalid model leaves the saved config and its selected runtime untouched", () => {
  const s = sandbox();
  try {
    mkdirSync(s.home);
    const config = join(s.home, "config.yaml");
    writeFileSync(config, "# keep the original text\nruntime: herdr\n");
    const original = readFileSync(config);
    const result = s.run(
      ["setup", "--yes", "--runtime", "rex", "--model", "codex/missing", "--json"],
      {
        GETTOMO_CODEX_BIN: "/bin/sh",
        GETTOMO_CODEX_MODELS: "fixture",
      },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("has no model");
    expect(readFileSync(config)).toEqual(original);
  } finally {
    removeTestDir(s.dir);
  }
});

test.each(["friends/alex/friend.yaml", "groups/engineering.yaml"])(
  "home and channel setup refuse a damaged team record at %s",
  (file) => {
    const s = sandbox({}, { GETTOMO_EXPERIMENTAL: experimental.discord });
    try {
      s.setup();
      const path = join(s.home, file);
      writeFileSync(path, "name: [");
      for (const command of [
        ["setup", "--runtime", "rex"],
        ["discord", "setup", "--owner", "123"],
      ]) {
        expect(s.json([...command, "--yes"], 4).error.code).toBe("blocked");
        expect(readFileSync(path, "utf8")).toBe("name: [");
      }
      expect(existsSync(join(s.home, "config.yaml"))).toBe(false);
    } finally {
      removeTestDir(s.dir);
    }
  },
);

test("a damaged coordinator database blocks setup before rewriting saved defaults", () => {
  const s = sandbox();
  try {
    s.setup();
    const config = join(s.home, "config.yaml");
    const coordinator = join(s.home, "coordinator.db");
    writeFileSync(config, "{runtime: rex} # note, generated\n");
    writeFileSync(coordinator, "damaged coordinator", { mode: 0o600 });
    const originalConfig = readFileSync(config);
    const originalDb = readFileSync(coordinator);
    const result = s.json(["setup", "--yes", "--runtime", "rex"], 4);
    expect(result.error.message).toContain("coordinator.db");
    expect(readFileSync(config)).toEqual(originalConfig);
    expect(readFileSync(coordinator)).toEqual(originalDb);
  } finally {
    removeTestDir(s.dir);
  }
});

test("damaged command settings block setup and stay intact", () => {
  const s = sandbox({}, { GETTOMO_EXPERIMENTAL: experimental.discord });
  try {
    mkdirSync(s.home);
    const path = join(s.home, "commands.yaml");
    const damaged = "tasks: {enabled: false,\n  enabled: true}\n";
    writeFileSync(path, damaged, { mode: 0o600 });
    for (const command of [
      ["setup", "--runtime", "rex"],
      ["slack", "setup"],
      ["discord", "setup"],
    ]) {
      expect(s.json([...command, "--yes"], 4).error.message).toContain("Unreadable commands.yaml");
    }
    expect(readFileSync(path, "utf8")).toBe(damaged);
    if (process.platform !== "win32") {
      writeFileSync(path, "tasks: {enabled: false}\n", { mode: 0o600 });
      for (const mode of [0o700, 0o400]) {
        chmodSync(path, mode);
        expect(s.json(["setup", "--yes", "--runtime", "rex"], 4).error.code).toBe("blocked");
      }
    }
  } finally {
    removeTestDir(s.dir);
  }
});

test("removed Telegram command always directs owners to Slack", () => {
  const s = sandbox();
  for (const args of [["--help"], [], ["setup", "--yes"], ["--bad", "--json"], ["--version"]]) {
    const result = s.run(["telegram", ...args]);
    expect(result.stdout + result.stderr).toBe(
      "Telegram support was removed in 0.7.0. Run gettomo slack setup.\n",
    );
    expect(result.status).toBe(2);
  }
  for (const args of [["--help"], ["setup", "--help"], ["plugin", "--help"]])
    expect(s.run(args).stdout).not.toMatch(/telegram/i);
});

test("legacy Telegram pairing and plugin bindings stay untouched during setup and bridge startup", () => {
  const s = sandbox();
  const dir = join(s.home, "plugins", "team-manager");
  mkdirSync(dir, { recursive: true });
  const path = join(s.home, "telegram.db");
  const record = join(dir, "installed.json");
  const id = crypto.randomUUID();
  writeFileSync(
    record,
    JSON.stringify({
      name: "team-manager",
      version: "0.1.0",
      command: "today",
      enabled: false,
      generation: crypto.randomUUID(),
      digest: "0".repeat(64),
      bindings: { telegram: id },
    }),
  );
  // Schema produced by the 0.6.0 channel migrations. Keep the WAL open during the upgrade.
  using db = new Database(path);
  chmodSync(path, 0o600);
  db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE pairing(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL, team TEXT NOT NULL,bot TEXT NOT NULL,
 owner TEXT NOT NULL,botToken TEXT NOT NULL,appToken TEXT NOT NULL,dm TEXT,notify TEXT,
 since INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,heartbeat INTEGER NOT NULL DEFAULT 0,problem TEXT
, approvals INTEGER NOT NULL DEFAULT 0 CHECK(approvals IN(0,1)), suggestions INTEGER NOT NULL DEFAULT 0 CHECK(suggestions IN(0,1)), briefing TEXT, lastBriefing TEXT) STRICT;
CREATE TABLE bindings(channel TEXT PRIMARY KEY,target TEXT NOT NULL,share INTEGER NOT NULL,revision TEXT NOT NULL) STRICT;
CREATE TABLE messages(
 id INTEGER PRIMARY KEY, pairing TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,root TEXT NOT NULL,
 target TEXT NOT NULL, revision TEXT NOT NULL,prompt TEXT NOT NULL,task INTEGER,previous INTEGER,
 state TEXT NOT NULL DEFAULT 'queued',due INTEGER NOT NULL DEFAULT 0, command TEXT, anchor TEXT,
 UNIQUE(pairing,channel,stamp)
) STRICT;
CREATE INDEX conversation ON messages(pairing,channel,root,id);
CREATE INDEX pending ON messages(pairing,due) WHERE state IN ('queued','waiting','attention');
CREATE TABLE retired(team TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,
          PRIMARY KEY(team,channel,stamp)) STRICT;
CREATE TABLE notices(pairing TEXT NOT NULL,task INTEGER NOT NULL,at INTEGER NOT NULL,channel TEXT NOT NULL,
          PRIMARY KEY(pairing,task)) STRICT;
CREATE TABLE cards(
          token TEXT PRIMARY KEY,pairing TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,
          task INTEGER NOT NULL,request TEXT NOT NULL,fingerprint TEXT NOT NULL,expires INTEGER NOT NULL,
          channel TEXT,stamp TEXT,app TEXT,state TEXT NOT NULL,
          UNIQUE(pairing,task,request)
        ) STRICT;
CREATE INDEX cards_state ON cards(state);
CREATE TABLE replies(pairing TEXT,channel TEXT,stamp TEXT,root TEXT,PRIMARY KEY(pairing,channel,stamp)) STRICT;
CREATE TABLE polling(bot TEXT PRIMARY KEY,offset INTEGER NOT NULL) STRICT;
CREATE TABLE chat_turns(
  message INTEGER PRIMARY KEY,
  mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
  stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
  card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
  card_channel TEXT,
  card_stamp TEXT,
  card_app TEXT,
  card_digest TEXT,
  card_updated INTEGER NOT NULL DEFAULT 0,
  final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
  reaction TEXT,
  CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
  CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
) STRICT;
CREATE INDEX chat_cards ON chat_turns(card_stamp) WHERE card_stamp IS NOT NULL;
PRAGMA user_version=6;`);
  db.run(
    "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken,dm) VALUES(1,?,'123456','123456','777','123456:fake-test-token','','max')",
    [id],
  );
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  const files = [path, path + "-wal", path + "-shm", record];
  const before = files.map((f) => readFileSync(f));
  expect(s.json(["plugin", "list"])[0].channels).toEqual([]);
  expect(readFileSync(bin, "utf8").includes("api.telegram.org")).toBe(false);
  const setup = s.run(["setup", "--yes", "--runtime", runtime.rex], rexEnv);
  expect(setup.status, setup.stderr).toBe(0);
  try {
    s.json(["bridge", "start"]);
    expect(s.json(["bridge", "status"]).running).toBe(true);
    s.json(["slack", "status"]);
    const discordStatus = s.run([experimental.discord, "status", "--json"], {
      GETTOMO_EXPERIMENTAL: experimental.discord,
    });
    expect(discordStatus.status, discordStatus.stderr).toBe(0);
    expect(JSON.parse(discordStatus.stdout)).toMatchObject({ configured: false });
  } finally {
    s.json(["bridge", "stop"]);
  }
  expect(files.map((f) => readFileSync(f))).toEqual(before);
});

const removed =
  "Orca support was removed in 0.7.0. Choose another runtime in the SDK or with --runtime, GETTOMO_RUNTIME or FRIENDS_RUNTIME. To replace a saved default, run gettomo setup --runtime paseo.";
test("Orca selection fails through flags, environment, panel and bridge, and disappears from help", () => {
  const s = sandbox();
  const env = { HOME: s.dir, GETTOMO_HOME: s.home, PATH: process.env["PATH"] };
  for (const args of [
    ["sessions", "--all"],
    ["panel", "--json"],
    ["bridge", "start"],
    ["activity", "--json"],
    ["setup"],
    ["daemon", "run"],
    ["setup", "--yes"],
  ]) {
    for (const variable of ["GETTOMO_RUNTIME", "FRIENDS_RUNTIME", null]) {
      const result = spawnSync(bin, variable ? args : [...args, "--runtime", "orca"], {
        cwd: s.dir,
        env: variable ? { ...env, [variable]: "orca" } : env,
        encoding: "utf8",
        timeout: 5000,
      });
      expect(result.status, result.stderr).toBe(2);
      expect(result.stdout + result.stderr).toContain(removed);
    }
  }
  for (const args of [["--help"], ["setup", "--help"], ["plugin", "--help"], ["mcp", "--help"]])
    expect(s.run(args).stdout).not.toMatch(/orca/i);
});

test("an explicit Orca session stays frozen even when a scripted host has the same ID", () => {
  const s = sandbox({ host: retiredRuntime.orca + ":qa" });
  s.setup();
  const replay = ["ask", "max", "old work", "--request-id", "old-work"];
  const { task } = s.json(replay);
  {
    using db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE sessions SET runtime=? WHERE agent_id=?", [retiredRuntime.orca, task.agentId]);
  }
  expect(s.json(["resume", "1"]).task).toEqual(task);
  const sent = s.state().messages;
  for (const args of [
    ["resume", "1", "more"],
    ["link", "max", "--agent", task.agentId],
    ["link", "1", "--agent", task.agentId],
    replay,
    ["deliver", "preview", "1", "--check", "true"],
  ])
    expect(s.json(args, 5).error.message).toBe(orcaWorkRemoved);
  expect(s.state().messages).toEqual(sent);
  expect(s.json(["tasks"])).toHaveLength(1);
});

test("link cannot move a failed Orca task to a new session on the same host", () => {
  const host = retiredRuntime.orca + ":qa";
  const sessions = [{ id: "replacement", lastMessage: "Ready" }];
  const s = sandbox({ host, sessions, faults: { await: "error" } });
  s.setup();
  expect(s.run(["ask", "max", "old work"]).status).toBe(1);
  const before = s.json(["task", "1"]);
  expect(before.task.status).toBe(taskStatus.failed);
  {
    using db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE sessions SET runtime=? WHERE agent_id=?", [
      retiredRuntime.orca,
      before.task.agentId,
    ]);
  }
  s.setScenario({ host, sessions });
  const sent = s.state().messages;
  expect(s.json(["link", "1", "--agent", "replacement"], 5).error.message).toBe(orcaWorkRemoved);
  expect(s.json(["task", "1"])).toEqual(before);
  expect(s.json(["resume", "1", "more"], 5).error.message).toBe(orcaWorkRemoved);
  expect(s.state().messages).toEqual(sent);
});

test("a scripted host named orca:qa still owns its tasks and queued runs", () => {
  const host = retiredRuntime.orca + ":qa";
  const s = sandbox({ host });
  s.setup();
  const ask = ["ask", "max", "hi", "--request-id", "owned"];
  const first = s.json(ask).task;
  expect(first).toMatchObject({ host, status: taskStatus.completed });
  expect(s.json(ask).task.id).toBe(first.id);
  expect(s.json(["resume", "1", "more"]).task).toMatchObject({
    host,
    status: taskStatus.completed,
  });
  expect(s.json(["resume", "2"]).task.status).toBe(taskStatus.completed);
  expect(s.state().messages).toHaveLength(2);
  expect(s.json(["deliver", "preview", "2", "--check", "true"], 6).error.message).toContain(
    "the scripted runtime has no editable sessions",
  );
  const add = ["run", "add", "@engineering", "check", "--request-id", "queue"];
  expect(s.json(add).run).toMatchObject({ host, state: runState.queued });
  expect(s.json(add).run.id).toBe(1);
  expect(s.json(["run", "cancel", "1"]).run.state).toBe(runState.cancelled);
});

for (const scenario of [{ host: "other" }, { host: "orca:qa", faults: { host: "unavailable" } }]) {
  test(
    "recorded follow-up survives " + (scenario.faults ? "host discovery failure" : "a host change"),
    () => {
      const s = sandbox({ host: "orca:qa" });
      s.setup();
      s.json(["ask", "max", "hi"]);
      const { task } = s.json(["resume", "1", "more"]);
      expect(task.status).toBe(taskStatus.completed);
      s.setScenario(scenario);
      expect(s.json(["resume", "2"]).task).toEqual(task);
      expect(s.state().messages).toHaveLength(2);
    },
  );
}

test("unattended setup with no ready models fails identically on fresh and retired homes", () => {
  for (const args of [[], ["--runtime", runtimeName.paseo]]) {
    const outcomes = [false, true].map((retired) => {
      const s = sandbox();
      const config = join(s.home, "config.yaml");
      const original = "runtime: orca\npromptContextChars: 2048\n";
      if (retired) {
        mkdirSync(s.home);
        writeFileSync(config, original);
      }
      const result = spawnSync(bin, ["setup", "--yes", "--json", ...args], {
        cwd: s.dir,
        env: {
          HOME: s.dir,
          GETTOMO_HOME: s.home,
          PATH: process.env["PATH"],
          GETTOMO_PASEO_URL: "ws://127.0.0.1:9/ws",
        },
        encoding: "utf8",
      });
      if (retired) expect(readFileSync(config, "utf8")).toBe(original);
      return { code: result.status, response: JSON.parse(result.stdout) };
    });
    expect(outcomes[0]?.code).toBe(6);
    expect(outcomes[0]?.response).not.toHaveProperty("action");
    expect(outcomes[1]).toEqual(outcomes[0]);
  }
});

test("only setup replaces a retired Orca config and retains home settings", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "config.yaml");
  const original = "runtime: orca\npromptContextChars: 2048\n";
  writeFileSync(path, original);
  const run = (args: string[]) =>
    spawnSync(bin, args, {
      cwd: s.dir,
      env: {
        HOME: s.dir,
        GETTOMO_HOME: s.home,
        PATH: process.env["PATH"],
        GETTOMO_PASEO_URL: "ws://127.0.0.1:9/ws",
      },
      encoding: "utf8",
    });
  for (const args of [["sessions"], ["tasks"], ["bridge", "start"]]) {
    const result = run(args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(removed);
    expect(readFileSync(path, "utf8")).toBe(original);
  }
  const repair = run(["setup", "--yes", "--runtime", runtimeName.paseo]);
  expect(repair.status, repair.stderr).toBe(0);
  expect(Bun.YAML.parse(readFileSync(path, "utf8"))).toMatchObject({
    runtime: runtimeName.paseo,
    promptContextChars: 2048,
  });
  writeFileSync(path, original);
  const unattended = run(["setup", "--yes", "--json"]);
  expect(unattended.status).toBe(0);
  expect(JSON.parse(unattended.stdout)).toMatchObject({
    action: "kept",
    config: { runtime: runtimeName.paseo },
    warnings: ["Setup replaced the retired default with Paseo."],
  });
});

test("mixed Orca history stays readable and frozen through setup and bridge scans", async () => {
  const s = sandbox();
  s.setup();
  const host = "orca:" + crypto.randomUUID() + ":local";
  const replay = ["ask", "max", "legacy work", "--request-id", "old-request"];
  const old = s.json(replay).task;
  const legacy = s.json(["ask", "max", "legacy null"]).task;
  s.json(["ask", "max", "login redirect"]);
  s.json(["run", "add", "@engineering", "old queue"]);
  const runs = join(s.home, "runs.db");
  const terminal = join(s.home, "orca.db");
  writeFileSync(terminal, "old terminal data");
  {
    using db = new Database(join(s.home, "friends.db"));
    db.run("UPDATE tasks SET host=? WHERE id=?", [host, old.id]);
    db.run("UPDATE sessions SET host=?,runtime='orca' WHERE agent_id=?", [host, old.agentId]);
    db.run("UPDATE sessions SET runtime=NULL WHERE agent_id=?", [legacy.agentId]);
    const values = [host, old.agentId, 1, 1, "orca", new Date().toISOString()];
    db.run("INSERT INTO session_watches VALUES(?,?,?,?,?,?,?)", [
      ...values,
      new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex"),
    ]);
    using queue = new Database(runs);
    queue.run("UPDATE runs SET runtime='orca',host=?", [host]);
  }
  const files = () => [terminal, runs].map((file) => readFileSync(file));
  const before = files();
  expect(s.run(["setup", "--yes", "--runtime", runtime.rex], rexEnv).status).toBe(0);
  expect(s.json(["sessions"]).length).toBe(3);
  expect(s.json(["tasks"])).toHaveLength(3);
  expect(s.json(["task", "1"]).task.host).toBe(host);
  for (const args of [
    ["sessions", "--all"],
    ["sessions", "--live"],
    ["panel"],
    ["activity"],
    ["optimize"],
    ["route", "max", "login redirect"],
  ])
    s.json(args);
  expect(s.json(["resume", "1"]).task).toMatchObject({
    host,
    status: taskStatus.completed,
    result: old.result,
  });
  const sent = s.state().messages;
  for (const args of [
    replay,
    ["resume", "1", "more"],
    ["deliver", "preview", "1", "--check", "true"],
    ["run", "step", "1"],
    ["run", "cancel", "1"],
  ])
    expect(s.json(args, 5).error.message).toBe(orcaWorkRemoved);
  expect(s.state().messages).toEqual(sent);
  try {
    s.json(["bridge", "start", "--interval", "1"]);
    let status = s.json(["bridge", "status"]);
    for (let i = 0; i < 40 && !status.lastScan; i++) {
      await Bun.sleep(150);
      status = s.json(["bridge", "status"]);
    }
    expect(status).toMatchObject({ running: true, problem: null, lastScan: expect.any(Number) });
  } finally {
    s.json(["bridge", "stop"]);
  }
  expect(s.json(["run", "list"])[0].run).toMatchObject({ runtime: "orca", state: "queued" });
  expect(files()).toEqual(before);
});
