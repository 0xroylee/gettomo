import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assignmentPlan, bin, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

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
    rmSync(s.dir, { recursive: true, force: true });
  }
});

const runtime = { orca: "orca", rex: "rex" } as const;
const taskKind = { group: "group" } as const;
const rexEnv = {
  GETTOMO_REX_BIN: "/bin/sh",
  GETTOMO_CODEX_BIN: "/bin/sh",
  GETTOMO_CODEX_MODELS: "fixture-model",
};

test("Orca setup warns about a missing launcher while saving the offline roster", () => {
  const s = sandbox();
  try {
    const args = ["setup", "--yes", "--runtime", runtime.orca];
    const env = {
      GETTOMO_RUNTIME: runtime.orca,
      GETTOMO_ORCA_BIN: join(s.dir, "missing-orca"),
      GETTOMO_CODEX_BIN: "/bin/sh",
      GETTOMO_CODEX_MODELS: "fixture-model",
    };
    const first = s.run(args, env);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("Teammates: alex, max");
    expect(first.stderr).toContain("Install the Orca CLI");
    expect(first.stderr).toContain("register");
    const json = s.run([...args, "--json"], env);
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).warnings).toContain(first.stderr.trim());
    const installed = s.run([...args, "--json"], { ...env, GETTOMO_ORCA_BIN: "/bin/sh" });
    expect(installed.status).toBe(0);
    expect(JSON.parse(installed.stdout).warnings).toEqual([]);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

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
    rmSync(s.dir, { recursive: true, force: true });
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
    "const runtimeKind = selected?.runtime ?? resolveRuntime(parsed, io, homeConfig);";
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
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test.each(["runs.db", "projects.db", "slack.db", "discord.db", "telegram.db"])(
  "setup refuses unreadable %s before writing defaults or profiles",
  (file) => {
    const s = sandbox();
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
      rmSync(s.dir, { recursive: true, force: true });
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
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("an invalid model leaves the saved config and its selected runtime untouched", () => {
  const s = sandbox();
  try {
    mkdirSync(s.home);
    const config = join(s.home, "config.yaml");
    writeFileSync(config, "# keep the original text\nruntime: orca\n");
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
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test.each(["friends/alex/friend.yaml", "groups/engineering.yaml"])(
  "home and channel setup refuse a damaged team record at %s",
  (file) => {
    const s = sandbox();
    try {
      s.setup();
      const path = join(s.home, file);
      writeFileSync(path, "name: [");
      for (const command of [
        ["setup", "--runtime", "rex"],
        ["telegram", "setup", "--owner", "123"],
      ]) {
        expect(s.json([...command, "--yes"], 4).error.code).toBe("blocked");
        expect(readFileSync(path, "utf8")).toBe("name: [");
      }
      expect(existsSync(join(s.home, "config.yaml"))).toBe(false);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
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
    const result = s.json(["setup", "--yes", "--runtime", "orca"], 4);
    expect(result.error.message).toContain("coordinator.db");
    expect(readFileSync(config)).toEqual(originalConfig);
    expect(readFileSync(coordinator)).toEqual(originalDb);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("damaged command settings block setup and stay intact", () => {
  const s = sandbox();
  try {
    mkdirSync(s.home);
    const path = join(s.home, "commands.yaml");
    const damaged = "tasks: {enabled: false,\n  enabled: true}\n";
    writeFileSync(path, damaged, { mode: 0o600 });
    for (const command of [
      ["setup", "--runtime", "rex"],
      ["slack", "setup"],
      ["discord", "setup"],
      ["telegram", "setup"],
    ]) {
      expect(s.json([...command, "--yes"], 4).error.message).toContain("Unreadable commands.yaml");
    }
    expect(readFileSync(path, "utf8")).toBe(damaged);
    if (process.platform !== "win32") {
      writeFileSync(path, "tasks: {enabled: false}\n", { mode: 0o600 });
      for (const mode of [0o700, 0o400]) {
        chmodSync(path, mode);
        expect(s.json(["setup", "--yes", "--runtime", "rex"], 4).error.code).toBe("blocked");
        expect(s.json(["telegram", "setup", "--yes"], 4).error.code).toBe("blocked");
      }
    }
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
