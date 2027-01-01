import { removeTestDir } from "../support/tmp.ts";
import { assignmentPlan, COORDINATOR_REPLY, sandbox } from "./cli-sandbox.ts";
import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  statSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { setup } from "./terminal-sandbox.ts";
import { delimiter, dirname, join } from "node:path";
import { call, initialize, initialized, mcp } from "./mcp-sandbox.ts";
import { changedFiles } from "../../packages/runtimes/src/worktree.ts";
import {
  preset,
  runtime as runtimeName,
  status as taskStatus,
} from "../../packages/sdk/src/index.ts";
import { paseoCodexEditMode as editMode, sessionAccess } from "../../packages/core/src/index.ts";
import { paseoDaemon } from "./paseo-daemon.ts";

const root = join(import.meta.dir, "../..");
const cli = join(root, "apps/cli/dist/gettomo.js");
beforeAll(() => {
  expect(Bun.spawnSync(["bun", "run", "build"], { cwd: join(root, "apps/cli") }).exitCode).toBe(0);
});

for (const runtime of ["orca", "herdr", "rex"]) {
  test(runtime + " MCP dispatch stays read-only even when the prompt requests edits", () => {
    const s = setup(runtime);
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const [, reply] = mcp(
      s.dir,
      { ...s.env, GETTOMO_RUNTIME: "paseo" },
      [
        initialize,
        initialized,
        call("ask", { target: "max", prompt: "--edit WRITE test", requestId: "read-only" }),
      ],
      ["--runtime", runtime],
    );
    expect(JSON.parse(reply.result.content[0].text).task.result).toBe("verified result");
    expect(s.calls()[0].args).toContain("read-only");
    expect(existsSync(join(s.dir, "a.txt"))).toBe(false);
  });
  test(runtime +
    " owns the model session across restart, duplicate worker launches and lost acknowledgements", () => {
    const s = setup(runtime);
    expect(s.ok(["models"]).find((p: any) => p.id === "codex").models[0].id).toBe("test-model");
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const ask = [
      "ask",
      "max",
      "private-login-redirect $(touch should-not-run)",
      "--request-id",
      "one",
    ];
    const first = s.ok(ask, { REPEAT: "1", LOST: "1" });
    expect(first.task.result).toBe("verified result");
    expect(s.ok(ask).task.id).toBe(first.task.id);
    expect(s.ok(["sessions", "--live"])[0]).toMatchObject({
      agentId: first.task.agentId,
      status: "idle",
    });
    expect(
      s.run(["resume", "1", "other", "--runtime", runtime === "rex" ? "orca" : "rex"]).exitCode,
    ).not.toBe(0);
    if (runtime === "herdr") {
      expect(
        s.run(["resume", "1", "wrong session"], { GETTOMO_HERDR_SESSION: "other" }).exitCode,
      ).toBe(5);
      expect(s.calls()).toHaveLength(1);
    }
    const again = s.ok(["resume", "1", "second"]);
    expect(again.task.agentId).toBe(first.task.agentId);
    expect(s.calls()).toHaveLength(2);
    expect(s.calls()[1].resume).toBe(s.calls()[0].sid);
    expect(readFileSync(s.log, "utf8")).not.toContain("private-login");
    expect(Bun.spawnSync(["test", "!", "-e", join(s.dir, "should-not-run")]).exitCode).toBe(0);
    expect(s.run(["resume", "2", "DRIFT"]).exitCode).not.toBe(0);
    expect(s.calls()).toHaveLength(3);
  }, 55000);
}
test("terminal group dispatch uses separate provider sessions, and a busy worker is never interrupted", () => {
  const s = setup("rex");
  s.ok(["create", "alex", "--model", "claude/sonnet", "--preset", "manager"]);
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  s.ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);
  const plan = s.ok(["ask", "@engineering", "inspect"]);
  expect(plan.assignments[0].child.task.result).toBe("verified result");
  expect(s.calls()[0].sid).not.toBe(s.calls()[1].sid);
  s.ok(["resume", "1", "HOLD", "--no-wait"]);
  expect(s.run(["resume", "1", "not now"]).exitCode).not.toBe(0);
  expect(s.ok(["resume", "3"]).task.result).toBe("verified result");
  expect(s.calls()[2].resume).toBe(s.calls()[0].sid);
  expect(s.calls()).toHaveLength(3);
}, 50000);
test("terminal failure before launch is retryable and unreadable state is preserved", () => {
  const s = setup("rex");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  const args = ["ask", "max", "test", "--request-id", "one"];
  expect(s.run(args, { REJECT: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(args).task.id).toBe(1);
  const path = join(s.home, "rex.db");
  const db = new Database(path);
  db.run("UPDATE turns SET session=?", [crypto.randomUUID()]);
  expect(s.run(["resume", "1", "do not send"]).exitCode).toBe(4);
  expect(s.ok(["tasks"])).toHaveLength(1);
  db.run("UPDATE turns SET state='damaged'");
  db.close();
  expect(s.run(["resume", "1", "do not send"]).exitCode).toBe(4);
  expect(s.calls()).toHaveLength(1);
  const read = new Database(path, { readonly: true });
  expect(read.query("SELECT state FROM turns").get()).toEqual({ state: "damaged" });
  read.close();
  unlinkSync(join(s.dir, "rex"));
}, 40000);

test("orca panel shows an unclaimed handoff in its workspace until the same request succeeds", () => {
  const s = setup("orca");
  const panel = ["panel"];
  const ask = ["ask", "max", "private handoff prompt", "--request-id", "unclaimed"];
  try {
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const empty = s.ok(panel);
    expect(empty).toEqual({
      targets: [{ name: "max", detail: "codex/test-model" }],
      sessions: [],
      receipt: null,
    });

    // The fixture acknowledges terminal creation without running the worker.
    const failed = s.run(ask, { UNCLAIMED: "1" });
    expect(failed.exitCode).toBe(6);
    expect(failed.stdout.toString()).toContain("No worker started.");
    const task = s.ok(["task", "1"]);
    expect(task.task).toMatchObject({ id: 1, status: "failed" });
    expect(task.receipt).toMatchObject({ status: "failed", attempts: 1 });
    expect(s.ok(["briefing"]).failed).toMatchObject([{ id: 1, status: "failed" }]);
    expect(s.ok(["inbox", "--all"])).toEqual([]);
    expect(s.run(["panel", "--thread", "1"]).exitCode).toBe(5);

    const launches = readFileSync(s.log, "utf8");
    const snapshot = s.ok(panel);
    expect(snapshot).toEqual({
      ...empty,
      dispatchFailures: [{ taskId: 1, status: "failed", action: "Inspect: gettomo task 1" }],
    });
    expect(JSON.stringify(snapshot)).not.toContain(ask[2]!);
    expect(JSON.stringify(snapshot)).not.toContain(s.dir);
    const otherWorkspace = join(s.dir, "other-workspace");
    mkdirSync(otherWorkspace);
    expect(s.ok(panel, {}, otherWorkspace)).toEqual(empty);
    expect(s.ok(panel, { ORCA_USER_DATA_PATH: otherWorkspace })).toEqual(empty);
    expect(readFileSync(s.log, "utf8")).toBe(launches);

    expect(s.ok(ask).task).toMatchObject({ id: 1, status: "completed" });
    expect(s.ok(["task", "1"]).receipt).toMatchObject({ status: "delivered", attempts: 2 });
    expect(s.ok(panel)).not.toHaveProperty("dispatchFailures");
    expect(s.calls()).toHaveLength(1);
  } finally {
    removeTestDir(s.dir);
  }
}, 45000);

test("detached coordinator keeps an explicit runtime override without sending prompts", async () => {
  const s = setup("orca");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  s.ok(["ask", "max", "hello", "--runtime", "rex"]);
  writeFileSync(join(s.home, "orca.db"), "damaged", { mode: 0o600 });
  try {
    s.ok(["daemon", "start", "--runtime", "rex", "--interval", "1"]);
    let status = s.ok(["daemon", "status"]);
    for (let i = 0; i < 40 && !status.lastScan; i++) {
      await Bun.sleep(150);
      status = s.ok(["daemon", "status"]);
    }
    expect(typeof status.lastScan).toBe("number");
    expect(status).toMatchObject({ running: true, problem: null });
    expect(s.calls()).toHaveLength(1);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 25000);

const ready = () => {
  const s = setup("rex");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  return s;
};
test("restore of a stale terminal database cannot redirect a later follow-up", () => {
  const s = ready();
  s.ok(["ask", "max", "start"]);
  s.ok(["resume", "1", "second"]);
  const db = new Database(join(s.home, "rex.db"));
  db.run("DELETE FROM turns WHERE seq=2");
  db.close();
  expect(s.run(["resume", "2", "never send"]).exitCode).toBe(4);
  expect(s.ok(["tasks"])).toHaveLength(2);
  expect(s.calls()).toHaveLength(2);
});
test("worker pins the caller's provider profile across terminal startup", () => {
  const s = ready();
  const profile = join(s.dir, "my config");
  s.ok(["ask", "max", "start"], { WRONG_PROFILE: "1", CODEX_HOME: profile });
  expect(s.calls()[0]).toMatchObject({ home: s.dir, profile });
});
test("a second agent cannot claim the same provider session", () => {
  const s = ready();
  const extra = { FIXED_ID: crypto.randomUUID() };
  s.ok(["ask", "max", "one"], extra);
  expect(s.run(["ask", "max", "two"], extra).exitCode).not.toBe(0);
  expect(s.ok(["task", "2"]).task.status).toBe("failed");
  expect(s.run(["resume", "2", "no"]).exitCode).not.toBe(0);
  expect(s.calls()).toHaveLength(2);
});
test("an existing truncated store stays empty and blocked", () => {
  const s = ready();
  const file = join(s.home, "rex.db");
  writeFileSync(file, "");
  expect(s.run(["models"]).exitCode).toBe(4);
  expect(readFileSync(file)).toHaveLength(0);
});
test("a partial second provider turn cannot replace a completed answer", () => {
  const s = ready();
  expect(s.run(["ask", "max", "first"], { EXTRA_TURN: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(["task", "1"]).task.result).toBeNull();
});
test("a rejected model before launch allows a corrected explicit retry", () => {
  const s = ready();
  const file = join(s.home, "friends/max/friend.yaml");
  const profile = readFileSync(file, "utf8");
  writeFileSync(file, profile.replace("codex/test-model", "other/test-model"));
  const ask = ["ask", "max", "one", "--request-id", "fix"];
  expect(s.run(ask).exitCode).not.toBe(0);
  expect(s.ok(["task", "1"]).receipt.status).toBe("failed");
  writeFileSync(file, profile);
  expect(s.ok(ask).task.id).toBe(1);
  expect(s.calls()).toHaveLength(1);
});

test("a late successful retry advances the session even when its task number is lower", () => {
  const s = ready();
  const { task } = s.ok(["ask", "max", "one"]);
  const args = ["resume", "1", "retry A", "--request-id", "retry-a"];
  expect(s.run(args, { REJECT: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(["resume", "1", "turn B"]).task.id).toBe(3);
  expect(s.ok(args).task.id).toBe(2);
  {
    using ledger = new Database(join(s.home, "friends.db"));
    const watch = [task.host, task.agentId, 1, 1, "rex", task.updatedAt] as const;
    const digest = createHash("sha256").update(JSON.stringify(watch)).digest("hex");
    ledger.run("INSERT INTO session_watches VALUES (?, ?, ?, ?, ?, ?, ?)", [...watch, digest]);
  }
  expect(s.ok(["activity"]).groups.recentlyFinished).toMatchObject([
    { taskId: 2, originTaskId: 1 },
  ]);
  expect(s.ok(["sessions", "--live"])[0]?.taskId).toBe(2);

  const path = join(s.home, "rex.db");
  const snapshot = readFileSync(path);
  const db = new Database(path);
  db.run("DELETE FROM turns WHERE seq=(SELECT MAX(seq) FROM turns)");
  db.close();
  expect(s.run(["resume", "2", "stale"]).exitCode).toBe(4);
  expect(s.calls()).toHaveLength(3);
  writeFileSync(path, snapshot);
  expect(s.ok(["resume", "2", "current"]).task.id).toBe(4);
  expect(s.calls()).toHaveLength(4);
}, 20000);

const gitWithEnv =
  (env = process.env) =>
  (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      {
        cwd,
        env,
      },
    );
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString().trim();
  };
const git = gitWithEnv();

// The detached CLI starts a fresh POSIX process group. The read-only terminal
// worker and fake provider inherit it, even if the CLI itself times out.
async function drainCliGroup(pid: number, env: Record<string, string>) {
  const hasLiveMembers = () => {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code !== "EPERM") throw error;
    }
    // macOS can return EPERM for a group containing only zombies.
    const ps = Bun.spawnSync(["ps", "-axo", "pgid=,stat="], { env, timeout: 2000 });
    if (ps.exitCode !== 0) throw new Error("Could not inspect the test CLI process group");
    return ps.stdout
      .toString()
      .split("\n")
      .some((line) => {
        const [group, state] = line.trim().split(/\s+/);
        return Number(group) === pid && state && !state.startsWith("Z");
      });
  };
  const waitForExit = async (ms: number) => {
    const deadline = performance.now() + ms;
    while (hasLiveMembers()) {
      if (performance.now() >= deadline) return false;
      await Bun.sleep(20);
    }
    return true;
  };
  if (await waitForExit(500)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
  if (!(await waitForExit(5000))) throw new Error("Test CLI process group did not exit");
}

test("Orca keeps overlapping cross-project asks, resumes and replays separate", async () => {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("Git is required for the terminal integration suite");
  const s = setup(runtimeName.orca);
  const delivery = { sent: "sent", alreadySent: "already-sent", delivered: "delivered" } as const;
  const markerFile = "marker.txt";
  const gate = join(s.dir, "project-a-gate");
  const providerCalls = join(s.dir, "provider-calls");
  const env = {
    ...s.env,
    PATH: [s.dir, dirname(process.execPath), dirname(gitBin), "/usr/bin", "/bin"].join(delimiter),
    GETTOMO_ORCA_BIN: join(s.dir, "orca"),
    GETTOMO_CODEX_BIN: join(s.dir, "codex"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "",
    TEST_PROJECT_MARKER: markerFile,
    TEST_PROVIDER_CALLS: providerCalls,
  };
  const localGit = gitWithEnv(env);
  const cleanup: Promise<void>[] = [];
  const start = (
    args: string[],
    cwd = s.dir,
    timeout = 28000,
    extra: Record<string, string> = {},
  ) => {
    const child = Bun.spawn([cli, ...args, "--json"], {
      cwd,
      env: { ...env, ...extra },
      detached: true,
      stdout: "pipe",
      stderr: "pipe",
      timeout,
      killSignal: "SIGKILL",
    });
    const drained = child.exited.then(() => drainCliGroup(child.pid, env));
    cleanup.push(drained);
    void drained.catch(() => {});
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const ok = async () => {
      const [[stdout, stderr], code] = await Promise.all([output, child.exited, drained]);
      expect(code, stderr + stdout).toBe(0);
      return JSON.parse(stdout);
    };
    return { child, ok };
  };
  const ok = (args: string[], cwd = s.dir) => start(args, cwd).ok();
  const requests = () => ({
    launches: readFileSync(s.log, "utf8").trim().split("\n"),
    turns: s.calls(),
    providerCalls: readFileSync(providerCalls, "utf8"),
  });
  try {
    const makeProject = (name: string) => {
      const cwd = join(s.dir, "project-" + name);
      const marker = "marker-" + name;
      const prefix = "cross-project:" + name;
      const prompt = "Read the project marker for " + name;
      mkdirSync(cwd);
      localGit(cwd, "init", "-q", "-b", "main", "--template=");
      writeFileSync(join(cwd, markerFile), marker + "\n");
      localGit(cwd, "add", markerFile);
      localGit(cwd, "commit", "-qm", "base");
      return {
        cwd,
        marker,
        prefix,
        prompt,
        ask: ["ask", "max", prompt, "--request-id", prefix + ":ask"],
      };
    };
    const a = makeProject("a");
    const b = makeProject("b");
    await ok(["create", "max", "--model", "codex/test-model", "--preset", preset.engineer]);

    // Keep A's provider inside its first turn until B's ask has returned a reply.
    writeFileSync(gate, "");
    const first = start([...a.ask, "--timeout", "50"], a.cwd, 55000, {
      TEST_PROJECT_GATE: gate,
    });
    const deadline = performance.now() + 15000;
    while (
      !existsSync(gate + ".ready") &&
      first.child.exitCode === null &&
      performance.now() < deadline
    )
      await Bun.sleep(20);
    expect(existsSync(gate + ".ready"), "Project A's provider did not start").toBe(true);
    expect(s.calls()).toMatchObject([{ cwd: a.cwd, resume: null }]);

    const bReport = await ok(b.ask, b.cwd);
    expect(bReport.task).toMatchObject({
      status: taskStatus.completed,
      result: b.marker + " initial",
    });
    expect(first.child.exitCode).toBeNull();
    unlinkSync(gate);
    const aReport = await first.ok();
    expect(aReport.task.id).not.toBe(bReport.task.id);
    expect(aReport.task.agentId).not.toBe(bReport.task.agentId);

    const started = requests();
    expect(started.turns).toHaveLength(2);
    expect(started.turns[0].sid).not.toBe(started.turns[1].sid);
    const projects = [
      { ...a, original: aReport },
      { ...b, original: bReport },
    ];
    const followups = [];
    for (const [index, { ask, cwd, marker, prefix, prompt, original }] of projects.entries()) {
      const turn = started.turns[index];
      expect(original).toMatchObject({
        delivery: delivery.sent,
        task: {
          friend: "max",
          requestId: prefix + ":ask",
          result: marker + " initial",
          status: taskStatus.completed,
        },
      });
      expect(original.workspace).toBeUndefined();
      expect(turn).toMatchObject({ cwd, home: s.dir, resume: null });
      expect(turn.prompt).toContain(prompt);
      expect(turn.args).toContain(sessionAccess.readOnly);

      const before = requests();
      expect(await ok(["resume", String(original.task.id)], cwd)).toMatchObject({
        delivery: delivery.alreadySent,
        task: original.task,
      });
      expect(requests()).toEqual(before);

      const followupPrompt = "Read the marker again for " + marker;
      const args = [
        "resume",
        String(original.task.id),
        followupPrompt,
        "--request-id",
        prefix + ":resume",
      ];
      const report = await ok(args, cwd);
      expect(report).toMatchObject({
        delivery: delivery.sent,
        task: {
          agentId: original.task.agentId,
          parentId: original.task.id,
          requestId: prefix + ":resume",
          result: marker + " follow-up",
          status: taskStatus.completed,
        },
      });
      expect(report.workspace).toBeUndefined();
      expect(s.calls()).toMatchObject([
        ...before.turns,
        {
          cwd,
          sid: turn.sid,
          resume: turn.sid,
          prompt: followupPrompt,
          args: expect.arrayContaining([sessionAccess.readOnly]),
        },
      ]);
      followups.push({ ask, cwd, original, args, report });
    }

    const finished = requests();
    expect(finished.turns).toHaveLength(4);
    // Orca routes read-only workers to the existing checkout via --worktree.
    const launchRoots = finished.launches.map((line) => {
      const args: string[] = JSON.parse(line);
      return args[args.indexOf("--worktree") + 1];
    });
    expect(launchRoots).toEqual([...projects, ...projects].map(({ cwd }) => "path:" + cwd));
    for (const { ask, cwd, original, args, report } of followups) {
      for (const [command, expected] of [
        [ask, original],
        [args, report],
      ] as const) {
        const task = ["task", String(expected.task.id)];
        const before = await ok(task, cwd);
        expect(before.receipt).toMatchObject({
          requestId: expected.task.requestId,
          taskId: expected.task.id,
          agentId: expected.task.agentId,
          status: delivery.delivered,
          attempts: 1,
        });
        const beforeReplay = requests();
        expect(await ok(command, cwd)).toMatchObject({
          delivery: delivery.alreadySent,
          task: expected.task,
        });
        expect(requests()).toEqual(beforeReplay);
        expect((await ok(task, cwd)).receipt).toEqual(before.receipt);
        expect(requests()).toEqual(finished);
      }
      expect(localGit(cwd, "status", "--porcelain")).toBe("");
    }
    expect(await ok(["tasks"])).toHaveLength(4);
  } finally {
    rmSync(gate, { force: true });
    const results = await Promise.allSettled(cleanup);
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    removeTestDir(s.dir);
  }
}, 120000);

// Editable sessions: a real Git repository, real worktrees and the real
// worker. Only terminal managers and model CLIs are fixtures.
function project(runtime: string, model = "codex/test-model") {
  const s = setup(runtime);
  const repo = join(s.dir, "project");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "committed\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "base");
  // Local work that must stay put.
  writeFileSync(join(repo, "a.txt"), "uncommitted\n");
  writeFileSync(join(repo, "local.txt"), "untracked\n");
  s.ok(["create", "max", "--model", model, "--preset", "engineer"]);
  const ok = (args: string[], extra: Record<string, string> = {}) => s.ok(args, extra, repo);
  const run = (args: string[], extra: Record<string, string> = {}) => s.run(args, extra, repo);
  const untouched = () => {
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("uncommitted\n");
    expect(readFileSync(join(repo, "local.txt"), "utf8")).toBe("untracked\n");
    expect(git(repo, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(repo, "status", "--porcelain")).toBe("M a.txt\n?? local.txt");
  };
  return { ...s, raw: s.run, repo, ok, run, untouched, head: git(repo, "rev-parse", "HEAD") };
}

test("bench checks distinct worktrees from one commit and leaves the source untouched", () => {
  const p = project(runtimeName.orca);
  try {
    p.ok(["create", "alex", "--model", "codex/test-model", "--preset", preset.engineer]);
    const report = p.ok([
      "bench",
      "WRITE fixed",
      "--friends",
      "max,alex",
      "--edit",
      "--check",
      "grep -q 'WRITE fixed' a.txt && test ! -e marker && touch marker",
    ]);
    expect(report.base).toBe(p.head);
    expect(report.trials).toHaveLength(2);
    for (const trial of report.trials)
      expect(trial).toMatchObject({ outcome: "pass", changedFiles: 1 });
    expect(new Set(p.calls().map((c) => c.cwd)).size).toBe(2);
    p.untouched();
  } finally {
    removeTestDir(p.dir);
  }
}, 30000);

test("a local skill leaves edit access and worktree isolation to the ask flags", () => {
  const p = project(runtimeName.rex);
  appendFileSync(join(p.home, "friends", "max", "friend.yaml"), "\nskills: [verification]\n");
  const dir = join(p.home, "skills", "verification");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\nname: verification\ndescription: Test access\n---\nWRITE skill\n",
    { mode: 0o600 },
  );
  const args = ["ask", "max", "--skill", "verification", "Check"];
  expect(p.ok(args).workspace).toBeUndefined();
  expect(p.calls()[0].args).toContain(sessionAccess.readOnly);
  const edited = p.ok([...args, "--edit", "--request-id", "edit"]);
  expect(readFileSync(join(edited.workspace.path, "a.txt"), "utf8")).toBe("WRITE skill");
  expect(p.run([...args, "--request-id", "edit"]).exitCode).toBe(5);
  expect(p.calls()).toHaveLength(2);
  p.untouched();
});

test("Orca finishes guarded edits without leaving background writers", async () => {
  const p = project("orca");
  const lease = join(p.dir, "lease");
  writeFileSync(lease, new Date(Date.now() + 30000).toISOString());
  const result = p.ok(["ask", "max", "WRITE early SPAWN_WRITER", "--edit"], {
    GETTOMO_EDIT_LEASE: lease,
  });
  unlinkSync(lease);
  expect(result.task.status).toBe("completed");
  expect(existsSync(join(result.workspace.path, "started"))).toBe(true);
  await Bun.sleep(1150);
  expect(existsSync(join(result.workspace.path, "child-write"))).toBe(false);
  p.untouched();
}, 15000);

test("Orca stops a guarded edit when the lease is withdrawn", async () => {
  const p = project("orca");
  const lease = join(p.dir, "lease");
  writeFileSync(lease, new Date(Date.now() + 30000).toISOString());
  const child = Bun.spawn(
    [cli, "ask", "max", "WRITE early HOLD LATE_EDIT SPAWN_WRITER", "--edit", "--json"],
    {
      cwd: p.repo,
      env: { ...p.env, GETTOMO_EDIT_LEASE: lease },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  for (let i = 0; i < 200 && !existsSync(join(p.dir, "turns")); i++) await Bun.sleep(25);
  const tree = p.calls()[0].cwd;
  for (let i = 0; i < 100 && !existsSync(join(tree, "started")); i++) await Bun.sleep(10);
  expect(existsSync(join(tree, "started"))).toBe(true);
  unlinkSync(lease);
  expect(await child.exited).not.toBe(0);
  await Bun.sleep(1100);
  expect(existsSync(join(tree, "child-write"))).toBe(false);
  expect(existsSync(join(tree, "late.txt"))).toBe(false);
  expect(p.ok(["task", "1"]).task.status).toBe("failed");
  p.untouched();
}, 15000);

for (const runtime of ["orca", "herdr", "rex"])
  for (const model of ["codex/test-model", "claude/sonnet"])
    test(`${runtime} ${model} edits only in its own worktree and keeps its access`, () => {
      const p = project(runtime, model);
      const first = p.ok(["ask", "max", "WRITE first", "--edit"]);
      const tree = first.workspace;
      expect(tree).toMatchObject({ base: p.head, source: p.repo });
      expect(tree.path).toBe(join(p.home, "worktrees", first.task.agentId));
      expect(p.calls()[0].cwd).toBe(tree.path);
      expect(p.calls()[0].args).toContain(
        model.startsWith("codex") ? "workspace-write" : "acceptEdits",
      );
      expect(p.calls()[0].args.join(" ")).not.toContain("danger");
      expect(readFileSync(join(tree.path, "a.txt"), "utf8")).toBe("WRITE first");
      expect(existsSync(join(tree.path, "local.txt"))).toBe(false);
      p.untouched();
      // Continue the same provider session in the same worktree, after a restart.
      const second = p.ok(["resume", "1", "WRITE second", "--edit"]);
      expect(second.workspace).toEqual(tree);
      expect(p.calls()[1]).toMatchObject({ resume: p.calls()[0].sid, cwd: tree.path });
      expect(p.ok(["sessions", "--live"])[0].workspace).toEqual(tree);
      // A follow-up without the flag, as chat or the daemon would send, is refused unsent.
      expect(p.run(["resume", "2", "WRITE chat"]).exitCode).toBe(5);
      // Read-only stays the default, even when the prompt asks for edits.
      const plain = p.ok(["ask", "max", "WRITE please use --edit"]);
      expect(plain.workspace).toBeUndefined();
      expect(p.calls()[2].cwd).toBe(p.repo);
      expect(p.calls()[2].args).toContain(model.startsWith("codex") ? "read-only" : "dontAsk");
      expect(p.run(["resume", String(plain.task.id), "WRITE now", "--edit"]).exitCode).toBe(5);
      expect(p.calls()).toHaveLength(3);
      p.untouched();
      expect(readFileSync(join(tree.path, "a.txt"), "utf8")).toBe("WRITE second");
    }, 40000);

test("Inbox change review reads eligible tracked and new files without staging them", () => {
  const p = project("rex");
  const { workspace } = p.ok(["ask", "max", "WRITE first", "--edit"]);
  writeFileSync(join(workspace.path, "new.txt"), "new");
  writeFileSync(join(workspace.path, ".env"), "private");
  writeFileSync(join(workspace.path, "MEMORY.md"), "private");
  const before = git(workspace.path, "status", "--porcelain");
  expect(changedFiles(p.env, workspace)).toEqual(["a.txt", "new.txt"]);
  expect(git(workspace.path, "status", "--porcelain")).toBe(before);
  expect(p.calls()).toHaveLength(1);
  p.untouched();
});

test("concurrent editable sessions get separate worktrees and duplicates add none", () => {
  const p = project("rex");
  // One session is still running while the next one starts on the same checkout.
  const one = p.ok(["ask", "max", "WRITE one HOLD", "--edit", "--request-id", "one", "--no-wait"]);
  expect(one.task.status).toBe("running");
  const two = p.ok(["ask", "max", "WRITE two", "--edit", "--request-id", "two"]);
  expect(p.ok(["resume", "1"]).task.result).toBe("verified result");
  const reports = [one, two];
  const [a, b] = reports.map((r) => r.workspace.path);
  expect(a).not.toBe(b);
  expect(new Set([a, b].map((x) => readFileSync(join(x, "a.txt"), "utf8")))).toEqual(
    new Set(["WRITE one", "WRITE two"]),
  );
  expect(
    p.ok(["ask", "max", "WRITE one HOLD", "--edit", "--request-id", "one"]).workspace.path,
  ).toBe(reports[0].workspace.path);
  expect(readdirSync(join(p.home, "worktrees"))).toHaveLength(2);
  expect(p.calls()).toHaveLength(2);
  p.untouched();
}, 30000);

test("a missing, replaced or borrowed worktree blocks the session and keeps its record", () => {
  const p = project("rex");
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"]).workspace.path;
  const other = p.ok(["ask", "max", "WRITE other", "--edit"]).workspace.path;
  const db = join(p.home, "rex.db");
  const record = () => {
    const read = new Database(db, { readonly: true });
    const rows = read.query("SELECT * FROM worktrees ORDER BY created").all();
    read.close();
    return rows;
  };
  const saved = record();
  const aside = join(p.dir, "aside");
  renameSync(tree, aside);
  expect(p.run(["resume", "1", "WRITE missing", "--edit"]).exitCode).toBe(4);
  renameSync(aside, tree);
  // Restored in place, the same directory is accepted again.
  p.ok(["resume", "1", "WRITE back", "--edit"]);
  const dotgit = readFileSync(join(tree, ".git"));
  copyFileSync(join(other, ".git"), join(tree, ".git"));
  expect(p.run(["resume", "3", "WRITE borrowed", "--edit"]).exitCode).toBe(4);
  unlinkSync(join(tree, ".git"));
  symlinkSync(join(other, ".git"), join(tree, ".git"));
  expect(p.run(["resume", "3", "WRITE linked", "--edit"]).exitCode).toBe(4);
  unlinkSync(join(tree, ".git"));
  writeFileSync(join(tree, ".git"), dotgit);
  git(p.repo, "worktree", "remove", "--force", other);
  git(p.repo, "worktree", "add", "-q", "--detach", other, p.head);
  expect(p.run(["resume", "2", "WRITE replaced", "--edit"]).exitCode).toBe(4);
  expect(record()).toEqual(saved);
  const damaged = new Database(db);
  damaged.run("UPDATE worktrees SET base=? WHERE path=?", ["0".repeat(40), tree]);
  damaged.close();
  expect(p.run(["resume", "3", "WRITE damaged", "--edit"]).exitCode).toBe(4);
  expect(p.calls().map((c) => c.prompt.split("\n").at(-1))).toEqual([
    "WRITE first",
    "WRITE other",
    "WRITE back",
  ]);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("WRITE back");
  p.untouched();
}, 40000);

test("editing is refused unsent outside a checkout, for groups and on remote Paseo", () => {
  const p = project("rex");
  const plain = join(p.dir, "plain");
  mkdirSync(plain);
  expect(p.raw(["ask", "max", "WRITE x", "--edit"], {}, plain).exitCode).toBe(1);
  p.ok(["group", "create", "eng", "--lead", "max", "--members", "max"]);
  expect(p.run(["ask", "@eng", "WRITE x", "--edit"]).exitCode).toBe(2);
  expect(p.run(["ask", "max", "WRITE x", "--edit", "--reuse"]).exitCode).toBe(2);
  expect(p.run(["route", "max", "WRITE x", "--send", "--edit"]).exitCode).toBe(2);
  const paseo = ["--runtime", "paseo", "--paseo-url", "ws://192.0.2.1:9/ws"];
  expect(p.run(["ask", "max", "WRITE x", "--edit", ...paseo]).exitCode).toBe(6);
  const nested = { GETTOMO_HOME: join(p.repo, ".friends") };
  p.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"], nested);
  expect(p.run(["ask", "max", "WRITE x", "--edit"], nested).exitCode).toBe(1);
  expect(existsSync(join(p.repo, ".friends", "worktrees"))).toBe(false);
  // A name that only starts with two dots is still inside the checkout.
  const dotted = { GETTOMO_HOME: join(p.repo, "..friends") };
  p.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"], dotted);
  expect(p.run(["ask", "max", "WRITE x", "--edit"], dotted).exitCode).toBe(1);
  expect(existsSync(join(p.repo, "..friends", "worktrees"))).toBe(false);
  expect(existsSync(join(p.dir, "turns"))).toBe(false);
}, 30000);

test("an upgraded version 1 store keeps its sessions read-only", () => {
  const p = project("rex");
  p.ok(["ask", "max", "WRITE old"]);
  const path = join(p.home, "rex.db");
  const db = new Database(path);
  db.exec("DROP TABLE worktrees;ALTER TABLE turns DROP COLUMN access;PRAGMA user_version=1;");
  db.close();
  expect(p.run(["resume", "1", "WRITE now", "--edit"]).exitCode).toBe(5);
  const next = p.ok(["resume", "1", "WRITE later"]);
  expect(next.workspace).toBeUndefined();
  expect(p.calls()[1]).toMatchObject({ resume: p.calls()[0].sid, cwd: p.repo });
  expect(p.calls()).toHaveLength(2);
  p.untouched();
}, 20000);

test("simultaneous first editable asks in a fresh home both start, in separate worktrees", async () => {
  for (let round = 0; round < 4; round++) {
    const p = project("rex");
    // Both CLIs create the task database at the same moment.
    expect(existsSync(join(p.home, "friends.db"))).toBe(false);
    const runs = ["one", "two"].map((id) =>
      Bun.spawn([cli, "ask", "max", "WRITE " + id, "--edit", "--request-id", id, "--json"], {
        env: p.env,
        cwd: p.repo,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const reports = await Promise.all(
      runs.map(async (r) => {
        const [out, err, code] = await Promise.all([
          new Response(r.stdout).text(),
          new Response(r.stderr).text(),
          r.exited,
        ]);
        expect(code, err).toBe(0);
        return JSON.parse(out);
      }),
    );
    const paths = reports.map((r) => r.workspace.path);
    expect(new Set(paths).size).toBe(2);
    expect(paths.map((x) => readFileSync(join(x, "a.txt"), "utf8")).toSorted()).toEqual([
      "WRITE one",
      "WRITE two",
    ]);
    expect(p.calls()).toHaveLength(2);
    p.untouched();
  }
}, 60000);

test("a repeated request keeps its session's access", () => {
  const p = project("rex");
  p.ok(["ask", "max", "WRITE one", "--edit", "--request-id", "one"]);
  expect(p.run(["ask", "max", "WRITE one", "--request-id", "one"]).exitCode).toBe(5);
  const again = ["resume", "1", "WRITE two", "--request-id", "two"];
  p.ok([...again, "--edit"]);
  expect(p.run(again).exitCode).toBe(5);
  expect(p.ok([...again, "--edit"]).task.id).toBe(2);
  expect(p.run(["ask", "max", "WRITE one", "--request-id", "one", "--reuse"]).exitCode).toBe(5);
  p.ok(["ask", "max", "WRITE plain", "--request-id", "plain"]);
  expect(p.run(["ask", "max", "WRITE plain", "--request-id", "plain", "--edit"]).exitCode).toBe(5);
  expect(p.calls()).toHaveLength(3);
}, 30000);

test("an editable request refused before launch stays retryable from its own checkout", () => {
  const p = project("rex");
  const ask = ["ask", "max", "WRITE one", "--edit", "--request-id", "one"];
  expect(p.run(ask, { REJECT: "1" }).exitCode).not.toBe(0);
  const other = join(p.dir, "other");
  mkdirSync(other);
  git(other, "init", "-q");
  git(other, "commit", "-q", "--allow-empty", "-m", "other");
  expect(p.raw(ask, {}, other).exitCode).toBe(1);
  expect(p.ok(["task", "1"]).task.status).toBe("failed");
  const done = p.ok(ask);
  expect(done.task.id).toBe(1);
  expect(readdirSync(join(p.home, "worktrees"))).toEqual([done.task.agentId]);
  expect(p.calls()).toHaveLength(1);
  p.untouched();
}, 30000);

test("a worktree moved during handoff runs nothing and the session recovers when restored", () => {
  const p = project("rex");
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"]).workspace.path;
  const aside = join(p.dir, "aside");
  const moved = p.run(["resume", "1", "WRITE moved", "--edit"], {
    MOVE_FROM: tree,
    MOVE_TO: aside,
  });
  expect(moved.exitCode).toBe(1);
  expect(moved.stderr.toString()).toContain("missing or changed");
  expect(p.ok(["task", "2"]).task.status).toBe("failed");
  renameSync(aside, tree);
  expect(p.ok(["resume", "1", "WRITE back", "--edit"]).workspace.path).toBe(tree);
  expect(p.calls()).toHaveLength(2);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("WRITE back");
}, 40000);

test("worktrees Git links with relative paths are verified", () => {
  const p = project("rex");
  const relative = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "worktree.useRelativePaths",
    GIT_CONFIG_VALUE_0: "true",
  };
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"], relative).workspace.path;
  expect(readFileSync(join(tree, ".git"), "utf8")).not.toContain(p.repo);
  p.ok(["resume", "1", "WRITE again", "--edit"], relative);
  expect(p.calls()).toHaveLength(2);
}, 30000);

test("a worktree replaced while the worker waits for its claim is refused", () => {
  const p = project("rex");
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"]).workspace.path;
  // The terminal holds the store lock, then swaps the directory for a copy.
  const swapped = p.run(["resume", "1", "WRITE swapped", "--edit"], { REPLACE_DURING_CLAIM: tree });
  expect(swapped.exitCode).toBe(1);
  expect(swapped.stderr.toString()).toContain("missing or changed");
  expect(p.calls()).toHaveLength(1);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("WRITE first");
  rmSync(tree, { recursive: true });
  renameSync(tree + ".old", tree);
  p.ok(["resume", "1", "WRITE back", "--edit"]);
  expect(p.calls()).toHaveLength(2);
}, 40000);

test("an unusable worktrees directory refuses the first ask and allows a retry", () => {
  const p = project("rex");
  const blocker = join(p.home, "worktrees");
  writeFileSync(blocker, "");
  const ask = ["ask", "max", "WRITE one", "--edit", "--request-id", "one"];
  expect(p.run(ask).exitCode).toBe(1);
  expect(p.ok(["task", "1"]).task.status).toBe("failed");
  unlinkSync(blocker);
  expect(p.ok(ask).task.id).toBe(1);
  expect(p.calls()).toHaveLength(1);
}, 30000);

// Delivery: a real Git repository, real worktrees and a local bare repository standing in
// for github.com. A git shim maps only the ls-remote, fetch and push transports of
// https://github.com/acme/app.git to the bare repository; every other Git command, including
// URL resolution, is real. gh is a fixture that records pull requests in a file. Nothing
// leaves the machine.
const writeScript = (path: string, src: string) => {
  writeFileSync(path, "#!" + process.execPath + "\n" + src);
  chmodSync(path, 0o700);
};
function forge(runtime = "rex") {
  const p = project(runtime);
  writeFileSync(join(p.repo, ".gitignore"), "*.log\n");
  writeFileSync(join(p.repo, "MEMORY.md"), "tracked original\n");
  git(p.repo, "add", ".gitignore", "MEMORY.md");
  git(p.repo, "commit", "-qm", "ignore logs");
  const bare = join(p.dir, "remote.git");
  git(p.dir, "init", "-q", "--bare", "-b", "main", bare);
  git(p.repo, "push", "-q", bare, "HEAD:refs/heads/main");
  git(p.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
  writeFileSync(join(p.dir, ".gitconfig"), "[user]\n\tname = Owner\n\temail = owner@example.com\n");
  const shim = join(p.dir, "shim");
  mkdirSync(shim);
  const real = Bun.which("git")!;
  writeScript(
    join(shim, "git"),
    `const args=process.argv.slice(2);let i=0;while(i<args.length&&args[i].startsWith("-"))i+=args[i]==="-c"||args[i]==="-C"?2:1;
if(args[i]==="push")(await import("node:fs")).appendFileSync(${JSON.stringify(join(p.dir, "pushes"))},"1");
if(process.env.FAIL_BEFORE_PUSH && args[i]==="push")process.exit(1);
const lost=process.env.TEST_LOST_PUSH;
if(lost && args[i]==="ls-remote" && (await Bun.file(lost).exists()))process.exit(1);
const map=["ls-remote","fetch","push"].includes(args[i])?["-c","url."+${JSON.stringify(bare)}+".insteadOf=https://github.com/acme/app.git"]:[];
const r=Bun.spawnSync([${JSON.stringify(real)},...map,...args],{stdio:["inherit","inherit","inherit"]});if(lost && args[i]==="push" && r.exitCode===0){await Bun.write(lost,"accepted");process.exit(1)}
// Simulate another writer immediately after push confirmation has read its result.
const ref=process.env.DRIFT_AFTER_PUSH;
if(ref && args[i]==="ls-remote" && args.at(-1)===ref && r.exitCode===0){
  const base=[${JSON.stringify(real)},"--git-dir="+${JSON.stringify(bare)}];
  if(Bun.spawnSync([...base,"show-ref","--verify","--quiet",ref]).exitCode===0)
    Bun.spawnSync([...base,"update-ref",ref,"refs/heads/main"]);
}
if(process.env.POLICY_AFTER_PUSH && args[i]==="push" && r.exitCode===0)
  await Bun.write(process.env.POLICY_AFTER_PUSH,process.env.CHANGED_POLICY);
process.exit(r.exitCode??1);`,
  );
  const db = join(p.dir, "prs.json");
  writeScript(
    join(shim, "gh"),
    `import {readFileSync,writeFileSync,existsSync,appendFileSync} from "node:fs";
const args=process.argv.slice(2);const flag=k=>args[args.indexOf(k)+1];
const db=${JSON.stringify(db)};const prs=existsSync(db)?JSON.parse(readFileSync(db,"utf8")):[];
appendFileSync(db+".log",JSON.stringify(args)+"\\n");
if(args[0]==="--version"){console.log("gh fixture");process.exit(0)}
if(flag("--repo")!=="github.com/acme/app")process.exit(9);
if(args[1]==="list"){if(process.env.INTERRUPT_AFTER_CREATE && prs.length)process.exit(1);if(process.env.GH_MALFORMED){console.log(process.env.GH_MALFORMED);process.exit(0)}
console.log(JSON.stringify(prs.filter(p=>p.head===flag("--head")&&(!args.includes("--base")||p.base===flag("--base"))).map(({number,url,state,headRefOid,base})=>({number,url,state,headRefOid,baseRefName:base}))));process.exit(0)}
if(args[1]==="create"){if(process.env.GH_FAIL_CREATE){console.error("HTTP 502");process.exit(1)}
const head=flag("--head");const sha=Bun.spawnSync([${JSON.stringify(real)},"--git-dir="+${JSON.stringify(bare)},"rev-parse","--verify","refs/heads/"+head]).stdout.toString().trim();
if(!sha)process.exit(3);
const n=prs.length+1;prs.push({number:n,url:"https://github.com/acme/app/pull/"+n,state:"OPEN",headRefOid:sha,head,base:flag("--base"),title:flag("--title"),body:readFileSync(flag("--body-file"),"utf8")});
writeFileSync(db,JSON.stringify(prs));console.log(prs.at(-1).url);process.exit(process.env.GH_LOSE_CREATE?1:0)}
process.exit(2)`,
  );
  const env = { PATH: shim + ":" + p.env.PATH };
  const prs = (): any[] => (existsSync(db) ? JSON.parse(readFileSync(db, "utf8")) : []);
  const branches = () =>
    git(bare, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads")
      .split("\n")
      .filter(Boolean);
  return {
    ...p,
    bare,
    env: { ...p.env, ...env },
    db,
    prs,
    branches,
    ok: (args: string[], extra: Record<string, string> = {}) => p.ok(args, { ...env, ...extra }),
    run: (args: string[], extra: Record<string, string> = {}) => p.run(args, { ...env, ...extra }),
  };
}

test("MCP previews local delivery without exposing paths, granting edit access or publishing", () => {
  const f = forge();
  const nested = join(f.repo, "nested");
  mkdirSync(nested);
  const started = f.raw(["ask", "max", "WRITE private-prompt-text", "--edit"], {}, nested);
  expect(started.exitCode).toBe(0);
  const original = JSON.parse(started.stdout.toString());
  const marker = join(f.dir, "must-not-run");
  const preview = call("previewDelivery", {
    taskId: original.task.id,
    checks: [`touch "${marker}"`],
  });
  const [, list, result, follow, publish] = mcp(
    nested,
    f.env,
    [
      initialize,
      initialized,
      { method: "tools/list" },
      preview,
      call("resume", { taskId: original.task.id, prompt: "WRITE followup", requestId: "edit" }),
      call("publishDelivery", { taskId: original.task.id }),
    ],
    ["--runtime", "rex"],
  );
  expect(result.result.isError).not.toBe(true);
  const tool = list.result.tools.find((t: { name: string }) => t.name === "previewDelivery");
  for (const key of tool.outputSchema.required)
    expect(result.result.structuredContent).toHaveProperty(key);
  const text = result.result.content[0].text;
  expect(JSON.parse(text)).toMatchObject({ repo: "acme/app", base: "main", files: 1, taskId: 1 });
  expect(text).not.toContain(f.dir);
  expect(text).not.toMatch(/approval|private-prompt-text|a\.txt/);
  expect(follow.result.isError).toBe(true);
  expect(publish.error.code).toBe(-32602);
  expect(mcp(f.repo, f.env, [initialize, initialized, preview])[1].result.isError).toBe(true);
  expect(f.calls()).toHaveLength(1);
  expect(existsSync(marker)).toBe(false);
  expect(f.prs()).toEqual([]);
  expect(f.branches()).toHaveLength(1);
  f.untouched();
});

test("a bound reviewer receives the verified diff before the owner previews delivery", () => {
  const f = forge(runtimeName.orca);
  try {
    f.ok(["create", "reviewer", "--model", "codex/test-model", "--preset", preset.engineer]);
    const config = join(f.home, "friends", "reviewer", "friend.yaml");
    writeFileSync(config, readFileSync(config, "utf8") + "\nskills: [diff-review]\n");
    const dir = join(f.home, "skills", "diff-review");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "SKILL.md");
    copyFileSync(join(import.meta.dir, "../../skills/diff-review/SKILL.md"), file);
    chmodSync(file, 0o600);

    const edit = f.ok(["ask", "max", "WRITE reviewed", "--edit"]);
    const id = String(edit.task.id);
    const check = ["--check", "grep -q 'WRITE reviewed' a.txt"];
    const verified = f.ok(["deliver", "verify", id, ...check]);
    expect(verified.checks[0].exitCode).toBe(0);
    const diff = git(f.repo, "diff", verified.preview.from, verified.commit);
    const review = f.ok([
      "ask",
      "reviewer",
      "--skill",
      "diff-review",
      "Review candidate " + verified.commit + "\n" + diff,
    ]);
    const messages = f.calls();
    expect(messages).toHaveLength(2);
    expect(messages[0].prompt).not.toContain("## Skill:");
    expect(messages[1].prompt).toContain("## Skill: diff-review");
    expect(messages[1].prompt).toContain("blast-radius");
    expect(messages[1].prompt).toContain("+WRITE reviewed");
    expect(messages[1].args).not.toContain("workspace-write");
    expect(review.task.result).toContain("PASS " + verified.commit);
    expect(review.task.friend).not.toBe(edit.task.friend);
    const preview = f.ok(["deliver", "preview", id, ...check]);
    expect(preview.tree).toBe(verified.preview.tree);
    expect(preview.approval).toBe(verified.preview.approval);
    expect(f.prs()).toEqual([]);
    expect(f.branches()).toHaveLength(1);
    f.untouched();
  } finally {
    removeTestDir(f.dir);
  }
}, 60000);

test("deliver previews exactly, publishes once after checks and never changes local work", () => {
  const f = forge();
  const first = f.ok(["ask", "max", "WRITE private-prompt-text", "--edit"]);
  const tree = first.workspace.path;
  for (const [file, text] of [
    ["new.txt", "new\n"],
    ["docs/guide.md", "guide\n"],
    [".env", "TOKEN=hunter2\n"],
    ["key.pem", "-----BEGIN PRIVATE KEY-----\n"],
    ["MEMORY.md", "private memory\n"],
    [".agent-friends/groups/team.yaml", "private fixture"],
    [".agent-friends/coordinator.lock", "private lock"],
    [".gettomo/groups/team.yaml", "private group"],
    ["build.log", "noise\n"],
  ] as const) {
    mkdirSync(join(tree, file, ".."), { recursive: true });
    writeFileSync(join(tree, file), text);
  }
  const treeStatus = git(tree, "status", "--porcelain", "--ignored");
  // A stale remote-tracking ref stays stale: preview fetches objects only.
  git(f.repo, "update-ref", "refs/remotes/origin/main", "HEAD~1");
  const stale = git(f.repo, "rev-parse", "refs/remotes/origin/main");
  const check = ["--check", "test -f new.txt && ! ls -a | grep -q pem"];
  const preview = f.ok(["deliver", "preview", "1", ...check]);
  expect(git(f.repo, "rev-parse", "refs/remotes/origin/main")).toBe(stale);
  expect(existsSync(join(f.repo, ".git", "FETCH_HEAD"))).toBe(false);
  expect(preview).toMatchObject({
    repo: "acme/app",
    remote: "origin",
    base: "main",
    from: first.workspace.base,
    branch: "gettomo/task-1",
    title: "Deliver gettomo task #1",
    remoteBranch: null,
    pullRequests: [],
  });
  expect(preview.baseHead).toBe(git(f.bare, "rev-parse", "main"));
  expect(preview.files).toEqual([
    { status: "M", path: "a.txt" },
    { status: "A", path: "docs/guide.md" },
    { status: "A", path: "new.txt" },
  ]);
  expect(preview.excluded.map((e: any) => e.path).toSorted()).toEqual([
    ".agent-friends/coordinator.lock",
    ".agent-friends/groups/team.yaml",
    ".env",
    ".gettomo/groups/team.yaml",
    "MEMORY.md",
    "key.pem",
  ]);
  expect(preview.ignored).toEqual(["build.log"]);
  // Preview writes nothing anywhere.
  expect(f.branches()).toEqual([`main ${preview.baseHead}`]);
  expect(git(tree, "status", "--porcelain", "--ignored")).toBe(treeStatus);
  f.untouched();
  const text = f.run(["deliver", "preview", "1", ...check]).stdout.toString();
  expect(text).toContain(preview.approval);

  const verified = f.ok(["deliver", "verify", "1", ...check]);
  expect(verified.preview.approval).toBe(preview.approval);
  expect(verified.preview.tree).toBe(preview.tree);
  expect(verified.checks[0].exitCode).toBe(0);
  expect(git(f.repo, "rev-parse", verified.commit + "^{tree}")).toBe(preview.tree);
  expect(f.run(["deliver", "verify", "1", "--check", "false"]).exitCode).toBe(1);
  expect(f.branches()).toHaveLength(1);
  // Refused without checks, approval, or with a changed approval.
  expect(f.run(["deliver", "preview", "1"]).exitCode).toBe(2);
  expect(f.run(["deliver", "publish", "1", ...check]).exitCode).toBe(2);
  expect(
    f.run(["deliver", "publish", "1", ...check, "--approve", "0000000000000000"]).exitCode,
  ).toBe(5);
  expect(
    f.run(["deliver", "publish", "1", ...check, "--title", "x", "--approve", preview.approval])
      .exitCode,
  ).toBe(5);
  // A failing check publishes nothing.
  const failing = f.ok(["deliver", "preview", "1", "--check", "false"]);
  const failed = f.run([
    "deliver",
    "publish",
    "1",
    "--check",
    "false",
    "--approve",
    failing.approval,
  ]);
  expect(failed.exitCode).toBe(1);
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);

  // gh fails after the push: the repeat reconciles the branch, runs the checks again and
  // opens exactly one pull request.
  const publish = ["deliver", "publish", "1", ...check, "--approve", preview.approval];
  expect(f.run(publish, { GH_FAIL_CREATE: "1" }).exitCode).toBe(1);
  expect(f.branches()).toHaveLength(2);
  const done = f.ok(publish, { GH_LOSE_CREATE: "1" });
  expect(done).toMatchObject({ push: "existing", pr: { number: 1, action: "existing" } });
  expect(done.checks.map((c: any) => c.exitCode)).toEqual([0]);
  const again = f.ok(publish);
  expect(again).toMatchObject({
    commit: done.commit,
    push: "existing",
    pr: { number: 1, action: "existing" },
  });
  expect(f.prs()).toHaveLength(1);
  expect(f.branches()).toContain(`gettomo/task-1 ${done.commit}`);
  expect(git(f.bare, "log", "-1", "--format=%P", done.commit)).toBe(first.workspace.base);
  expect(git(f.bare, "ls-tree", "-r", "--name-only", done.commit).split("\n").toSorted()).toEqual([
    ".gitignore",
    "MEMORY.md",
    "a.txt",
    "docs/guide.md",
    "new.txt",
  ]);
  expect(git(f.bare, "show", done.commit + ":MEMORY.md")).toBe("tracked original");
  // Checks are bound by digest; their text, which may name local paths, is never published.
  const message = git(f.bare, "log", "-1", "--format=%B", done.commit);
  expect(message).toContain("GetTomo-Checks: 1 sha256:");
  expect(message).not.toContain("pem");
  // The pull request carries neither the private prompt nor excluded paths.
  const pr = f.prs()[0];
  expect(pr.title).toBe("Deliver gettomo task #1");
  for (const secret of ["private-prompt-text", ".env", "key.pem", "MEMORY.md", "hunter2", "pem"])
    expect(pr.title + pr.body).not.toContain(secret);
  // A new check list is a new commit: refused before it could be claimed as passed.
  const other = f.ok(["deliver", "preview", "1", ...check, "--check", "false"]);
  const changed = f.run([
    "deliver",
    "publish",
    "1",
    ...check,
    "--check",
    "false",
    "--approve",
    other.approval,
  ]);
  expect(changed.exitCode).toBe(5);
  expect(changed.stdout.toString() + changed.stderr.toString()).not.toContain("passed");
  expect(f.prs()).toHaveLength(1);
  // Never merged, local work intact, no check worktrees left behind.
  expect(git(f.bare, "rev-parse", "main")).toBe(preview.baseHead);
  expect(git(tree, "status", "--porcelain", "--ignored")).toBe(treeStatus);
  expect(git(f.repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  f.untouched();
}, 90000);

test("deliver refuses moved bases, closed pull requests, unreadable gh data and redirected remotes", () => {
  const f = forge();
  const first = f.ok(["ask", "max", "WRITE change", "--edit"]);
  const check = ["--check", "true"];
  const preview = f.ok(["deliver", "preview", "1", ...check]);
  const publish = ["deliver", "publish", "1", ...check, "--approve", preview.approval];
  for (const url of ["", "https://github.com/other/app/pull/1"]) {
    const malformed = [
      { number: 1, url, state: "OPEN", headRefOid: "a".repeat(40), baseRefName: "main" },
    ];
    expect(f.run(publish, { GH_MALFORMED: JSON.stringify(malformed) }).exitCode).toBe(4);
  }
  // Unreadable gh data blocks before any push.
  for (const bad of ["not json", '[{"number":1}]', '{"a":1}'])
    expect(f.run(publish, { GH_MALFORMED: bad }).exitCode).toBe(4);
  expect(f.branches()).toHaveLength(1);
  // A closed pull request for the branch, whose branch was deleted, is reconciled before any push.
  writeFileSync(
    f.db,
    JSON.stringify([
      {
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        state: "CLOSED",
        headRefOid: "a".repeat(40),
        head: "gettomo/task-1",
        base: "earlier-base",
      },
    ]),
  );
  expect(f.run(publish).exitCode).toBe(5);
  expect(f.branches()).toHaveLength(1);
  writeFileSync(f.db, "[]");
  // Redirected or unsupported destinations.
  for (const [key, value] of [
    ["remote.origin.pushurl", "https://github.com/evil/app.git"],
    ["url.https://github.com/evil/.insteadOf", "https://github.com/acme/"],
    ["url.https://example.com/acme/app.git.pushInsteadOf", "https://github.com/acme/app.git"],
  ] as const) {
    git(f.repo, "config", key, value);
    const refused = f.run(publish);
    expect(refused.exitCode, key).toBe(1);
    expect(refused.stderr.toString()).toContain("delivery destination");
    expect(refused.stderr.toString()).not.toContain("evil");
    git(f.repo, "config", "--unset", key);
  }
  git(f.repo, "config", "--add", "remote.origin.url", "https://github.com/acme/app.git");
  expect(f.run(publish).exitCode).toBe(1);
  git(f.repo, "config", "--unset-all", "remote.origin.url");
  git(f.repo, "config", "remote.origin.url", "https://github.com/acme/app.git");
  git(f.repo, "remote", "add", "lab", "https://gitlab.example/acme/app.git");
  expect(f.run(["deliver", "preview", "1", ...check, "--remote", "lab"]).exitCode).toBe(1);
  expect(f.run(["deliver", "preview", "1", ...check, "--branch", "main"]).exitCode).toBe(2);
  // The base moved after approval.
  const moved = join(f.dir, "moved");
  git(f.dir, "clone", "-q", f.bare, moved);
  writeFileSync(join(moved, "b.txt"), "b\n");
  git(moved, "add", "b.txt");
  git(moved, "commit", "-qm", "move");
  git(moved, "push", "-q", "origin", "main");
  expect(f.run(publish).exitCode).toBe(5);
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);
  // Changed work after approval is refused too.
  const fresh = f.ok(["deliver", "preview", "1", ...check]);
  writeFileSync(join(first.workspace.path, "late.txt"), "late\n");
  expect(f.run(["deliver", "publish", "1", ...check, "--approve", fresh.approval]).exitCode).toBe(
    5,
  );
  expect(f.branches()).toHaveLength(1);
  // Only a Friend's own completed edit session can be delivered.
  const plain = f.ok(["ask", "max", "read only"]);
  expect(f.run(["deliver", "preview", String(plain.task.id), ...check]).exitCode).toBe(5);
  f.untouched();
}, 90000);

test("deliver never re-pushes a deleted branch and re-checks the base before every write", () => {
  const f = forge();
  const first = f.ok(["ask", "max", "WRITE change", "--edit"]);
  // gh fails after the push; the owner then deletes the branch. A repeat does not recreate it.
  const check = ["--check", "true"];
  const preview = f.ok(["deliver", "preview", "1", ...check]);
  const publish = ["deliver", "publish", "1", ...check, "--approve", preview.approval];
  expect(f.run(publish, { GH_FAIL_CREATE: "1" }).exitCode).toBe(1);
  expect(f.branches()).toHaveLength(2);
  git(f.bare, "branch", "-D", "gettomo/task-1");
  const again = f.run(publish);
  expect(again.exitCode).toBe(5);
  expect(again.stderr.toString()).toContain("not recreated");
  const other = ["--check", "echo revised"];
  const revised = f.ok(["deliver", "preview", "1", ...other]);
  expect(f.run(["deliver", "publish", "1", ...other, "--approve", revised.approval]).exitCode).toBe(
    5,
  );
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);
  // The remote accepts a push, then both the push response and head lookup fail.
  const pending = ["--branch", "gettomo/unconfirmed", "--check", "true"];
  const code = f.ok(["deliver", "preview", "1", ...pending]).approval;
  const againAfterLoss = ["deliver", "publish", "1", ...pending, "--approve", code];
  const marker = join(f.dir, "lost-push");
  expect(f.run(againAfterLoss, { TEST_LOST_PUSH: marker }).exitCode).not.toBe(0);
  expect(existsSync(marker)).toBe(true);
  git(f.bare, "branch", "-D", "gettomo/unconfirmed");
  expect(f.run(againAfterLoss).exitCode).toBe(5);
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);
  // The base moves while a check runs: nothing is pushed and no pull request is opened.
  const moved = join(f.dir, "moved");
  git(f.dir, "clone", "-q", f.bare, moved);
  // The temporary directory name contains a quote; escape it for the shell.
  const mover = `cd '${moved.replaceAll("'", `'\\''`)}' && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m move && git push -q origin main`;
  const branch = ["--branch", "gettomo/moving-base", "--check", mover];
  const racing = f.ok(["deliver", "preview", "1", ...branch]);
  const raced = f.run(["deliver", "publish", "1", ...branch, "--approve", racing.approval]);
  expect(raced.exitCode).toBe(5);
  expect(raced.stderr.toString()).toContain("moved");
  expect(f.branches().filter((b) => b.startsWith("gettomo/"))).toEqual([]);
  expect(f.prs()).toEqual([]);
  expect(readFileSync(join(first.workspace.path, "a.txt"), "utf8")).toBe("WRITE change");
  f.untouched();
}, 90000);

const boardState = { blocked: "blocked" } as const;
const turnError = { uncertain: "uncertain" } as const;
const factoryRuntime = { orca: "orca", paseo: "paseo" } as const;

function paseoRunner(
  f: ReturnType<typeof project>,
  daemon: ReturnType<typeof paseoDaemon>,
  extra: Record<string, string> = {},
) {
  return async (args: string[], expected = 0, overrides: Record<string, string> = {}) => {
    const proc = Bun.spawn([cli, ...args, "--json"], {
      cwd: f.repo,
      env: { ...f.env, ...extra, GETTOMO_PASEO_URL: daemon.GETTOMO_PASEO_URL, ...overrides },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45000,
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      proc.stdout.text(),
      proc.stderr.text(),
    ]);
    expect(code, err + out).toBe(expected);
    return { result: JSON.parse(out), progress: err };
  };
}

function localPaseoFixture(reply?: Parameters<typeof paseoDaemon>[1]) {
  const f = project(factoryRuntime.orca);
  const daemon = paseoDaemon(f.home, reply);
  const run = paseoRunner(f, daemon, { GETTOMO_RUNTIME: factoryRuntime.paseo });
  async function close() {
    await daemon.server.stop(true);
    removeTestDir(f.dir);
  }
  return { f, daemon, run, close };
}

test("Paseo Codex edit mode is opt-in and only reaches new local editable sessions", async () => {
  const { f, daemon, run, close } = localPaseoFixture();
  const config = join(f.home, "config.yaml");
  const ask = async (name: string, edit: boolean) => {
    await run(["ask", name, "inspect", "--no-wait", ...(edit ? ["--edit"] : [])]);
    return daemon.calls.at(-1)!;
  };
  try {
    f.ok(["create", "other", "--model", "claude/sonnet", "--preset", preset.engineer]);
    expect((await ask("max", true)).modeId).toBeUndefined();
    for (const mode of Object.values(editMode)) {
      writeFileSync(config, `runtime: ${factoryRuntime.paseo}\npaseoCodexEditMode: ${mode}\n`, {
        mode: 0o600,
      });
      const session = await ask("max", true);
      expect(session.cwd).not.toBe(f.repo);
      expect(session.modeId).toBe(mode);
    }
    await run(["setup", "--yes"]);
    expect(Bun.YAML.parse(readFileSync(config, "utf8"))).toMatchObject({
      paseoCodexEditMode: editMode.full,
    });
    expect((await ask("max", false)).modeId).toBeUndefined();
    expect((await ask("other", true)).modeId).toBeUndefined();
    expect(daemon.calls).toHaveLength(6);
    f.untouched();
  } finally {
    await close();
  }
}, 30000);

test("Paseo only applies advertised provider modes to opted-in edits", async () => {
  const { f, daemon, run, close } = localPaseoFixture();
  try {
    f.ok(["create", "other", "--model", "claude/sonnet", "--preset", preset.engineer]);
    const path = join(f.home, "config.yaml");
    const modes = { codex: editMode.full, claude: "bypassPermissions" };
    const configure = (claude: string) =>
      writeFileSync(
        path,
        Bun.YAML.stringify({ runtime: factoryRuntime.paseo, paseoEditModes: { ...modes, claude } }),
        { mode: 0o600 },
      );
    configure(modes.claude);
    await run(["setup", "--yes"]);
    expect(Bun.YAML.parse(readFileSync(path, "utf8"))).toMatchObject({ paseoEditModes: modes });
    const ask = ["ask", "other", "inspect", "--no-wait"];
    await run(ask);
    expect(daemon.calls[0]!.modeId).toBeUndefined();
    await run([...ask, "--edit"]);
    expect(daemon.calls[1]).toMatchObject({ provider: "claude", modeId: modes.claude });
    expect(daemon.modeDirectories).toEqual([daemon.calls[1]!.cwd]);
    configure("unknown-mode");
    const { error } = (await run([...ask, "--edit"], 6)).result;
    expect(error.message).toContain("Paseo could not confirm the configured edit mode");
    expect(daemon.calls).toHaveLength(2);
    f.untouched();
  } finally {
    await close();
  }
}, 30000);

test("Paseo editable team workers require the original owner opt-in on collection and replay", async () => {
  const { f, daemon, run, close } = localPaseoFixture((prompt, cwd, editable) => {
    if (prompt.includes("## Group @engineering")) return COORDINATOR_REPLY;
    if (editable) writeFileSync(join(cwd, "a.txt"), "worker change");
    return "done";
  });
  try {
    f.ok(["create", "alex", "--model", "codex/test-model", "--preset", preset.manager]);
    f.ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);
    writeFileSync(
      join(f.home, "config.yaml"),
      `runtime: paseo\npaseoEditModes:\n  codex: ${editMode.full}\n  claude: bypassPermissions\n`,
      { mode: 0o600 },
    );
    const ask = ["ask", "@engineering", "fix login", "--request-id", "team-edit"];
    const lead = (await run([...ask, "--edit-workers", "--no-wait"])).result.task;
    const collect = ["resume", String(lead.id)];
    const inbox = (await run(["inbox"])).result;
    expect(inbox[0].action).toContain(`gettomo resume ${lead.id} --edit-workers`);
    await run(collect, 5);
    await run(ask, 5);
    const other = join(f.dir, "second-project");
    git(f.dir, "clone", "-q", f.repo, other);
    const elsewhere = paseoRunner({ ...f, repo: other }, daemon, {
      GETTOMO_RUNTIME: factoryRuntime.paseo,
    });
    await elsewhere([...collect, "--edit-workers"], 5);
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.calls[0]!.modeId).toBeUndefined();
    expect(daemon.calls[0]!.cwd).toBe(f.repo);

    const report = (await run([...collect, "--edit-workers"])).result;
    expect(report.assignments[0].child.task.status).toBe(taskStatus.completed);
    const worker = daemon.calls[1]!;
    expect(worker.modeId).toBe(editMode.full);
    expect(worker.labels["gettomo.edit"]).toBe("true");
    expect(worker.cwd).not.toBe(f.repo);
    expect(readFileSync(join(worker.cwd, "a.txt"), "utf8")).toBe("worker change");
    await run([...collect, "--edit-workers"]);
    expect(daemon.calls).toHaveLength(2);

    const ordinary = (await run(["ask", "@engineering", "inspect", "--no-wait"])).result.task;
    await run(["resume", String(ordinary.id), "--edit-workers"], 5);
    await run(["resume", String(ordinary.id)]);
    expect(daemon.calls).toHaveLength(4);
    expect(daemon.calls[3]!.modeId).toBeUndefined();
    expect(daemon.calls[3]!.cwd).toBe(f.repo);

    f.ok(["set", "max", "model", "claude/sonnet"]);
    const fresh = (await run(["ask", "@engineering", "fix a second issue", "--edit-workers"]))
      .result;
    expect(fresh.assignments[0].child.task.status).toBe(taskStatus.completed);
    expect(daemon.calls[4]!.modeId).toBeUndefined();
    expect(daemon.calls[5]).toMatchObject({ provider: "claude", modeId: "bypassPermissions" });
    expect(daemon.calls[5]!.cwd).not.toBe(worker.cwd);
    expect(daemon.modeDirectories).toEqual([worker.cwd, daemon.calls[5]!.cwd]);
    f.untouched();
  } finally {
    await close();
  }
}, 30000);

test("Paseo saved replies inspect workspaces only on their original host", async () => {
  const { f, daemon, run, close } = localPaseoFixture("Done.");
  try {
    const ask = ["ask", "max", "inspect", "--edit", "--request-id", "worktree"];
    const first = (await run(ask)).result;
    const resume = ["resume", "1"];
    expect(first.workspace.path).toBe(daemon.calls[0]!.cwd);
    daemon.inspections.length = 0;
    expect((await run(resume)).result.workspace).toEqual(first.workspace);
    expect(daemon.inspections).toContain(first.task.agentId);
    daemon.inspections.length = 0;
    using db = new Database(join(f.home, "friends.db"));
    db.run("UPDATE tasks SET host='another-host'");
    db.run("UPDATE sessions SET host='another-host'");
    const saved = (await run(resume)).result;
    expect(saved.task.result).toBe("Done.");
    expect(daemon.inspections).toEqual([]);
    expect(saved.workspace).toBeUndefined();
    await run(ask, 5);
    expect(daemon.inspections).toEqual([]);
    await daemon.server.stop(true);
    const offline = (await run(resume)).result;
    expect(offline.task.result).toBe("Done.");
    expect(offline.workspace).toBeUndefined();
  } finally {
    await close();
  }
}, 30000);

test("Paseo empty editable plans refuse inspection on a different runtime", async () => {
  const { f, daemon, run, close } = localPaseoFixture(assignmentPlan([]));
  try {
    f.ok(["create", "alex", "--model", "codex/test-model", "--preset", preset.manager]);
    f.ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);
    const ask = ["ask", "@engineering", "inspect", "--edit-workers", "--request-id", "team"];
    await run(ask);
    using db = new Database(join(f.home, "friends.db"));
    db.run("UPDATE sessions SET runtime=?", [runtimeName.rex]);
    daemon.inspections.length = 0;
    await run(["resume", "1", "--edit-workers"], 5);
    await run(ask, 5);
    expect(daemon.inspections).toEqual([]);
  } finally {
    await close();
  }
}, 30000);

test("Paseo resume rejects a different turn and recovers only the original reply", async () => {
  const { f, daemon, run, close } = localPaseoFixture();
  try {
    await run(["ask", "max", "inspect", "--edit", "--no-wait"]);
    const original = daemon.calls[0]!;
    const messageId = original.clientMessageId;
    daemon.allow();
    original.clientMessageId = "unrelated-later-turn";
    const resume = ["resume", "1"];
    const { error } = (await run(resume, 5)).result;
    expect(error.code).toBe(turnError.uncertain);
    expect(error.message).toContain("gettomo task 1");
    expect(error.message).not.toMatch(/run 'gettomo resume 1' later|unrelated-later-turn/);
    original.clientMessageId = messageId;
    expect((await run(resume)).result.task.result).toBe("fixed");
    expect(daemon.calls).toHaveLength(1);
    f.untouched();
  } finally {
    await close();
  }
}, 30000);

async function boardFixture(
  host: (typeof factoryRuntime)[keyof typeof factoryRuntime] = factoryRuntime.orca,
) {
  // Seed both rosters offline. Only the Factory invocation selects the host.
  const f = forge(factoryRuntime.orca);
  const vb = join(root, "plugins/vercel-factory/node_modules/.bin/vb");
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = String(listener.port);
  listener.stop(true);
  const extra = { BOARD_URL: "http://127.0.0.1:" + port + "/api/board" };
  const env = { ...f.env, ...extra };
  const server = Bun.spawn(
    [vb, "serve", "--dir", join(f.dir, "board"), "--port", port, "--no-inspect", "--no-open"],
    { cwd: f.dir, env, stdout: "pipe", stderr: "pipe" },
  );
  try {
    const board = (...args: string[]) => {
      const r = Bun.spawnSync([vb, ...args, "--json"], { cwd: f.dir, env });
      expect(r.exitCode, r.stderr.toString() + r.stdout.toString()).toBe(0);
      return JSON.parse(r.stdout.toString());
    };
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(extra.BOARD_URL).then(
          () => true,
          () => false,
        )
      )
        break;
      await Bun.sleep(50);
    }
    const task = (text: string) =>
      board("tasks", "create", "engineering", text, "--for", "gettomo").task;
    const unrelated = board("tasks", "create", "engineering", "Skip this").task;
    f.ok(["create", "qa", "--model", "codex/test-model", "--preset", "engineer"]);
    f.ok(["plugin", "install", "vercel-factory"]);
    const dir = join(f.home, "plugins/vercel-factory/data");
    const record = JSON.parse(readFileSync(join(dir, "../installed.json"), "utf8"));
    const worker = join(dir, "..", record.digest + ".js");
    const config = {
      url: extra.BOARD_URL,
      owner: unrelated.task.owner,
      channel: "engineering",
      repo: "acme/app",
      checkout: f.repo,
      base: "main",
      builder: "max",
      reviewer: "qa",
      checks: ["grep -q 'WRITE fixed' a.txt"],
    };
    writeFileSync(join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
    const command = ["plugin", "run", "vercel-factory"];
    const once = [...command, "--runtime", host, "--channel", "engineering", "--once"];
    return { f, vb, extra, server, board, task, unrelated, dir, config, command, once, worker };
  } catch (error) {
    server.kill();
    await server.exited;
    throw error;
  }
}

async function configureFactory(
  fixture: { f: Pick<ReturnType<typeof project>, "repo" | "env">; extra: { BOARD_URL: string } },
  answers: string[],
  status: number,
  env: Record<string, string> = {},
) {
  const { f, extra } = fixture;
  const proc = Bun.spawn([cli, "plugin", "setup", "vercel-factory", "--json"], {
    cwd: f.repo,
    env: {
      ...f.env,
      ...extra,
      GETTOMO_PASEO_URL: "ws://127.0.0.1:9/ws",
      ...env,
      VERCEL_TOKEN: "private-token",
    },
    stdin: Buffer.from(answers.join("\n") + "\n"),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
  expect(code, err + out).toBe(status);
  expect(err + out).not.toContain("private-token");
  expect(err + out).not.toContain("manual-secret");
  const result = JSON.parse(out);
  if (status === 0) {
    for (const text of ["Orca", "Paseo", "register", "acme/app", "main", "max", "qa", "Eve"])
      expect(err).toContain(text);
    expect(err).toContain(env["GETTOMO_PASEO_URL"] ? "Paseo: reachable" : "start a local daemon");
    expect(result.status).toBe(answers.at(-1) === "yes" ? "saved" : "cancelled");
  }
  return { result, stderr: err, output: err + out };
}
if (process.env["GETTOMO_TEST_FACTORY"] === "1") {
  test("Board factory setup explains how to start an unavailable local Board without saving", async () => {
    const f = project(factoryRuntime.orca);
    git(f.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    f.ok(["create", "qa", "--model", "codex/test-model", "--preset", "engineer"]);
    f.ok(["plugin", "install", "vercel-factory"]);
    const dir = join(f.home, "plugins/vercel-factory/data");
    const extra = { BOARD_URL: "http://127.0.0.1:0/api/board?token=url-secret" };
    const { result, output } = await configureFactory(
      { f, extra },
      ["owner", "engineering", "max", "qa", "echo check-secret", "yes"],
      2,
    );
    expect(readdirSync(dir)).toEqual([]);
    expect(result.error.message).toContain("vb serve");
    expect(result.error.message).toContain("BOARD_URL");
    expect(result.error.message).toMatch(/retry/i);
    expect(output).not.toMatch(
      /config\.json|chmod|url-secret|check-secret|ECONNREFUSED|fetch failed/i,
    );
  });
  test("Board factory setup accepts nested Board channels on first save and rerun", async () => {
    const fixture = await boardFixture();
    const { config, dir, server } = fixture;
    try {
      const file = join(dir, "config.json");
      unlinkSync(file);
      const channel = "www/production";
      const answers = [config.owner, channel, "max", "qa", config.checks[0]!, "yes"];
      await configureFactory(fixture, answers, 0);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...config, channel });
      await configureFactory(fixture, ["", "", "", "", "", "yes"], 0);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...config, channel });
    } finally {
      server.kill();
      await server.exited;
    }
  }, 30000);
  test("Board factory setup rejects invalid Board channels before overwriting settings", async () => {
    const fixture = await boardFixture();
    const { dir, server } = fixture;
    try {
      const file = join(dir, "config.json");
      const saved = readFileSync(file, "utf8");
      for (const channel of ["Engineering", "foo.bar", "_ops", "a//b", "a".repeat(2049)]) {
        await configureFactory(fixture, ["", channel, "", "", "", "yes"], 2);
        expect(readFileSync(file, "utf8")).toBe(saved);
      }
    } finally {
      server.kill();
      await server.exited;
    }
  }, 30000);
  test("Board factory setup guides Orca and preserves manual settings and approval bindings", async () => {
    const fixture = await boardFixture();
    const { f, config, dir, server, task, board, once, extra, command } = fixture;
    try {
      const fix = task("WRITE fixed");
      const file = join(dir, "config.json");
      unlinkSync(file);
      const marker = join(f.dir, "unexpected-check");
      config.checks[0] = 'touch "' + marker + '" && ' + config.checks[0];
      const answers = [config.owner, config.channel, "max", "qa", config.checks[0]!, "yes"];
      const mismatch = await configureFactory(fixture, ["wrong-owner", ...answers.slice(1)], 2);
      const ownerSource = "task.task.owner from the vb tasks create --json response";
      expect(mismatch.stderr).toContain(`Board owner ID (${ownerSource})`);
      expect(mismatch.result.error.message).toContain(ownerSource);
      expect(mismatch.output).not.toContain("wrong-owner");
      expect(mismatch.output).not.toContain(config.checks[0]!);
      expect(existsSync(file)).toBe(false);
      await configureFactory(fixture, answers, 0);
      expect(existsSync(marker)).toBe(false);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(config);
      expect(board("read", fix.id).message.task.state).toBe("ready");
      expect(existsSync(join(f.dir, "turns"))).toBe(false);
      expect(f.prs()).toHaveLength(0);
      const manual = JSON.stringify({ custom: "manual-secret", ...config });
      writeFileSync(file, manual);
      const preview = f.ok(once, extra);
      expect(preview.status).toBe("awaiting_approval");
      const binding = join(dir, fix.id + ".json");
      const saved = readFileSync(binding, "utf8");
      for (const reviewer of ["max", "unknown"]) {
        await configureFactory(fixture, ["", "", "", reviewer, "", "yes"], 2);
        expect(readFileSync(file, "utf8")).toBe(manual);
      }
      await configureFactory(fixture, ["", "changed", "", "", "", "yes"], 2);
      expect(readFileSync(file, "utf8")).toBe(manual);
      await configureFactory(fixture, ["", "changed", "", "", "", "no"], 0);
      expect(readFileSync(file, "utf8")).toBe(manual);
      await configureFactory(fixture, ["", "", "", "", "", "yes"], 0);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(manual));
      expect(readFileSync(binding, "utf8")).toBe(saved);
      expect(f.ok([...command, "--resume", fix.id], extra).approval).toBe(preview.approval);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);
  test("Board factory rejects unknown and conflicting options before loading private configuration", () => {
    const f = sandbox();
    f.json(["plugin", "install", "vercel-factory"]);
    const run = ["plugin", "run", "vercel-factory"];
    const secret = "demo-approval";
    for (const options of [
      ["--once", "--resume", "1", "--approve", secret],
      ["--unknown=" + secret],
      ["--approve=" + secret, "--resume", "1", "--approve", secret],
      ["--resume", "1", "--approve"],
    ]) {
      const result = f.run([...run, ...options, "--json"]);
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).error.message).toContain("--once");
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
  });
  for (const interruption of ["cancellation", "worker exit"] as const)
    test("Board factory Paseo fixture stops an active edit on " + interruption, async () => {
      const { f, server, extra, task, board, once, worker } = await boardFixture(
        factoryRuntime.paseo,
      );
      const daemon = paseoDaemon(f.home);
      try {
        const fix = task("WRITE early");
        const env = { ...f.env, ...extra, GETTOMO_PASEO_URL: daemon.GETTOMO_PASEO_URL };
        const child =
          interruption === "cancellation"
            ? Bun.spawn([cli, ...once, "--json"], {
                cwd: f.repo,
                env,
                timeout: 30000,
                stderr: "pipe",
              })
            : Bun.spawn([process.execPath, worker], {
                cwd: f.repo,
                env,
                stdin: new Blob([
                  JSON.stringify({
                    cli,
                    home: f.home,
                    runtime: factoryRuntime.paseo,
                    args: ["--once", "--channel", "engineering"],
                  }),
                ]),
              });
        let progress = "";
        const collect = (async () => {
          if (child.stderr)
            for await (const chunk of child.stderr) progress += Buffer.from(chunk).toString();
        })();
        try {
          for (let i = 0; i < 400 && !daemon.calls[0]?.waiting; i++) await Bun.sleep(25);
          const builder = daemon.calls[0]!;
          expect(builder.waiting).toBe(true);
          if (interruption === "cancellation") {
            expect(child.exitCode).toBeNull();
            expect(progress).toContain("Board task #" + fix.id + " · Building");
            expect(progress).not.toMatch(/passed|WRITE early|approval/);
            board("tasks", "cancel", fix.id, "stopped");
          } else child.kill("SIGKILL");
          expect(await child.exited).not.toBe(0);
          await collect;
          if (interruption === "cancellation") {
            expect(progress).toContain("Check Board");
            expect(progress).not.toContain("passed");
          }
          for (let i = 0; i < 200 && !builder.stopped; i++) await Bun.sleep(25);
          expect(readFileSync(join(builder.cwd, "a.txt"), "utf8")).toBe("WRITE early");
          await daemon.releaseLateWrite();
          expect(existsSync(join(builder.cwd, "late.txt"))).toBe(false);
          expect(builder.stopped).toBe(true);
          expect(daemon.calls).toHaveLength(1);
          expect(board("read", fix.id).message.task.state).toBe(
            interruption === "cancellation" ? "canceled" : "claimed",
          );
          // On worker exit the surviving CLI saves its result after the daemon acknowledges reload.
          let status = f.ok(["task", "1"]).task.status;
          for (let i = 0; i < 20 && status === "running"; i++) {
            await Bun.sleep(100);
            status = f.ok(["task", "1"]).task.status;
          }
          expect(status).toBe("failed");
          expect(f.prs()).toHaveLength(0);
          expect(f.branches()).toHaveLength(1);
          f.untouched();
        } finally {
          if (child.exitCode === null && !child.signalCode) child.kill();
        }
      } finally {
        await daemon.server.stop(true);
        server.kill();
        await server.exited;
      }
    }, 45000);
  test("Board factory Paseo fixture rejects remote edits", async () => {
    const { f, server, extra, task, board, once } = await boardFixture(factoryRuntime.paseo);
    try {
      const fix = task("WRITE fixed");
      const remoteHost = { ...extra, GETTOMO_PASEO_URL: "ws://192.0.2.1:9/ws" };
      const result = f.run(once, remoteHost);
      const remote = f.run(
        ["ask", "max", "WRITE fixed", "--edit", "--runtime", factoryRuntime.paseo],
        remoteHost,
      );
      expect(remote.stderr.toString()).toContain("cannot run editable sessions");
      expect(existsSync(join(f.home, "worktrees"))).toBe(false);
      expect(result.exitCode).not.toBe(0);
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.prs()).toHaveLength(0);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 30000);
  test("Board factory preserves a failed Paseo turn without suggesting endless resume", async () => {
    const { f, server, extra, task, board, once, command } = await boardFixture(
      factoryRuntime.paseo,
    );
    const daemon = paseoDaemon(f.home);
    const run = paseoRunner(f, daemon, extra);
    try {
      const fix = task("WRITE fixed PERMISSION");
      await run(once, 1);
      daemon.calls[0]!.failed = true;
      board("tasks", "unblock", fix.id);
      const { result, progress } = await run([...command, "--resume", fix.id], 1);
      expect(result.error.message).toContain("gettomo task 1");
      expect(result.error.message).toContain("worktree");
      expect(result.error.message).toContain("new task");
      expect(progress + result.error.message).not.toMatch(
        /private failure|Resume with the same|--approve/,
      );
      expect(board("read", fix.id).message.task.state).toBe(boardState.blocked);
      expect(daemon.calls).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      f.untouched();
    } finally {
      await daemon.server.stop(true);
      server.kill();
      await server.exited;
    }
  }, 45000);
  test("Board factory setup on Paseo resumes permission and recovers one reviewed PR", async () => {
    const fixture = await boardFixture(factoryRuntime.paseo);
    const { f, server, extra, task, board, once, command, config, dir } = fixture;
    const daemon = paseoDaemon(f.home);
    const invoke = paseoRunner(f, daemon, extra);
    let progress = "";
    const run = async (args: string[], expectedExit = 0, env: Record<string, string> = {}) => {
      const response = await invoke(args, expectedExit, env);
      progress = response.progress;
      expect(progress).not.toMatch(/WRITE fixed|PERMISSION|diff --git|--approve/);
      return response.result;
    };
    try {
      unlinkSync(join(dir, "config.json"));
      await configureFactory(
        fixture,
        [config.owner, config.channel, config.builder, config.reviewer, config.checks[0]!, "yes"],
        0,
        { GETTOMO_PASEO_URL: daemon.GETTOMO_PASEO_URL },
      );
      expect(daemon.calls).toHaveLength(0);
      const defaults = join(f.home, "config.yaml");
      writeFileSync(
        defaults,
        `runtime: ${factoryRuntime.paseo}\npaseoCodexEditMode: ${editMode.review}\n`,
        {
          mode: 0o600,
        },
      );
      const fix = task("WRITE fixed PERMISSION");
      const resume = [...command, "--resume", fix.id];
      const paused = (await run(once, 1)).error.message;
      expect(paused).toContain("needs-attention");
      expect(paused).toContain("paseo inspect " + daemon.calls[0]!.id);
      expect(paused).toContain("vb tasks unblock " + fix.id);
      expect(paused).toContain("gettomo plugin run vercel-factory --resume " + fix.id);
      expect(paused).not.toContain("--approve");
      expect(progress).toContain("Board task #" + fix.id + " · local task #1");
      expect(progress).toContain("permission");
      expect(progress).not.toContain("passed");
      await run(resume, 1);
      expect(progress).toContain("Blocked");
      expect(progress).not.toMatch(/Building|passed/);
      expect(daemon.calls).toHaveLength(1);
      expect(board("read", fix.id).message.task.state).toBe(boardState.blocked);
      const builder = daemon.calls[0]!;
      expect(builder.modeId).toBe(editMode.review);
      expect(builder.labels["gettomo.edit"]).toBe("true");
      expect(builder.cwd).not.toBe(f.repo);
      expect(git(builder.cwd, "rev-parse", "HEAD")).toBe(git(f.repo, "rev-parse", "HEAD"));
      expect(
        Bun.spawnSync(["grep", "-q", "WRITE fixed", "a.txt"], { cwd: builder.cwd }).exitCode,
      ).toBe(1);
      expect(readFileSync(join(builder.cwd, "a.txt"), "utf8")).toBe("committed\n");
      writeFileSync(
        defaults,
        `runtime: ${factoryRuntime.paseo}\npaseoCodexEditMode: ${editMode.full}\n`,
      );
      daemon.allow();
      board("tasks", "unblock", fix.id);
      const preview = await run(resume);
      expect(preview.status).toBe("awaiting_approval");
      expect(progress).toMatch(
        /Resuming.*Running checks.*Checks passed.*Reviewing.*Review passed.*Awaiting approval/s,
      );
      expect(progress).not.toContain(preview.approval);
      expect((await run(resume)).approval).toBe(preview.approval);
      expect(progress).toContain("Awaiting approval");
      expect(progress).not.toMatch(/Building|Running checks|Reviewing/);
      expect(progress).not.toContain(preview.approval);
      expect(daemon.calls).toHaveLength(2);
      expect(daemon.calls[1]!.modeId).toBeUndefined();
      expect(daemon.calls[1]!.labels["gettomo.edit"]).toBeUndefined();
      expect(daemon.calls[1]!.id).not.toBe(builder.id);
      expect(daemon.calls[1]!.prompt).toContain("Review candidate " + preview.tree);
      expect(daemon.calls[1]!.prompt).toContain("+WRITE fixed");
      expect(f.prs()).toHaveLength(0);
      await run([...resume, "--approve", preview.approval], 1, { INTERRUPT_AFTER_CREATE: "1" });
      expect(progress).not.toContain(preview.approval);
      expect(board("read", fix.id).message.task.state).toBe("claimed");
      expect(f.prs()).toHaveLength(1);
      for (let i = 0; i < 2; i++) expect((await run(resume)).url).toBe(f.prs()[0].url);
      expect(f.prs()).toHaveLength(1);
      expect(git(f.bare, "rev-parse", f.prs()[0].headRefOid + "^{tree}")).toBe(preview.tree);
      const thread = board("read", fix.id);
      expect(thread.message.task.state).toBe("completed");
      expect(thread.replies.filter((m: any) => m.text.includes(f.prs()[0].url))).toHaveLength(1);
      expect(daemon.calls).toHaveLength(2);
      f.untouched();
    } finally {
      await daemon.server.stop(true);
      server.kill();
      await server.exited;
    }
  }, 120000);
  test("Board factory requires a fresh review and approval after an unconfirmed missing push", async () => {
    const { f, extra, server, board, task, command, once } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      const resume = [...command, "--resume", fix.id];
      const first = f.ok(once, extra);
      const approve = [...resume, "--approve", first.approval];
      expect(f.run(approve, { ...extra, FAIL_BEFORE_PUSH: "1" }).exitCode).not.toBe(0);
      expect(f.branches()).toHaveLength(1);
      const retry = f.ok(resume, extra);
      expect(retry.status).toBe("awaiting_approval");
      expect(retry.branch).not.toBe(first.branch);
      expect(retry.approval).not.toBe(first.approval);
      expect(retry.tree).toBe(first.tree);
      expect(f.ok(resume, extra).approval).toBe(retry.approval);
      expect(f.run(approve, extra).exitCode).not.toBe(0);
      expect(f.branches()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      const done = f.ok([...resume, "--approve", retry.approval], extra);
      expect(done.status).toBe("completed");
      expect(f.prs()).toHaveLength(1);
      expect(f.prs()[0].head).toBe(retry.branch);
      expect(f.calls()).toHaveLength(3);
      expect(board("read", fix.id).message.task.result).toBe(done.url);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 90000);

  test("Board factory publishes exactly the approved public proposal and preserves human edits", async () => {
    const { f, extra, server, task, command, once, dir, config } = await boardFixture();
    try {
      const fix = task("WRITE fixed private-board-note /Users/alice/private token=TEST_VALUE");
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          ...config,
          checks: [...config.checks, "echo sensitive-check-output"],
        }),
      );
      const resume = [...command, "--resume", fix.id];
      const first = f.ok(once, extra);
      expect(first.pr.title).toContain("a.txt");
      expect(first.pr.body).toContain("2 local checks passed");
      expect(first.pr.body).toContain("Independent review passed");
      expect(first.pr.body).not.toContain("Observed");
      expect(first.message).toContain(first.pr.body);
      for (const value of [
        "private-board-note",
        "/Users/alice",
        "TEST_VALUE",
        "sensitive-check-output",
        first.approval,
        f.dir,
      ])
        expect(JSON.stringify(first.pr)).not.toContain(value);
      for (const [flag, text] of [
        ["--summary", "/Users/alice/private"],
        ["--summary", "token=TEST_VALUE"],
        ["--summary", first.approval],
        ["--summary", "one\ntwo"],
        ["--observed", 'Login failed for {"token":"TEST_VALUE"}'],
        ["--observed", '{"password":"TEST_VALUE"}'],
        ["--limits", "{'api_key': 'TEST_VALUE'}"],
      ] as const) {
        const rejected = f.run([...resume, flag, text], extra);
        expect(rejected.exitCode).not.toBe(0);
        expect(rejected.stderr.toString() + rejected.stdout.toString()).not.toContain(text);
      }
      const title = "Keep CLI/SDK filters on refresh";
      const summary = "Restore the selected filter when /new reloads the list.";
      const edited = f.ok([...resume, "--pr-title", title, "--summary", summary], extra);
      expect(edited.approval).not.toBe(first.approval);
      const changed = f.ok(
        [...resume, "--observed", "Refresh cleared the filter.", "--limits", "Desktop only."],
        extra,
      );
      expect(changed.approval).not.toBe(edited.approval);
      expect(changed.commit).toBe(first.commit);
      expect(changed.tree).toBe(first.tree);
      expect(changed.pr.title).toBe(title);
      for (const text of [
        summary,
        "Refresh cleared the filter.",
        "Desktop only.",
        "2 local checks passed",
        "## Files",
      ])
        expect(changed.pr.body).toContain(text);
      expect(f.ok(resume, extra).pr).toEqual(changed.pr);
      expect(f.run([...resume, "--approve", edited.approval], extra).exitCode).not.toBe(0);
      expect(
        f.run([...resume, "--approve", changed.approval, "--summary", "Replace"], extra).exitCode,
      ).not.toBe(0);
      expect(f.branches()).toHaveLength(1);
      expect(
        f.run([...resume, "--approve", changed.approval], { ...extra, INTERRUPT_AFTER_CREATE: "1" })
          .exitCode,
      ).not.toBe(0);
      expect(f.prs()[0]).toMatchObject(changed.pr);
      const human = { ...f.prs()[0], title: "Edited on GitHub", body: "Keep this note" };
      writeFileSync(f.db, JSON.stringify([human]));
      expect(f.ok(resume, extra).url).toBe(human.url);
      expect(f.prs()).toEqual([human]);
      expect(f.calls()).toHaveLength(2);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 90000);

  test("Board factory rechecks a publication receipt after an empty PR listing", async () => {
    const { f, extra, server, board, task, command, once } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      const resume = [...command, "--resume", fix.id];
      const preview = f.ok(once, extra);
      const approve = [...resume, "--approve", preview.approval];
      expect(f.run(approve, { ...extra, INTERRUPT_AFTER_CREATE: "1" }).exitCode).not.toBe(0);
      expect(f.prs()).toHaveLength(1);
      expect(f.ok(resume, { ...extra, GH_MALFORMED: "[]" }).approval).toBe(preview.approval);
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      const url = f.prs()[0].url;
      expect(f.ok(resume, extra).url).toBe(url);
      expect(f.ok(resume, extra).url).toBe(url);
      expect(board("read", fix.id).message.task.result).toBe(url);
      expect(readFileSync(join(f.dir, "pushes"), "utf8")).toBe("1");
      expect(readFileSync(f.db + ".log", "utf8").match(/"create"/g)).toHaveLength(1);
      expect(f.calls()).toHaveLength(2);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory requires approval after a push and respects a later branch deletion", async () => {
    const { f, extra, server, board, task, command, once } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      const resume = [...command, "--resume", fix.id];
      const preview = f.ok(once, extra);
      const approve = [...resume, "--approve", preview.approval];
      expect(f.run(approve, { ...extra, GH_FAIL_CREATE: "1" }).exitCode).not.toBe(0);
      expect(git(f.bare, "rev-parse", preview.branch)).toBe(preview.commit);
      for (let restart = 0; restart < 2; restart++)
        expect(f.ok(resume, extra).approval).toBe(preview.approval);
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.prs()).toHaveLength(0);
      git(f.bare, "branch", "-D", preview.branch);
      expect(f.run(approve, extra).exitCode).not.toBe(0);
      expect(f.branches()).toHaveLength(1);
      expect(readFileSync(join(f.dir, "pushes"), "utf8")).toBe("1");
      expect(f.prs()).toHaveLength(0);
      expect(f.calls()).toHaveLength(2);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory holds a failed publication check for retry without another build", async () => {
    const { f, extra, server, board, task, dir, config, command, once } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          ...config,
          checks: [...config.checks, 'test "$FAIL_FINAL_CHECK" != 1'],
        }),
      );
      const preview = f.ok(once, extra);
      const publish = [...command, "--resume", fix.id, "--approve", preview.approval];
      const failure = f.run(publish, { ...extra, FAIL_FINAL_CHECK: "1" });
      expect(failure.exitCode).toBe(1);
      expect(JSON.parse(failure.stdout.toString()).error.message).toContain("Check #2");
      expect(failure.stderr.toString()).toContain("retry approval");
      expect(failure.stdout.toString() + failure.stderr.toString()).not.toContain(
        "FAIL_FINAL_CHECK",
      );
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.branches()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      expect(f.ok(publish, extra).status).toBe("completed");
      expect(f.calls()).toHaveLength(2);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  for (const change of ["branch", "settings"] as const)
    test("Board factory refuses PR creation after a post-push " + change + " change", async () => {
      const { f, extra, server, task, board, once, command, dir, config } = await boardFixture();
      try {
        const fix = task("WRITE fixed");
        const preview = f.ok(once, extra);
        const env: Record<string, string> =
          change === "branch"
            ? { DRIFT_AFTER_PUSH: "refs/heads/" + preview.branch }
            : {
                POLICY_AFTER_PUSH: join(dir, "config.json"),
                CHANGED_POLICY: JSON.stringify({ ...config, checks: ["false"] }),
              };
        const publish = [...command, "--resume", fix.id, "--approve", preview.approval];
        expect(f.run(publish, { ...extra, ...env }).exitCode).not.toBe(0);
        expect(f.branches()).toHaveLength(2);
        expect(git(f.bare, "rev-parse", preview.branch)).toBe(
          change === "branch" ? git(f.bare, "rev-parse", "main") : preview.commit,
        );
        expect(f.prs()).toHaveLength(0);
        expect(readFileSync(f.db + ".log", "utf8")).not.toContain('"create"');
        expect(board("read", fix.id).message.task.state).toBe("claimed");
        expect(f.calls()).toHaveLength(2);
        f.untouched();
      } finally {
        server.kill();
        await server.exited;
      }
    }, 60000);

  test("Board factory stops the Orca builder after cancellation", async () => {
    const { f, vb, extra, server, board, task, once } = await boardFixture();
    try {
      const active = task("WRITE early CANCEL_BUILDER LATE_EDIT");
      expect(
        f.run(once, { ...extra, VB_BIN: vb, TEST_URL: extra.BOARD_URL, TEST_TASK: active.id })
          .exitCode,
      ).not.toBe(0);
      expect(board("read", active.id).message.task.state).toBe("canceled");
      expect(f.calls()).toHaveLength(1);
      expect(f.ok(["task", "1"]).task.status).toBe("failed");
      expect(existsSync(join(f.calls()[0].cwd, "late.txt"))).toBe(false);
      expect(f.prs()).toHaveLength(0);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 40000);

  test("Board factory loses its worker during an Orca edit without publishing", async () => {
    const { f, extra, server, task, board, worker } = await boardFixture();
    try {
      const fix = task("WRITE fixed HOLD LATE_EDIT");
      const child = Bun.spawn([process.execPath, worker], {
        env: { ...f.env, ...extra },
        cwd: f.repo,
        stdin: new Blob([
          JSON.stringify({
            cli,
            home: f.home,
            runtime: factoryRuntime.orca,
            args: ["--once", "--channel", "engineering"],
          }),
        ]),
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        for (let i = 0; i < 400 && !existsSync(join(f.dir, "turns")); i++) await Bun.sleep(25);
        const tree = f.calls()[0].cwd;
        child.kill("SIGKILL");
        await child.exited;
        await Bun.sleep(2000);
        expect(existsSync(join(tree, "late.txt"))).toBe(false);
        expect(f.ok(["task", "1"]).task.status).toBe("failed");
        expect(board("read", fix.id).message.task.state).toBe("claimed");
        expect(f.calls()).toHaveLength(1);
        expect(f.prs()).toHaveLength(0);
        expect(f.branches()).toHaveLength(1);
        f.untouched();
      } finally {
        if (child.exitCode === null && !child.signalCode) child.kill();
      }
    } finally {
      server.kill();
      await server.exited;
    }
  }, 30000);

  for (const cause of ["check", "review"] as const)
    test("Board factory repairs one failed " + cause + " in the original session", async () => {
      const { f, extra, server, task, board, once } = await boardFixture();
      try {
        const fix = task(cause === "check" ? "WRITE broken" : "WRITE fixed");
        const output = f.run(once, { ...extra, FIX_ON_REPAIR: "1", REJECT_REVIEW: "1" });
        expect(output.exitCode).toBe(0);
        const result = JSON.parse(output.stdout.toString());
        const progress = output.stderr.toString();
        expect(progress).toContain(cause === "check" ? "Check failed" : "Review requested changes");
        expect(progress).toMatch(
          /Repairing.*Running checks.*Checks passed.*Reviewing.*Review passed/s,
        );
        expect(progress).not.toContain(result.approval);
        expect(progress).not.toMatch(/WRITE |fix the regression|diff --git/);
        expect(result.status).toBe("awaiting_approval");
        const calls = f.calls();
        expect(calls).toHaveLength(cause === "check" ? 3 : 4);
        const repair = calls.at(-2);
        expect(JSON.stringify(repair.args)).not.toContain("fix the regression");
        expect(repair.resume).toBe(calls[0].sid);
        expect(repair.cwd).toBe(calls[0].cwd);
        expect(repair.prompt).toContain(cause === "check" ? "check" : "fix the regression");
        expect(calls.at(-1).sid).not.toBe(repair.sid);
        expect(calls.at(-1).prompt).toContain("+WRITE fixed by repair");
        expect(calls.at(-1).prompt).toContain(result.tree);
        expect(board("read", fix.id).message.task.state).toBe("blocked");
        expect(f.prs()).toHaveLength(0);
        f.untouched();
      } finally {
        server.kill();
        await server.exited;
      }
    }, 75000);

  test("Board factory refuses a first repair when the builder tree changed during checks", async () => {
    const { f, extra, server, task, once, dir, config } = await boardFixture();
    try {
      // The check runs in a disposable tree. Simulate another editor in the builder tree.
      const check = join(f.dir, "drift.cjs");
      writeFileSync(
        check,
        `const fs = require("node:fs");
        const { cwd } = JSON.parse(fs.readFileSync(process.env.TURNS, "utf8"));
        fs.writeFileSync(cwd + "/a.txt", "different work");
        require("node:assert").fail("broken result");`,
      );
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ ...config, checks: [`node "${check}"`] }),
      );
      const fix = task("WRITE broken");
      const result = f.run(once, extra);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(
        "Candidate or configuration changed before repair",
      );
      expect(JSON.parse(readFileSync(join(dir, fix.id + ".json"), "utf8")).repair).toBeUndefined();
      expect(f.calls()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory binds fresh repairs once and rechecks unsent repairs on restart", async () => {
    const { f, extra, server, task, board, worker, command, dir } = await boardFixture();
    try {
      // Forward to the real CLI, stopping at the dispatch boundary to leave an unsent receipt.
      const probe = join(f.dir, "probe.js");
      const log = join(f.dir, "operations");
      writeScript(
        probe,
        `import { appendFileSync } from "node:fs";
        const args = process.argv.slice(2);
        appendFileSync(${JSON.stringify(log)}, (args[0] === "deliver" ? args[1] : args[0]) + "\\n");
        if (args[0] === "resume") process.exit(1);
        const result = Bun.spawnSync([${JSON.stringify(cli)}, ...args], {stdio:["inherit","inherit","inherit"]});
        process.exit(result.exitCode ?? 1);`,
      );
      const fix = task("WRITE broken");
      const result = Bun.spawnSync([process.execPath, worker], {
        env: { ...f.env, ...extra },
        cwd: f.repo,
        stdin: new Blob([
          JSON.stringify({
            cli: probe,
            home: f.home,
            runtime: factoryRuntime.orca,
            args: ["--once", "--channel", "engineering"],
          }),
        ]),
      });
      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(readFileSync(join(dir, fix.id + ".json"), "utf8")).repair).toBeTruthy();
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "ask",
        "preview",
        "verify",
        "preview",
        "resume",
      ]);
      writeFileSync(join(f.calls()[0].cwd, "a.txt"), "different work");
      board("tasks", "unblock", fix.id);
      const resumed = f.run([...command, "--resume", fix.id], extra);
      expect(resumed.exitCode).not.toBe(0);
      expect(resumed.stderr.toString()).toContain("Repair candidate changed");
      expect(f.calls()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory replays a lost repair receipt and blocks a second rejection", async () => {
    const { f, extra, server, task, board, once, command, dir } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      const reject = { ...extra, REJECT_REVIEW: "1" };
      expect(f.run(once, reject).exitCode).not.toBe(0);
      const calls = f.calls();
      expect(calls).toHaveLength(4);
      expect(calls[3].sid).not.toBe(calls[1].sid);
      expect(JSON.stringify(board("read", fix.id).message.task.blocked)).toContain(
        "after one repair",
      );
      // Restore the worker checkpoint immediately before dispatch. The CLI
      // still has the receipt and must not deliver another follow-up.
      const path = join(dir, fix.id + ".json");
      const saved = JSON.parse(readFileSync(path, "utf8"));
      saved.build = saved.repair.parent;
      delete saved.blocker;
      writeFileSync(path, JSON.stringify(saved));
      for (let restart = 0; restart < 2; restart++) {
        board("tasks", "unblock", fix.id);
        expect(f.run([...command, "--resume", fix.id], reject).exitCode).not.toBe(0);
        expect(JSON.parse(readFileSync(path, "utf8")).blocker).toContain("after one repair");
        expect(f.calls()).toHaveLength(4);
      }
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 75000);

  test("Board factory distinguishes Bun assertion failures from credential assertions", async () => {
    const { f, extra, server, task, board, once, dir, config } = await boardFixture();
    try {
      const checks = [
        'node -e \'require("node:assert").ok(process.env.MISSING_FACTORY_TEST_TOKEN, "Authentication required: missing test token")\'',
        'bun -e \'import {expect} from "bun:test"; expect(await Bun.file("a.txt").text()).toBe("WRITE fixed by repair")\'',
      ];
      const counts = [];
      for (const check of checks) {
        writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, checks: [check] }));
        const fix = task("WRITE broken");
        const before = existsSync(join(f.dir, "turns")) ? f.calls().length : 0;
        const result = f.run(once, { ...extra, FIX_ON_REPAIR: "1" });
        counts.push([result.exitCode, f.calls().length - before]);
        expect(board("read", fix.id).message.task.state).toBe("blocked");
      }
      expect(counts).toEqual([
        [1, 1],
        [0, 3],
      ]);
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 75000);

  test("Board factory blocks a missing token assertion without a repair", async () => {
    const { f, extra, server, task, board, once, dir, config } = await boardFixture();
    try {
      const script = join(f.dir, "setup.cjs");
      writeFileSync(
        script,
        'delete process.env.MISSING_FACTORY_TEST_TOKEN; require("node:assert").ok(process.env.MISSING_FACTORY_TEST_TOKEN, "Missing MISSING_FACTORY_TEST_TOKEN")',
      );
      const check = `node "${script}"`;
      writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, checks: [check] }));
      const fix = task("WRITE broken");
      expect(f.run(once, extra).exitCode).not.toBe(0);
      const blocked = board("read", fix.id).message.task;
      expect(blocked.state).toBe("blocked");
      expect(f.calls()).toHaveLength(1);
      expect(JSON.stringify(blocked.blocked)).not.toContain("MISSING_FACTORY_TEST_TOKEN");
      expect(JSON.stringify(blocked.blocked)).toContain("setup");
      writeFileSync(
        script,
        'const {expect} = require("bun:test"); expect(process.env.MISSING_FACTORY_TEST_TOKEN, "Missing MISSING_FACTORY_TEST_TOKEN").toBeDefined()',
      );
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ ...config, checks: [`bun "${script}"`] }),
      );
      task("WRITE broken");
      expect(f.run(once, extra).exitCode).not.toBe(0);
      expect(f.calls()).toHaveLength(2);
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory repairs a failing comparison with login as data", async () => {
    const { f, extra, server, task, board, once, dir, config } = await boardFixture();
    try {
      const check = `node -e 'const page = require("node:fs").readFileSync("a.txt","utf8") === "WRITE fixed by repair" ? "login" : "home"; require("node:assert").strictEqual(page, "login")'`;
      writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, checks: [check] }));
      const fix = task("WRITE broken");
      const result = f.run(once, { ...extra, FIX_ON_REPAIR: "1" });
      const calls = f.calls();
      expect(calls).toHaveLength(3);
      expect(result.exitCode).toBe(0);
      expect(calls[1].resume).toBe(calls[0].sid);
      expect(calls[1].cwd).toBe(calls[0].cwd);
      expect(calls[2].prompt).toContain("+WRITE fixed by repair");
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory never repairs mismatched verdicts or missing check tools", async () => {
    const { f, extra, server, task, board, once, dir, config } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      expect(
        f.run(once, { ...extra, BAD_VERDICT: "NEEDS_CHANGES " + "0".repeat(40) + " wrong tree" })
          .exitCode,
      ).not.toBe(0);
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.calls()).toHaveLength(2);
      const path = join(dir, fix.id + ".json");
      const saved = JSON.parse(readFileSync(path, "utf8"));
      const builder = f.ok(["task", String(saved.build)]).task;
      saved.repair = {
        parent: saved.build,
        agent: builder.agentId,
        host: builder.host,
        path: f.calls()[0].cwd,
        prompt: "Stale repair",
        approval: "0".repeat(16),
      };
      writeFileSync(path, JSON.stringify(saved));
      board("tasks", "unblock", fix.id);
      expect(
        f.run(["plugin", "run", "vercel-factory", "--resume", fix.id], extra).exitCode,
      ).not.toBe(0);
      expect(f.calls()).toHaveLength(2);
      for (const [index, check] of [
        "printf 'private-output'; exit 2",
        "missing-factory-test-tool",
        "kill -TERM $$",
        "echo 'Authentication required' >&2; exit 1",
      ].entries()) {
        writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, checks: [check] }));
        task("WRITE fixed");
        const failure = f.run(once, extra);
        expect(failure.exitCode).toBe(1);
        const diagnostic = JSON.parse(failure.stdout.toString()).error.message;
        expect(diagnostic).toContain(check === "kill -TERM $$" ? "Check interrupted" : "Check #1");
        expect(diagnostic).toMatch(/unblock.*resume/);
        expect(failure.stderr.toString()).toContain("Check failed");
        expect(diagnostic + failure.stderr.toString()).not.toMatch(
          /private-output|missing-factory-test-tool|Authentication required|kill -TERM/,
        );
        expect(f.calls()).toHaveLength(3 + index);
      }
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory stops after one unsuccessful repair, even after a restart", async () => {
    const { f, extra, server, task, board, once, command } = await boardFixture();
    try {
      const fix = task("WRITE broken");
      expect(f.run(once, extra).exitCode).not.toBe(0);
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.calls()).toHaveLength(2);
      const stopped = f.run([...command, "--resume", fix.id], extra);
      expect(stopped.exitCode).toBe(1);
      expect(JSON.parse(stopped.stdout.toString()).error.message).toContain("assign a new task");
      expect(stopped.stderr.toString()).not.toMatch(/resume|resuming/);
      board("tasks", "unblock", fix.id);
      expect(f.run([...command, "--resume", fix.id], extra).exitCode).not.toBe(0);
      expect(f.calls()).toHaveLength(2);
      expect(f.prs()).toHaveLength(0);
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  function landTaskA(f: ReturnType<typeof forge>, path = "unrelated.txt") {
    const a = join(f.dir, "a");
    git(f.dir, "clone", "-q", f.bare, a);
    expect(git(a, "rev-parse", "HEAD")).toBe(git(f.repo, "rev-parse", "HEAD"));
    writeFileSync(join(a, path), "Task A");
    git(a, "add", path);
    git(a, "commit", "-qm", "merge A");
    git(a, "push", "-q", "origin", "main");
    return a;
  }

  for (const host of Object.values(factoryRuntime)) {
    test("Board factory refuses stale approval and refreshes checks and review on " +
      host, async () => {
      const { f, extra, server, board, task, command, once, config, dir } =
        await boardFixture(host);
      const daemon = host === factoryRuntime.paseo ? paseoDaemon(f.home) : undefined;
      const calls = () => daemon?.calls ?? f.calls();
      const invoke = daemon && paseoRunner(f, daemon, extra);
      const run = async (args: string[], expected = 0, env: Record<string, string> = {}) => {
        if (invoke) return (await invoke(args, expected, env)).result;
        const r = f.run(args, { ...extra, ...env });
        expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(expected);
        return JSON.parse(r.stdout.toString());
      };
      try {
        const checks = join(f.dir, "checked");
        config.checks.push('git rev-parse HEAD >> "$CHECKED"');
        writeFileSync(join(dir, "config.json"), JSON.stringify(config));
        const log = { CHECKED: checks };
        const fix = task(daemon ? "WRITE fixed PERMISSION" : "WRITE fixed");
        const resume = [...command, "--resume", fix.id];
        if (daemon) {
          expect((await run(once, 1)).error.message).toContain("needs-attention");
          daemon.allow();
          board("tasks", "unblock", fix.id);
        }
        const start = await run(daemon ? resume : once, 0, log);
        expect(start.status).toBe("awaiting_approval");
        expect(calls()).toHaveLength(2);
        const builder = calls()[0]!.cwd;
        const a = landTaskA(f);
        const head = git(a, "rev-parse", "HEAD");
        const held = board("read", fix.id).message.task;
        const branches = f.branches();
        const stale = [...resume, "--approve", start.approval];
        const attempt = await run(stale, 1);
        expect(board("read", fix.id).message.task).toEqual(held);
        expect(attempt.error.message).toContain("--resume " + fix.id);
        expect(Bun.spawnSync(["git", "cat-file", "-e", head], { cwd: f.repo }).exitCode).not.toBe(
          0,
        );
        expect(f.branches()).toEqual(branches);
        expect(f.prs()).toHaveLength(0);
        expect(calls()).toHaveLength(2);

        const next = await run(resume, 0, log);
        expect(next.approval).not.toBe(start.approval);
        expect(next.tree).not.toBe(start.tree);
        expect(next.files).toEqual(start.files);
        expect(git(f.repo, "rev-parse", next.commit + "^")).toBe(head);
        expect(git(f.repo, "show", next.commit + ":unrelated.txt")).toBe("Task A");
        expect(git(f.repo, "show", next.commit + ":a.txt")).toContain("WRITE fixed");
        expect(readFileSync(checks, "utf8").trim().split("\n")).toEqual([
          start.commit,
          next.commit,
        ]);
        expect(calls()).toHaveLength(3);
        expect(calls()[2]!.prompt).toContain("Review candidate " + next.tree);
        expect(calls()[2]!.prompt).not.toContain("unrelated.txt");
        expect((await run(resume)).approval).toBe(next.approval);
        await run(stale, 1);
        expect(f.branches()).toEqual(branches);
        expect(f.prs()).toHaveLength(0);
        await run([...resume, "--approve", next.approval], 1, {
          ...log,
          INTERRUPT_AFTER_CREATE: "1",
        });
        expect(f.prs()[0].headRefOid).toBe(next.commit);
        const later = git(f.bare, "commit-tree", head + "^{tree}", "-p", head, "-m", "advance");
        git(f.bare, "update-ref", "refs/heads/main", later);
        for (let i = 0; i < 2; i++) expect((await run(resume)).url).toBe(f.prs()[0].url);
        expect(f.prs()).toHaveLength(1);
        expect(readFileSync(join(f.dir, "pushes"), "utf8")).toBe("1");
        const thread = board("read", fix.id);
        expect(thread.message.task.result).toBe(f.prs()[0].url);
        expect(thread.replies.filter((m: any) => m.text.includes(f.prs()[0].url))).toHaveLength(1);
        expect(calls()).toHaveLength(3);
        expect(git(a, "status", "--porcelain")).toBe("");
        expect(git(builder, "rev-parse", "HEAD")).toBe(git(f.repo, "rev-parse", "HEAD"));
        expect(existsSync(join(builder, "unrelated.txt"))).toBe(false);
        expect(readFileSync(join(builder, "a.txt"), "utf8")).toContain("WRITE fixed");
        f.untouched();
      } finally {
        await daemon?.server.stop(true);
        server.kill();
        await server.exited;
      }
    }, 90000);
  }

  test("Board factory recovers a refreshed candidate after interrupted branch rollover", async () => {
    const { f, extra, server, task, command, once, dir, config, board } = await boardFixture();
    try {
      config.checks.push('test "$INTERRUPT_RETRY" != 1');
      writeFileSync(join(dir, "config.json"), JSON.stringify(config));
      const fix = task("WRITE fixed");
      const resume = [...command, "--resume", fix.id];
      f.ok(once, extra);
      landTaskA(f);
      const fresh = f.ok(resume, extra);
      const approve = [...resume, "--approve", fresh.approval];
      expect(f.run(approve, { ...extra, FAIL_BEFORE_PUSH: "1" }).exitCode).not.toBe(0);
      expect(f.run(resume, { ...extra, INTERRUPT_RETRY: "1" }).exitCode).not.toBe(0);
      expect(f.branches()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      expect(board("read", fix.id).message.task.state).toBe("claimed");
      const retry = f.ok(resume, extra);
      expect(retry.tree).toBe(fresh.tree);
      expect(retry.branch).not.toBe(fresh.branch);
      expect(retry.approval).not.toBe(fresh.approval);
      expect(f.run(approve, extra).exitCode).not.toBe(0);
      expect(f.calls()).toHaveLength(4);
      expect(f.branches()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 90000);

  test("Board factory stops refresh on changed edits, failed checks or rejected review", async () => {
    const { f, extra, server, task, command, board, once, config, dir } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      config.checks.push(
        'if test -e unrelated.txt && test "$ALLOW_REFRESH" != 1; then echo AssertionError; exit 1; fi',
      );
      writeFileSync(join(dir, "config.json"), JSON.stringify(config));
      const start = f.ok(once, extra);
      landTaskA(f);
      const resume = [...command, "--resume", fix.id];
      const file = join(f.calls()[0].cwd, "a.txt");
      writeFileSync(file, "WRITE changed");
      const failed = (env: Record<string, string> = extra) => {
        const result = f.run(resume, env);
        expect(result.exitCode).toBe(1);
        expect(board("read", fix.id).message.task.blocked.kind).toBe("needs_input");
        return JSON.parse(result.stdout.toString()).error.message;
      };
      expect(failed()).toContain("original builder edits");
      expect(readFileSync(file, "utf8")).toBe("WRITE changed");
      writeFileSync(file, "WRITE fixed");
      board("tasks", "unblock", fix.id);
      expect(failed()).toContain("Required check failed");
      expect(f.calls()).toHaveLength(2);
      board("tasks", "unblock", fix.id);
      expect(failed({ ...extra, REJECT_REVIEW: "1", ALLOW_REFRESH: "1" })).toContain(
        "Independent review failed",
      );
      expect(f.calls()).toHaveLength(3);
      expect(f.run([...resume, "--approve", start.approval], extra).exitCode).toBe(1);
      expect(f.branches()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory preserves both edits on refresh conflict", async () => {
    const { f, extra, server, task, command, once } = await boardFixture();
    try {
      const fix = task("WRITE fixed");
      const start = f.ok(once, extra);
      const a = landTaskA(f, "a.txt");
      const resume = [...command, "--resume", fix.id];
      const result = f.run(resume, extra);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.toString()).error.message).toContain("a.txt");
      expect(f.run([...resume, "--approve", start.approval], extra).exitCode).toBe(1);
      expect(f.calls()).toHaveLength(2);
      expect(readFileSync(join(f.calls()[0].cwd, "a.txt"), "utf8")).toBe("WRITE fixed");
      expect(readFileSync(join(a, "a.txt"), "utf8")).toBe("Task A");
      expect(f.branches()).toHaveLength(1);
      expect(f.prs()).toHaveLength(0);
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 60000);

  test("Board factory delivers the reviewed change once across restarts", async () => {
    const { f, vb, extra, server, board, task, unrelated, dir, config, command, once } =
      await boardFixture();
    try {
      const fix = task("WRITE fixed");
      const resume = [...command, "--resume", fix.id];
      expect(git(f.repo, "show", "HEAD:a.txt")).toBe("committed");
      const start = f.ok(once, extra);
      expect(start.status).toBe("awaiting_approval");
      expect(start.message).toContain("--resume " + fix.id);
      expect(f.prs()).toHaveLength(0);
      expect(f.calls()).toHaveLength(2);
      expect(f.calls()[0].sid).not.toBe(f.calls()[1].sid);
      const progress = board("read", fix.id).replies[0];
      expect(progress.labels["gettomo.run"]).toBeTruthy();
      expect(progress.text).not.toContain(start.approval);
      expect(f.calls()[1].prompt).toContain("+WRITE fixed");
      expect(f.ok(["task", "2"]).task.requestId).toStartWith("factory:");
      expect(board("read", unrelated.id).message.task.state).toBe("ready");
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.ok(resume, extra).approval).toBe(start.approval);
      expect(f.run([...resume, "--approve", "bad"], extra).exitCode).not.toBe(0);
      expect(f.prs()).toHaveLength(0);
      expect(f.ok(once, extra).status).toBe("idle");
      // A second process takes the lease after a pause, then releases it without doing work.
      // The original worker must check its start marker and continue across the skipped epoch.
      board("tasks", "unblock", fix.id);
      board("tasks", "claim", fix.id, "--as", "gettomo");
      board("tasks", "release", fix.id, "--as", "gettomo");
      const approve = [...resume, "--approve", start.approval];
      expect(f.run(approve, { ...extra, GIT_AUTHOR_NAME: "Different" }).exitCode).not.toBe(0);
      expect(f.branches()).toHaveLength(1);
      expect(board("read", fix.id).message.task.state).toBe("blocked");
      expect(f.run(approve, { ...extra, INTERRUPT_AFTER_CREATE: "1" }).exitCode).not.toBe(0);
      expect(f.prs()).toHaveLength(1);
      expect(board("read", fix.id).message.task.state).toBe("claimed");
      // A second outage during read-only recovery must keep the receipt resumable.
      expect(f.run(resume, { ...extra, INTERRUPT_AFTER_CREATE: "1" }).exitCode).not.toBe(0);
      expect(board("read", fix.id).message.task.state).toBe("claimed");
      const [existing] = f.prs();
      writeFileSync(f.db, JSON.stringify([{ ...existing, headRefOid: "0".repeat(40) }]));
      expect(f.run(resume, extra).exitCode).not.toBe(0);
      expect(board("read", fix.id).message.task.state).toBe("claimed");
      writeFileSync(f.db, JSON.stringify([existing]));
      // Base advances between PR creation and the retry. Only read back the matching PR.
      const base = git(f.bare, "rev-parse", "main");
      const later = git(f.bare, "commit-tree", base + "^{tree}", "-p", base, "-m", "advance");
      git(f.bare, "update-ref", "refs/heads/main", later);
      // Recovery must not require repeating publication authority.
      const done = f.ok(resume, extra);
      git(f.bare, "update-ref", "refs/heads/main", base);
      expect(done.status).toBe("completed");
      expect(f.ok(resume, extra).url).toBe(done.url);
      expect(readFileSync(join(f.dir, "pushes"), "utf8")).toBe("1");
      expect(readFileSync(f.db + ".log", "utf8").match(/"create"/g)).toHaveLength(1);
      expect(f.prs()).toHaveLength(1);
      expect(f.prs()[0].url).toBe(done.url);
      expect(git(f.bare, "rev-parse", f.prs()[0].headRefOid + "^{tree}")).toBe(start.tree);
      expect(f.calls()).toHaveLength(2);
      const thread = board("read", fix.id);
      expect(thread.message.task.state).toBe("completed");
      expect(thread.replies.filter((m: any) => m.text.includes(done.url))).toHaveLength(1);
      const stale = task("WRITE fixed");
      const reviewed = f.ok(once, extra);
      writeFileSync(join(f.calls()[2].cwd, "a.txt"), "WRITE fixed but changed");
      expect(
        f.run([...command, "--resume", stale.id, "--approve", reviewed.approval], extra).exitCode,
      ).not.toBe(0);
      expect(f.prs()).toHaveLength(1);
      // The owner cancels during the publisher's last check. Neither remote write may start.
      const cancel = task("WRITE fixed");
      const cancelCmd =
        'if [ "$GETTOMO_GUARD_WRITES" = 1 ]; then "$VB_BIN" --url "$TEST_URL" tasks cancel ' +
        cancel.id +
        " stopped; fi";
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ ...config, checks: [...config.checks, cancelCmd] }),
      );
      const cancellation = { ...extra, VB_BIN: vb, TEST_URL: extra.BOARD_URL };
      const review = f.ok(once, cancellation);
      const branches = f.branches();
      expect(
        f.run([...command, "--resume", cancel.id, "--approve", review.approval], cancellation)
          .exitCode,
      ).not.toBe(0);
      expect(board("read", cancel.id).message.task.state).toBe("canceled");
      expect(f.branches()).toEqual(branches);
      expect(f.prs()).toHaveLength(1);

      // An owner changes required checks while the final checks are running.
      const updated = task("WRITE fixed");
      const settings = join(dir, "config.json");
      const changePolicy =
        'if [ "$GETTOMO_GUARD_WRITES" = 1 ]; then cp "$NEXT_POLICY" "$ACTIVE_POLICY"; fi';
      writeFileSync(
        settings,
        JSON.stringify({ ...config, checks: [...config.checks, changePolicy] }),
      );
      const next = join(f.dir, "updated-policy.json");
      writeFileSync(next, JSON.stringify({ ...config, checks: ["false"] }));
      const policy = { ...extra, ACTIVE_POLICY: settings, NEXT_POLICY: next };
      const approved = f.ok(once, policy);
      const publish = [...command, "--resume", updated.id, "--approve", approved.approval];
      expect(f.run(publish, policy).exitCode).not.toBe(0);
      expect(f.branches()).toEqual(branches);
      expect(f.prs()).toHaveLength(1);
      expect(board("read", updated.id).message.task.state).toBe("blocked");
      f.untouched();
    } finally {
      server.kill();
      await server.exited;
    }
  }, 120000);
}
