import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Drives the built `gettomo` executable against the scripted runtime: no daemon, no credentials.
 * Each test gets its own data directory, working directory and runtime state.
 */
const repo = join(import.meta.dir, "..", "..");
const bin = join(repo, "apps", "cli", "dist", "gettomo.js");

beforeAll(() => {
  const build = spawnSync("bun", ["run", "build"], {
    cwd: join(repo, "apps", "cli"),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (build.status !== 0) throw new Error(`CLI build failed:\n${build.stdout}${build.stderr}`);
});

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const COORDINATOR_REPLY = [
  "I'll ask max to look.",
  "```friends-assignments",
  JSON.stringify({
    assignments: [{ member: "max", instructions: "Check the auth logs for the login failure" }],
  }),
  "```",
].join("\n");

const sandbox = (scenario: Record<string, unknown> = {}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "friends-e2e-")));
  const home = join(dir, "home");
  const scenarioPath = join(dir, "scenario.json");
  const setScenario = (value: Record<string, unknown>) =>
    writeFileSync(scenarioPath, JSON.stringify(value));
  setScenario(scenario);
  const env = (extra: Record<string, string>) => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: "scripted",
    GETTOMO_SCRIPTED_SCENARIO: scenarioPath,
    ...extra,
  });
  const run = (args: ReadonlyArray<string>, extra: Record<string, string> = {}): Run => {
    const result = spawnSync(bin, args, {
      cwd: dir,
      env: env(extra),
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const runAsync = async (args: ReadonlyArray<string>): Promise<Run> => {
    const child = Bun.spawn([bin, ...args], {
      cwd: dir,
      env: env({}),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { status, stdout, stderr };
  };
  const json = <T = any>(args: ReadonlyArray<string>, expected = 0): T => {
    const result = run([...args, "--json"]);
    if (result.status !== expected) {
      throw new Error(
        `gettomo ${args.join(" ")} exited ${result.status}:\n${result.stdout}${result.stderr}`,
      );
    }
    return JSON.parse(result.stdout) as T;
  };
  /** Rows the scripted runtime recorded: what each session actually received. */
  const state = () => {
    const db = new Database(`${scenarioPath}.state.db`, { readonly: true });
    try {
      return {
        answers: db.query("SELECT request,decision FROM answers").all(),
        inspected: db
          .query<{ request: string }, []>("SELECT request FROM inspections")
          .all()
          .map((r) => r.request),
        agents: db.query("SELECT id, model FROM agents ORDER BY created_at").all() as Array<{
          id: string;
          model: string;
        }>,
        messages: db.query("SELECT agent_id, prompt FROM messages ORDER BY seq").all() as Array<{
          agent_id: string;
          prompt: string;
        }>,
      };
    } finally {
      db.close();
    }
  };
  const setup = () => {
    expect(run(["init"]).status).toBe(0);
    expect(
      run(["create", "alex", "--preset", "manager", "--model", "claude/claude-opus-5-5"]).status,
    ).toBe(0);
    expect(
      run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]).status,
    ).toBe(0);
    expect(
      run(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]).status,
    ).toBe(0);
  };
  return { dir, home, scenarioPath, setScenario, run, runAsync, json, state, setup, env };
};

const slackSandbox = () => {
  const s = sandbox({
    replies: [
      { match: "## Group @engineering", text: COORDINATOR_REPLY },
      { match: "", text: "Private result <!here>" },
    ],
  });
  s.setup();
  const posts: Array<Record<string, string>> = [];
  const acks: string[] = [];
  const edits: Record<string, string>[] = [];
  let beforeInfo: (() => Promise<void>) | undefined;
  // Post faults: refuse the next N posts with ok:false, or hold the response of matching posts.
  let refusePosts = 0;
  let uncertainPosts = 0;
  let holdPost: { match: string; until: Promise<void>; reached: () => void } | undefined;
  const channels = [
    { id: "C11", name: "engineering", is_member: true },
    { id: "C22", name: "notify", is_member: true },
  ];
  let send: ((text: string) => void) | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, listener) {
      if (listener.upgrade(req)) return;
      const method = new URL(req.url).pathname.split("/").pop();
      const appRequest = method === "apps.connections.open";
      const expected = appRequest ? "Bearer xapp-fake" : "Bearer xoxb-fake";
      if (
        req.headers.get("authorization") !== expected ||
        (appRequest && (await req.text()).includes("token="))
      ) {
        return Response.json({ ok: false, error: "invalid_auth" });
      }
      switch (method) {
        case "auth.test":
          return Response.json({ ok: true, team_id: "T1", user_id: "UBOT", bot_id: "B1" });
        case "apps.connections.open":
          return Response.json({ ok: true, url: "ws://127.0.0.1:" + listener.port + "/socket" });
        case "conversations.list":
          return Response.json({ ok: true, channels });
        case "conversations.info":
          await beforeInfo?.();
          return Response.json({ ok: true, channel: { is_member: true } });
        case "chat.update":
        case "chat.postMessage": {
          const data = await req.text();
          const item = data.startsWith("{")
            ? JSON.parse(data)
            : Object.fromEntries(new URLSearchParams(data));
          if (method === "chat.postMessage" && refusePosts > 0) {
            refusePosts--;
            return Response.json({ ok: false, error: "channel_not_found" });
          }
          (method === "chat.update" ? edits : posts).push(item);
          if (method === "chat.postMessage" && uncertainPosts > 0) {
            uncertainPosts--;
            return Response.json({ ok: false, error: "internal_error" });
          }
          if (method === "chat.postMessage" && holdPost && item.text?.includes(holdPost.match)) {
            holdPost.reached();
            await holdPost.until;
          }
          return Response.json({
            ok: true,
            channel: item.channel === "U1" ? "D11" : item.channel,
            ts: "900." + posts.length,
            message: { app_id: "A1", user: "UBOT" },
          });
        }
        default:
          return Response.json({ ok: false, error: "unexpected_method" });
      }
    },
    websocket: {
      open(ws) {
        send = (text) => ws.send(text);
        ws.send(JSON.stringify({ type: "hello" }));
      },
      close() {
        send = undefined;
      },
      message(_ws, msg) {
        acks.push(JSON.parse(String(msg)).envelope_id);
      },
    },
  });
  // Redirect only a disposable copy of the production bundle. The installed
  // CLI never takes an API URL from the environment or command line.
  const executable = join(s.dir, "gettomo.js");
  const bundle = readFileSync(bin, "utf8");
  expect(bundle).toContain("https://slack.com/api/");
  writeFileSync(executable, bundle.replaceAll("https://slack.com/api/", server.url.href + "api/"));
  const spawn = (...args: string[]) =>
    Bun.spawn([process.execPath, executable, ...args], {
      cwd: s.dir,
      env: s.env({ SLACK_APP_TOKEN: "xapp-fake", SLACK_BOT_TOKEN: "xoxb-fake" }),
      stdout: "pipe",
      stderr: "pipe",
    });
  const command = async (...args: string[]) => {
    const child = spawn(...args, "--json");
    const out = await new Response(child.stdout).text();
    const err = await new Response(child.stderr).text();
    expect(await child.exited, err + out).toBe(0);
    expect(out + err).not.toContain("xoxb-fake");
    return JSON.parse(out);
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 150; i++) {
      if (check()) return;
      await Bun.sleep(60);
    }
    throw new Error(JSON.stringify({ acks, posts, status: s.run(["slack", "status"]) }));
  };
  let count = 0;
  function emit(event: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    send!(
      JSON.stringify({
        envelope_id: String(++count),
        type: "events_api",
        payload: {
          type: "event_callback",
          team_id: "T1",
          authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
          event: {
            type: "message",
            user: "U1",
            channel: "C11",
            text: "<@UBOT> investigate",
            ts: "100.001",
            ...event,
          },
          ...extra,
        },
      }),
    );
  }
  function click(
    card: Record<string, string>,
    choice: "allow" | "deny",
    extra: Record<string, unknown> = {},
  ) {
    const blocks = JSON.parse(card["blocks"]!);
    const button = blocks.find((b: any) => b.type === "actions").elements[
      choice === "allow" ? 0 : 1
    ];
    const ts = "900." + (posts.indexOf(card) + 1);
    send!(
      JSON.stringify({
        envelope_id: String(++count),
        type: "interactive",
        payload: {
          type: "block_actions",
          api_app_id: "A1",
          team: { id: "T1" },
          user: { id: "U1" },
          channel: { id: "D11" },
          container: { type: "message", channel_id: "D11", message_ts: ts },
          message: { ts, user: "UBOT" },
          actions: [{ type: "button", action_id: button.action_id, value: button.value }],
          ...extra,
        },
      }),
    );
  }
  let daemon: ReturnType<typeof spawn> | undefined;
  const start = async (...options: string[]) => {
    send = undefined;
    daemon = spawn("daemon", "run", "--interval", "1", ...options);
    await until(() => !!send);
  };
  const stop = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
    if (!daemon) return;
    daemon.kill(signal);
    await daemon.exited;
    daemon = undefined;
  };
  const pauseInfo = () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    beforeInfo = async () => {
      reached.resolve();
      await release.promise;
    };
    return { reached: reached.promise, release: release.resolve };
  };
  const close = async () => {
    await stop();
    server.stop(true);
  };
  return {
    s,
    posts,
    command,
    until,
    emit,
    start,
    stop,
    close,
    pauseInfo,
    ambiguous: () => {
      uncertainPosts++;
    },
    refuse: (times: number) => {
      refusePosts = times;
    },
    hold: (match: string) => {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      holdPost = { match, until: release.promise, reached: reached.resolve };
      return {
        reached: reached.promise,
        release: () => {
          holdPost = undefined;
          release.resolve();
        },
      };
    },
    cards: () => posts.filter((p) => p["blocks"]),
    answers: () => s.state().answers,
    acked: () => acks.length === count,
    edits,
    click,
    disconnected: () => !send,
  };
};
const slackTest = (
  title: string,
  check: (context: ReturnType<typeof slackSandbox>) => Promise<void>,
) => {
  test(title, async () => {
    const ctx = slackSandbox();
    try {
      expect((await ctx.command("slack", "connect", "--owner", "U1", "--dm", "alex")).team).toBe(
        "T1",
      );
      await check(ctx);
    } finally {
      await ctx.close();
    }
  }, 45000);
};

const assignmentPlan = (assignments: unknown[]) =>
  "Plan\n```friends-assignments\n" + JSON.stringify({ synthesize: true, assignments }) + "\n```";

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
  slackTest(
    "Slack DM returns only the manager's answer after workers finish",
    async ({ start, emit, posts, s, until }) => {
      s.setScenario({
        replies: [
          {
            match: "## Group @engineering",
            text: assignmentPlan([{ member: "max", instructions: "inspect" }]),
          },
          { match: "## Assignment from alex", text: "RAW-WORKER-DETAIL" },
          { match: "## Final report", text: "Final answer for the owner." },
        ],
      });
      await start();
      emit({ channel: "D11", text: "@engineering: review" });
      await until(() => posts.some((p) => p["text"]?.includes("Final answer for the owner.")));
      expect(posts.every((p) => p["thread_ts"] === "100.001")).toBe(true);
      expect(JSON.stringify(posts)).not.toContain("RAW-WORKER-DETAIL");
      expect(JSON.stringify(posts)).not.toContain("friends-assignments");
      expect(s.state().messages).toHaveLength(3);
    },
  );
  slackTest(
    "only the owner can decide a pending tool once from the exact private Slack card",
    async ({ s, start, stop, command, cards, answers, until, click, acked, edits }) => {
      const { task } = s.json(["ask", "max", "build", "--no-wait"]);
      const pending = {
        id: "request-1",
        name: "Bash",
        kind: "tool",
        input: { command: "private-secret" },
      };
      s.setScenario({ sessions: [{ id: task.agentId, permission: true, request: pending }] });
      expect((await command("slack", "status")).approvals).toBe(false);
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      const card = cards()[0]!;
      expect(card["channel"]).toBe("U1");
      expect(JSON.stringify(card)).not.toContain("private-secret");
      expect(card["blocks"]).toContain("Approve once");
      click(card, "allow", { user: { id: "U2" } });
      click(card, "allow", { team: { id: "T2" } });
      click(card, "allow", { channel: { id: "C11" } });
      click(card, "allow", {
        container: { type: "message", channel_id: "D11", message_ts: "999.0" },
      });
      await until(acked);
      expect(answers()).toEqual([]);
      await stop();
      await start();
      click(card, "deny");
      click(card, "allow");
      await until(() => acked() && edits.length > 0);
      expect(answers()).toEqual([{ request: "request-1", decision: "deny" }]);
      expect(cards()).toHaveLength(1);
      expect(edits[0]?.["text"]).toContain("Denial sent");
      expect(s.state().messages).toHaveLength(1);
    },
  );
  slackTest(
    "changed requests, non-tool prompts and revoked approvals cannot be approved",
    async ({ s, start, command, cards, answers, until, click, acked, edits }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const permission = (id: string, kind: string, content: string, name = "Read") =>
        s.setScenario({
          sessions: [
            {
              id: task.agentId,
              permission: true,
              request: { id, kind, name, input: { command: content } },
            },
          ],
        });
      permission("one", "tool", "first");
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      permission("one", "tool", "changed");
      click(cards()[0]!, "allow");
      await until(() => acked() && edits.length > 0);
      expect(edits[0]?.["text"]).toContain("expired or changed");
      permission("two", "question", "secret");
      await until(() => s.state().inspected.includes("two"));
      s.setScenario({
        sessions: [
          {
            id: task.agentId,
            permission: true,
            request: {
              id: "custom",
              kind: "tool",
              name: "Read",
              actions: [
                { id: "allow_once", behavior: "allow", label: "Always allow" },
                { id: "deny", behavior: "deny" },
              ],
            },
          },
        ],
      });
      await until(() => s.state().inspected.includes("custom"));
      permission("three", "tool", "another", "Write");
      await until(() => cards().some((c) => c["text"]?.includes("requests Write.")));
      expect(cards()).toHaveLength(2);
      await command("slack", "approvals", "off");
      click(cards().at(-1)!, "allow");
      await until(acked);
      expect(answers()).toEqual([]);
    },
  );
  slackTest(
    "stalled Slack work posts once in the originating thread across restarts",
    async ({ s, start, stop, emit, posts, until }) => {
      const faults = { await: "timeout" };
      s.setScenario({ faults });
      await start("--stall-after", "2s");
      emit({ channel: "D11", text: "work" });
      await until(() => posts.length > 0);
      const id = s.state().agents[0]!.id;
      s.setScenario({ faults, sessions: [{ id, status: "running" }] });
      const notices = () => posts.filter((p) => p["text"]?.includes("no reported progress"));
      await until(() => notices().length > 0);
      expect(notices()[0]).toMatchObject({ channel: "D11", thread_ts: "100.001" });
      await stop();
      await start("--stall-after", "2s");
      await until(() => s.json(["daemon", "status"]).lastScan !== null);
      s.setScenario({ sessions: [{ id, status: "idle" }] });
      await until(() => posts.some((p) => p["text"]?.includes("#1 completed")));
      expect(notices()).toHaveLength(1);
    },
  );
  slackTest(
    "expired buttons cannot authorize a tool and queued approvals wait for the first scan",
    async ({ s, start, stop, cards, click, acked, edits, until, command, answers }) => {
      const { task } = s.json(["ask", "max", "test", "--no-wait"]);
      const pending = (id: string, holdHost = false) =>
        s.setScenario({
          holdHost,
          sessions: [
            { id: task.agentId, permission: true, request: { kind: "tool", name: "Read", id } },
          ],
        });
      pending("expired");
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.exec("PRAGMA busy_timeout=3000");
        db.run("UPDATE cards SET expires=0");
        click(cards()[0]!, "allow");
        await until(() => acked() && edits.some((e) => e["text"]?.includes("Expired")));
        expect(answers()).toEqual([]);
        pending("valid");
        await until(() => cards().length === 2);
        await stop();
        // A click was durably accepted just before a crash. Delay the next directory scan.
        db.run("UPDATE cards SET state='allow' WHERE request='valid'");
        writeFileSync(s.scenarioPath + ".hold-host", "");
        pending("valid", true);
        await start();
        await until(() => existsSync(s.scenarioPath + ".host-ready"));
        click(cards()[1]!, "deny");
        await until(acked);
        expect(answers()).toEqual([]);
        unlinkSync(s.scenarioPath + ".hold-host");
        await until(() => edits.some((e) => e["text"]?.includes("Approval sent")));
        expect(answers()).toEqual([{ request: "valid", decision: "allow" }]);
      } finally {
        db.close();
      }
    },
  );
  slackTest(
    "Slack failure alerts have one owner even when the directory also reports a blocker",
    async ({ s, start, posts, command, until, emit }) => {
      s.setScenario({ faults: { await: "error" } });
      await command("slack", "notify", "C22");
      await start();
      emit({ channel: "D11", text: "work" });
      const notices = () => posts.filter((p) => p["channel"] === "C22");
      await until(() => notices().length > 0);
      await until(() =>
        s.json(["daemon", "blockers"]).some((b: any) => b.task === 1 && b.kind === "blocked"),
      );
      const event = s
        .json(["daemon", "events"])
        .find((e: any) => e.task === 1 && e.kind === "blocked");
      const db = new Database(join(s.home, "slack.db"), { readonly: true });
      try {
        await until(() => !!db.query("SELECT 1 FROM pairing WHERE cursor>=?").get(event.id));
        expect(notices()).toHaveLength(1);
        expect(notices()[0]?.["text"]).toContain("needs attention in GetTomo");
      } finally {
        db.close();
      }
    },
  );
  slackTest(
    "DM commands list private metadata without sending prompts or changing sessions",
    async ({ s, start, posts, emit, until, command, acked }) => {
      const { task } = s.json(["ask", "max", "very-private-prompt"]);
      await command("slack", "bind", "#engineering", "alex");
      await start();
      emit({ user: "U2", channel: "D11", text: "link #1" });
      emit({ text: "<@UBOT> resume #1 never-send" });
      const cases = [
        "tasks",
        "sessions",
        "status #1",
        "link #999",
        "resume #1",
        "status #bad",
        "link #1 extra",
        "resume #0 no",
      ];
      for (const [i, text] of cases.entries()) emit({ channel: "D11", ts: "200." + i, text });
      await until(() => acked() && posts.length >= cases.length);
      const reply = (i: number) => posts.find((p) => p["thread_ts"] === "200." + i)?.["text"];
      for (const i of [0, 1, 2]) expect(reply(i)).toContain("#1");
      expect(reply(0)).toContain("max");
      expect(reply(1)).toContain("idle");
      expect(reply(2)).toContain("completed");
      expect(reply(3)).toContain("Cannot");
      for (const i of [4, 5, 6, 7]) expect(reply(i)).toContain("Usage");
      expect(posts.every((p) => p["channel"] === "D11")).toBe(true);
      for (const secret of ["very-private-prompt", "Private result", s.dir, task.agentId])
        expect(JSON.stringify(posts)).not.toContain(secret);
      expect(s.state().messages).toHaveLength(1);
    },
  );
  slackTest(
    "DM commands link a CLI task without sending and pin queued replies across restart",
    async ({ s, start, stop, posts, emit, until, acked }) => {
      const { task } = s.json(["ask", "max", "local"]);
      const dm = (text: string, ts: string, thread_ts?: string) =>
        emit({ text, ts, thread_ts, channel: "D11" });
      await start();
      dm("link #1", "200.1");
      dm("link #1", "200.1");
      await until(() => acked() && posts.length > 0);
      expect(posts[0]?.["text"]).toContain("Linked #1");
      expect(s.state().messages).toHaveLength(1);
      await stop();
      await start();
      dm("link #1", "200.1");
      dm("question", "200.2", "200.1");
      dm("question", "200.2", "200.1");
      await until(() => posts.some((p) => p["text"]?.includes("#2 completed")));
      dm("resume #2 follow up", "201.1");
      dm("resume #2 follow up", "201.1");
      dm("status #1", "201.2", "201.1");
      await until(() => acked() && posts.some((p) => p["text"]?.includes("#4 completed")));
      expect(s.state().messages.slice(1)).toEqual(
        ["question", "follow up", "status #1"].map((prompt) => ({
          prompt,
          agent_id: task.agentId,
        })),
      );
      expect(s.state().agents).toHaveLength(1);
      expect(posts.filter((p) => p["text"]?.includes("Linked #1"))).toHaveLength(1);
      expect(s.json(["task", "4"]).task.parentId).toBe(3);
      expect(s.json(["task", "4"]).task.friend).toBe("max");
    },
  );
  slackTest(
    "DM commands reject busy, wrong-host and damaged links without falling back to an ask",
    async ({ s, start, stop, posts, emit, until }) => {
      const { task } = s.json(["ask", "max", "local"]);
      const id = task.agentId;
      s.setScenario({ sessions: [{ id, status: "running" }] });
      await start();
      emit({ channel: "D11", text: "resume #1 busy" });
      await until(() => posts.length >= 1);
      expect(posts[0]?.["text"]).toContain("Cannot");
      s.setScenario({});
      emit({ channel: "D11", text: "link #1", ts: "101.1" });
      await until(() => posts.some((p) => p["text"]?.includes("Linked #1")));
      await stop();
      s.setScenario({ host: "other" });
      await start();
      emit({ channel: "D11", text: "wrong", thread_ts: "101.1", ts: "101.2" });
      await until(() =>
        posts.some((p) => p["text"]?.includes("Cannot") && p["thread_ts"] === "101.1"),
      );
      await stop();
      s.setScenario({});
      const db = new Database(join(s.home, "friends.db"));
      db.run("UPDATE receipts SET status='garbled' WHERE task_id=1");
      db.close();
      await start();
      emit({ channel: "D11", text: "resume #1 damaged", ts: "102.1" });
      await until(() => posts.some((p) => p["thread_ts"] === "102.1"));
      expect(s.state().messages).toHaveLength(1);
      expect(s.state().agents).toHaveLength(1);
    },
  );
  slackTest(
    "DM commands recover an attached session after a crash without replaying the prompt",
    async ({ s, start, stop, posts, emit, until }) => {
      s.setScenario({ sessions: [{ id: "external", lastMessage: "private history" }] });
      s.json(["link", "max", "--agent", "external"]);
      s.json(["resume", "1"]);
      await start();
      emit({ channel: "D11", text: "link #1" });
      await until(() => posts.length > 0);
      expect(posts[0]?.["text"]).toContain("Linked #1");
      await stop();
      expect(s.state().messages).toHaveLength(0);
      const key = "slack:T1:UBOT:U1:D11:100.002";
      const { task } = s.json(["resume", "1", "continue here", "--no-wait", "--request-id", key]);
      const ledger = new Database(join(s.home, "friends.db"));
      ledger.run("UPDATE tasks SET status='dispatching' WHERE id=?", [task.id]);
      ledger.close();
      await start();
      emit({ channel: "D11", text: "continue here", thread_ts: "100.001", ts: "100.002" });
      await until(() => posts.some((p) => p["text"]?.includes("#2 completed")));
      expect(s.state().messages).toEqual([{ agent_id: "external", prompt: "continue here" }]);
      expect(JSON.stringify(posts)).not.toContain("private history");
      await stop();
      const db = new Database(join(s.home, "slack.db"));
      db.run("UPDATE messages SET anchor='unreadable' WHERE stamp='100.002'");
      db.close();
      await start();
      emit({ channel: "D11", text: "later", thread_ts: "100.001", ts: "100.003" });
      await until(() => posts.some((p) => p["text"]?.includes("Cannot")));
      expect(s.state().messages).toHaveLength(1);
    },
  );
  slackTest(
    "DM commands keep a group lead across a CLI turn and never route commands in unrelated threads",
    async ({ s, start, posts, emit, until, acked }) => {
      s.setScenario({});
      const { task } = s.json(["ask", "@engineering", "initial plan"]);
      await start();
      emit({ channel: "D11", text: "link #1", thread_ts: "099.001", ts: "100.000" });
      emit({ channel: "D11", text: "link #1" });
      await until(() => posts.length > 0);
      expect(posts[0]?.["text"]).toContain("Linked #1");
      s.json(["resume", "1", "local follow-up"]);
      emit({ channel: "D11", text: "next step", ts: "100.002", thread_ts: "100.001" });
      await until(() => acked() && posts.some((p) => p["text"]?.includes("#3 completed")));
      expect(s.json(["task", "3"]).task).toMatchObject({
        agentId: task.agentId,
        target: "@engineering",
        friend: "alex",
      });
      expect(s.state().agents).toHaveLength(1);
      emit({ channel: "D11", text: "max: tasks", ts: "101.1" });
      await until(() => posts.some((p) => p["text"]?.includes("#4 completed")));
      expect(s.json(["task", "4"]).task.prompt).toBe("tasks");
    },
  );
  slackTest(
    "DM commands refuse a mismatched session owner even for the same Friend",
    async ({ s, start, posts, emit, until }) => {
      s.json(["ask", "max", "first"]);
      s.json(["ask", "max", "second"]);
      const db = new Database(join(s.home, "friends.db"));
      db.run("UPDATE sessions SET task_id=2 WHERE task_id=1");
      db.close();
      await start();
      emit({ channel: "D11", text: "resume #1 do not send" });
      await until(() => posts.length > 0);
      expect(posts[0]?.["text"]).toContain("Cannot");
      expect(s.state().messages).toHaveLength(2);
    },
  );
  slackTest(
    "DM commands distinguish a same-ID CLI route receipt from Slack continuation",
    async ({ s, start, posts, emit, until }) => {
      s.json(["ask", "max", "login redirect failure"]);
      const prompt = "continue login redirect";
      const cli = s.json([
        "route",
        "max",
        prompt,
        "--send",
        "--request-id",
        "slack:T1:UBOT:U1:D11:100.001",
      ]);
      expect(cli.task.parentId).toBe(1);
      await start();
      emit({ channel: "D11", text: "resume #1 " + prompt });
      await until(() => posts.length > 0);
      expect(posts[0]?.["text"]).toContain("#3");
      await until(() => posts.some((p) => p["text"]?.includes("#3 completed")));
      expect(s.json(["task", "3"]).task.requestScope).toBe("resume:1");
      expect(s.state().messages).toHaveLength(3);
    },
  );
  slackTest(
    "DM commands preserve ordinary bound channel prompts starting with a verb",
    async ({ s, start, posts, emit, until, command, acked }) => {
      await command("slack", "bind", "#engineering", "max");
      await start();
      emit({ text: "<@UBOT> link the tests to this issue" });
      emit({ text: "<@UBOT> link #1", ts: "100.002" });
      emit({ text: "<@UBOT> resume writing the docs", ts: "100.003" });
      emit({ text: "<@UBOT> status #1", ts: "100.004" });
      await until(acked);
      await until(() => posts.some((p) => p["text"]?.includes("#2 completed")));
      expect(s.state().messages).toHaveLength(2);
      expect(s.json(["task", "1"]).task.prompt).toBe("link the tests to this issue");
      expect(s.json(["task", "2"]).task.prompt).toBe("resume writing the docs");
    },
  );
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
  slackTest(
    "owner suggestions preview bare DMs without dispatch and keep explicit targets and replies",
    async ({ s, start, command, posts, until, emit, acked }) => {
      const { task } = s.json(["ask", "max", "private-note login redirect"]);
      expect((await command("slack", "status")).suggestions).toBe(false);
      await start();
      await command("slack", "suggestions", "on");
      emit({ channel: "D11", text: "login redirect" });
      emit({ channel: "D11", text: "suggest @engineering login redirect", ts: "101.1" });
      emit({ channel: "D11", text: "briefing", ts: "102.1" });
      emit({ channel: "D11", text: "suggest login redirect", ts: "103.1", user: "U2" });
      await until(() => acked() && posts.length >= 3);
      expect(posts.filter((p) => p["text"]?.includes("resume #1"))).toHaveLength(2);
      expect(posts.some((p) => p["text"]?.includes("Completed"))).toBe(true);
      for (const secret of ["private-note", "Private result", task.agentId, s.dir])
        expect(JSON.stringify(posts)).not.toContain(secret);
      expect(s.state().messages).toHaveLength(1);
      emit({ channel: "D11", text: "max: literal", ts: "104.1" });
      emit({ channel: "D11", text: "briefing", ts: "104.2", thread_ts: "104.1" });
      await until(() => posts.some((p) => p["text"]?.includes("#3 completed")));
      expect(s.json(["task", "3"]).task.prompt).toBe("briefing");
      await command("slack", "suggestions", "off");
      emit({ channel: "D11", text: "ordinary work", ts: "105.1" });
      await until(() => posts.some((p) => p["text"]?.includes("#4 completed")));
      expect(s.json(["task", "4"]).task.friend).toBe("alex");
    },
  );
  slackTest(
    "daily briefing sends once to the paired owner across restart and disable",
    async ({ s, start, stop, command, posts, until, emit }) => {
      s.json(["ask", "max", "do-not-share"]);
      expect((await command("slack", "status")).briefing).toBeNull();
      expect(s.run(["slack", "briefing", "24:10"]).status).toBe(2);
      await command("slack", "briefing", "00:00");
      await start();
      const daily = () => posts.filter((p) => p["channel"] === "U1");
      await until(() => daily().length === 1);
      expect(daily()[0]?.["text"]).toContain("Completed");
      expect(JSON.stringify(daily())).not.toContain("do-not-share");
      await stop();
      await start();
      emit({ channel: "D11", text: "briefing" });
      await until(() => posts.some((p) => p["channel"] === "D11"));
      expect(daily()).toHaveLength(1);
      await command("slack", "briefing", "off");
      await stop();
      const db = new Database(join(s.home, "slack.db"));
      db.run("UPDATE pairing SET lastBriefing='2000-01-01'");
      db.close();
      await start();
      emit({ channel: "D11", text: "tasks", ts: "105.1" });
      await until(() => posts.some((p) => p["thread_ts"] === "105.1"));
      expect(daily()).toHaveLength(1);
      await command("slack", "briefing", "00:00");
      await until(() => daily().length === 2);
      expect(s.state().messages).toHaveLength(1);
    },
  );
  slackTest(
    "daily briefing preserves an unreadable schedule and refuses execution",
    async ({ s, command }) => {
      await command("slack", "briefing", "08:00");
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.run("UPDATE pairing SET briefing='invalid'");
        expect(s.run(["slack", "status"]).status).toBe(4);
        expect(s.run(["slack", "briefing", "00:00"]).status).toBe(4);
        expect(db.query("SELECT briefing FROM pairing").get()).toEqual({ briefing: "invalid" });
      } finally {
        db.close();
      }
    },
  );
  slackTest(
    "owner suggestions stay read-only when disabled after ACK and restarted before drain",
    async ({ s, start, stop, command, emit, acked, posts, until }) => {
      s.json(["ask", "max", "checkout redirect"]);
      await command("slack", "suggestions", "on");
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.run(
          "CREATE TRIGGER hold AFTER INSERT ON messages BEGIN UPDATE messages SET due=9000000000000 WHERE id=NEW.id; END",
        );
        await start();
        emit({ channel: "D11", text: "checkout redirect" });
        await until(acked);
        expect(db.query("SELECT state FROM messages").get()).toEqual({ state: "queued" });
        await command("slack", "suggestions", "off");
        await stop();
        db.exec("DROP TRIGGER hold; UPDATE messages SET due=0");
        await start();
        await until(() => posts.length > 0);
        expect(posts[0]?.["text"]).toContain("resume #1");
        expect(s.state().messages).toHaveLength(1);
      } finally {
        db.close();
      }
    },
  );
  slackTest(
    "daily briefing rejects an impossible last delivery date without overwriting it or sending",
    async ({ s, start, posts, until, disconnected }) => {
      await start();
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.run("UPDATE pairing SET lastBriefing='2000-02-31',briefing='00:00'");
        await until(() => disconnected() || posts.length > 0);
        expect(posts).toHaveLength(0);
        expect(s.run(["slack", "status"]).status).toBe(4);
        expect(db.query("SELECT lastBriefing FROM pairing").get()).toEqual({
          lastBriefing: "2000-02-31",
        });
      } finally {
        db.close();
      }
    },
  );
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
    expect(turn.prompt).toBe("Audit auth flow");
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
  slackTest(
    "status-only groups never publish model-generated dependency names or reasons",
    async ({ s, command, start, posts, emit, until }) => {
      s.setScenario({
        replies: [
          {
            match: "## Group @engineering",
            text: assignmentPlan([
              { member: "PRIVATE-TEXT", instructions: "invalid" },
              { member: "SECRET", instructions: "private", dependsOn: ["PRIVATE-TEXT"] },
            ]),
          },
        ],
      });
      await command("slack", "bind", "#engineering", "@engineering");
      await start();
      emit({});
      await until(() => posts.some((p) => p["text"]?.includes("Check this task locally")));
      expect(JSON.stringify(posts)).not.toMatch(/PRIVATE-TEXT|SECRET/);
    },
  );
  test("Slack is opt-in and missing credentials cannot activate it or leak partial tokens", () => {
    const s = sandbox();
    s.json(["init"]);
    expect(s.json(["slack", "status"]).configured).toBe(false);
    const result = s.run(["slack", "connect", "--owner", "U012345", "--json"], {
      SLACK_APP_TOKEN: "",
      SLACK_BOT_TOKEN: "xoxb-do-not-print",
    });
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain("SLACK_APP_TOKEN");
    expect(result.stdout + result.stderr).not.toContain("do-not-print");
    expect(s.json(["slack", "disconnect"]).configured).toBe(false);
    expect(s.run(["slack", "--help"]).stdout).toContain("bind");
  });
  test("Slack refuses to overwrite damaged or insecure local state", () => {
    const s = sandbox();
    s.json(["init"]);
    const file = join(s.home, "slack.db");
    writeFileSync(file, "damaged Slack store", { mode: 0o600 });
    expect(s.json(["slack", "status"], 4).error.code).toBe("blocked");
    expect(s.run(["slack", "disconnect"]).status).toBe(4);
    expect(readFileSync(file, "utf8")).toBe("damaged Slack store");
    unlinkSync(file);
    s.json(["slack", "status"]);
    chmodSync(file, 0o644);
    expect(s.run(["slack", "status"]).status).toBe(4);
    expect(s.run(["tasks"]).status).toBe(0);
  });

  slackTest(
    "Slack Socket Mode routes only the owner, survives restart and never duplicates a group",
    async ({ s, posts, command, until, emit, start, stop, acked }) => {
      await command("slack", "bind", "#engineering", "@engineering");
      await command("slack", "notify", "C22");
      await start();
      emit({ user: "U2", ts: "101.001" });
      emit({ ts: "102.001" }, { team_id: "T2" });
      emit({ ts: "103.001", bot_id: "B1" });
      emit({ ts: "104.001", subtype: "message_changed" });
      emit({ ts: "105.001", text: "do not route" });
      emit({ ts: "106.001" }, { is_ext_shared_channel: true });
      emit({ ts: "107.001", channel: "C22" });
      emit(
        { ts: "107.002" },
        { authorizations: [{ team_id: "T1", user_id: "UOTHER", is_bot: true }] },
      );
      emit({ ts: "108.001", thread_ts: "099.001" });
      emit({ type: "app_mention" });
      emit({});
      await until(
        () =>
          acked() &&
          posts.some((p) => p["channel"] === "C11" && p["text"]?.includes("[max] #2 completed")),
      );
      expect(s.state().messages).toHaveLength(2);
      expect(
        posts.filter((p) => p["channel"] === "C11").every((p) => p["thread_ts"] === "100.001"),
      ).toBe(true);
      await until(() => posts.some((p) => p["channel"] === "C22"));
      expect(JSON.stringify(posts)).not.toContain("Private result");
      emit({ channel: "D11", text: "max: report", ts: "200.001" });
      await until(() =>
        posts.some(
          (p) => p["channel"] === "D11" && p["text"]?.includes("Private result &lt;!here&gt;"),
        ),
      );
      await stop();
      await start();
      emit({});
      emit({ channel: "D11", text: "continue", ts: "200.002", thread_ts: "200.001" });
      await until(() => acked() && posts.some((p) => p["text"]?.includes("[max] #4 completed")));
      const messages = s.state().messages;
      expect(messages).toHaveLength(4);
      expect(messages[3]?.agent_id).toBe(messages[2]?.agent_id);
      expect(messages[3]?.agent_id).not.toBe(messages[1]?.agent_id);
      await command("slack", "bind", "C11", "max", "--share-results");
      emit({ ts: "300.000", thread_ts: "100.001", text: "ignore old thread" });
      s.setScenario({
        faults: { await: "permission" },
        replies: [{ match: "", text: "Permission granted locally" }],
      });
      emit({ ts: "300.001", text: "<@UBOT> ask permission" });
      await until(() =>
        posts.some((p) => p["thread_ts"] === "300.001" && p["text"]?.includes("Answer in Paseo")),
      );
      expect(s.state().messages).toHaveLength(5);
      s.setScenario({});
      await until(() =>
        posts.some(
          (p) => p["thread_ts"] === "300.001" && p["text"]?.includes("Permission granted locally"),
        ),
      );
      expect(s.state().messages).toHaveLength(5);
      const alerts = posts.filter((p) => p["channel"] === "C22").map((p) => p["text"]);
      expect(alerts.length).toBe(new Set(alerts).size);
      expect(alerts).toContain("[max] #5 needs permission in Paseo.");
      expect(alerts).toContain("[alex] #1 completed.");
      await command("slack", "unbind", "C11");
      await command("slack", "notify", "off");
      expect((await command("slack", "disconnect")).configured).toBe(false);
    },
  );

  slackTest(
    "Slack checks sharing after the last membership lookup",
    async ({ command, start, emit, until, posts, pauseInfo, stop }) => {
      await command("slack", "bind", "C11", "max", "--share-results");
      await start();
      emit({});
      await until(() => posts.some((p) => p["text"]?.includes("running")));
      const gate = pauseInfo();
      try {
        await gate.reached;
        await command("slack", "bind", "C11", "max");
      } finally {
        gate.release();
      }
      await stop();
      expect(JSON.stringify(posts)).not.toContain("Private result");
    },
  );

  slackTest(
    "Slack ignores replays even after a new pairing routes the channel to another Friend",
    async ({ command, start, stop, emit, until, posts, s }) => {
      await command("slack", "bind", "C11", "alex");
      await start();
      emit({});
      await until(() => posts.some((p) => p["text"]?.includes("completed")));
      await stop();
      // Reopen an original v1 database with existing pairing and thread rows.
      const previous = new Database(join(s.home, "slack.db"));
      previous.exec(
        "ALTER TABLE pairing DROP COLUMN suggestions; ALTER TABLE pairing DROP COLUMN briefing; ALTER TABLE pairing DROP COLUMN lastBriefing; ALTER TABLE messages DROP COLUMN command; ALTER TABLE messages DROP COLUMN anchor; DROP TABLE notices; DROP TABLE cards; ALTER TABLE pairing DROP COLUMN approvals; DROP TABLE retired; PRAGMA user_version=1",
      );
      previous.close();
      expect(s.run(["slack", "status"]).stdout).toContain("bot UBOT");
      await command("slack", "disconnect");
      await command("slack", "connect", "--owner", "U1");
      await command("slack", "bind", "C11", "max");
      await start();
      emit({});
      emit({ ts: "100.002" });
      await until(() =>
        posts.some((p) => p["thread_ts"] === "100.002" && p["text"]?.includes("running")),
      );
      expect(s.state().messages).toHaveLength(2);
    },
  );

  slackTest(
    "Slack accepts distinct late replies in arrival order and preserves damaged links",
    async ({ command, start, stop, emit, until, posts, s, acked }) => {
      await start();
      const reply = (ts: string, text: string) =>
        emit({ ts, channel: "D11", thread_ts: "100.001", text });
      emit({ channel: "D11", text: "original" });
      await until(() => posts.some((p) => p["text"]?.includes("#1 completed")));
      reply("100.003", "first");
      reply("100.002", "late");
      reply("100.003", "first");
      await until(() => acked() && posts.some((p) => p["text"]?.includes("#3 completed")));
      expect(
        s
          .state()
          .messages.map((m) => m.prompt)
          .slice(1),
      ).toEqual(["first", "late"]);
      await stop();
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.run(`INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,previous)
      SELECT pairing,channel,'100.004',root,target,revision,'preserve me',NULL FROM messages WHERE id=1`);
        await start();
        emit({ channel: "D11", text: "independent", ts: "101.001" });
        await until(() => posts.some((p) => p["thread_ts"] === "101.001"));
        expect(s.state().messages).toHaveLength(4);
        expect(db.query("SELECT prompt FROM messages WHERE id=4").get()).toEqual({
          prompt: "preserve me",
        });
        expect((await command("slack", "status")).damaged).toBe(1);
      } finally {
        db.close();
      }
    },
  );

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

  slackTest(
    "Slack recovers a delivered follow-up after a crash without resending",
    async ({ start, stop, emit, until, posts, s }) => {
      await start();
      emit({ channel: "D11", text: "original" });
      await until(() => posts.some((p) => p["text"]?.includes("#1 completed")));
      await stop();
      // Crash between the ledger's delivered receipt and its task status write.
      const turn = s.json([
        "resume",
        "1",
        "confirmed",
        "--no-wait",
        "--request-id",
        "slack:T1:UBOT:U1:D11:100.002",
      ]);
      const ledger = new Database(join(s.home, "friends.db"));
      ledger.run("UPDATE tasks SET status='dispatching' WHERE id=?", [turn.task.id]);
      ledger.close();
      await start();
      const reply = (ts: string, text: string) =>
        emit({ ts, channel: "D11", thread_ts: "100.001", text });
      reply("100.002", "confirmed");
      await until(() =>
        posts.some(
          (p) => p["text"]?.includes("#2 completed") || p["text"]?.includes("#2 dispatching"),
        ),
      );
      expect(s.json(["task", "2"]).task.status).toBe("completed");
      reply("100.003", "next");
      await until(() => posts.some((p) => p["text"]?.includes("#3 completed")));
      expect(
        s
          .state()
          .messages.slice(1)
          .map((m) => m.prompt),
      ).toEqual(["confirmed", "next"]);
      await stop();
      s.setScenario({ faults: { send: "uncertain-after" } });
      s.json(
        ["resume", "3", "ambiguous", "--no-wait", "--request-id", "slack:T1:UBOT:U1:D11:100.004"],
        5,
      );
      s.setScenario({});
      await start();
      reply("100.004", "ambiguous");
      await until(() => posts.some((p) => p["text"]?.includes("#4 uncertain")));
      expect(s.run(["resume", "4"]).status).toBe(5);
      expect(s.state().messages.filter((m) => m.prompt === "ambiguous")).toHaveLength(1);
      expect(new Set(s.state().messages.map((m) => m.agent_id)).size).toBe(1);
    },
  );

  slackTest(
    "Slack keeps long DM results in the same thread with a bounded local fallback",
    async ({ start, s, posts, emit, until }) => {
      s.setScenario({
        replies: [{ match: "", text: "first line\n" + "x".repeat(4900) + "third finding" }],
      });
      await start();
      emit({ channel: "D11", text: "review" });
      await until(() => posts.some((p) => p["text"]?.includes("third finding")));
      const replies = posts.filter((p) => p["thread_ts"] === "100.001");
      expect(replies).toHaveLength(3);
      expect(replies.every((p) => p["channel"] === "D11" && p["text"]!.length <= 3500)).toBe(true);
      s.setScenario({ replies: [{ match: "", text: "y".repeat(12000) }] });
      emit({ channel: "D11", text: "long", ts: "101.001" });
      await until(() => posts.some((p) => p["text"]?.includes("gettomo task 2")));
      expect(posts.filter((p) => p["thread_ts"] === "101.001")).toHaveLength(4);
      expect(s.state().messages).toHaveLength(2);
    },
  );

  slackTest(
    "Slack preserves replies when the linked task is missing",
    async ({ s, start, emit, posts, until, command }) => {
      await start();
      emit({ channel: "D11", text: "initial" });
      await until(() => posts.some((p) => p["text"]?.includes("#1 completed")));
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.exec("PRAGMA busy_timeout=3000; UPDATE messages SET task=999 WHERE id=1");
        emit({ channel: "D11", text: "unsent", ts: "100.002", thread_ts: "100.001" });
        await until(
          () => !!db.query("SELECT id FROM messages WHERE id=2 AND state<>'queued'").get(),
        );
        expect(db.query("SELECT state,prompt FROM messages WHERE id=2").get()).toEqual({
          state: "damaged",
          prompt: "unsent",
        });
        expect(s.state().messages).toHaveLength(1);
        expect((await command("slack", "status")).damaged).toBe(1);
      } finally {
        db.close();
      }
    },
  );

  slackTest(
    "Slack stops accepting messages when the open database loses owner-only permissions",
    async ({ start, emit, s, until, posts, disconnected }) => {
      await start();
      emit({ channel: "D11", text: "initial" });
      await until(() => posts.some((p) => p["text"]?.includes("#1 completed")));
      chmodSync(join(s.home, "slack.db"), 0o644);
      emit({ channel: "D11", ts: "101.001", text: "do not execute" });
      await until(disconnected);
      expect(s.state().messages).toHaveLength(1);
    },
  );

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
  test("group reuse keeps the lead, excludes personal and Slack sessions and refuses busy matches", () => {
    const s = sandbox();
    s.setup();
    s.json(["ask", "alex", "login redirect"]);
    s.json(["ask", "@engineering", "login redirect", "--request-id", "slack:workspace:event"]);
    const a = s.json(["ask", "@engineering", "login redirect", "--reuse"]);
    expect(a.task).toMatchObject({ kind: "group", friend: "alex", id: 3 });
    const b = s.json(["ask", "@engineering", "fix login redirect", "--reuse"]);
    expect(b.task).toMatchObject({
      agentId: a.task.agentId,
      parentId: 3,
      friend: "alex",
      target: "@engineering",
    });
    s.setScenario({ sessions: [{ id: a.task.agentId, status: "running" }] });
    expect(s.run(["ask", "@engineering", "login redirect", "--reuse"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(4);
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

describe("group run controls in Slack", () => {
  slackTest(
    "a followed run's final reply is retried only after Slack refused it, never after a cut-off post",
    async ({ s, start, stop, posts, emit, until, refuse, hold, ambiguous }) => {
      const replies = [
        { match: "## Group @engineering", text: COORDINATOR_REPLY },
        { match: "", text: "Private result" },
      ];
      const thread = (ts: string) =>
        posts.filter((p) => p["thread_ts"] === ts).map((p) => p["text"]);
      // 1. Slack refuses the final reply once (ok:false): it is posted on the next attempt.
      const gate = s.scenarioPath + ".hold-worker-max";
      writeFileSync(gate, "");
      s.setScenario({ replies, holdWorkers: ["max"] });
      s.json(["run", "add", "@engineering", "first"]);
      await start();
      await until(() => existsSync(s.scenarioPath + ".worker-max-ready"));
      emit({ channel: "D11", ts: "400.1", text: "run #1" });
      await until(() => thread("400.1").length === 1);
      refuse(1);
      unlinkSync(gate);
      await until(() => thread("400.1").length === 2);
      expect(thread("400.1")[1]).toContain("#1 @engineering completed");
      // 2. The process dies while Slack holds the final reply: after a restart it is not resent.
      unlinkSync(s.scenarioPath + ".worker-max-ready");
      writeFileSync(gate, "");
      s.json(["run", "add", "@engineering", "second"]);
      await until(() => existsSync(s.scenarioPath + ".worker-max-ready"));
      emit({ channel: "D11", ts: "401.1", text: "run #2" });
      await until(() => thread("401.1").length === 1);
      const held = hold("#2 @engineering completed");
      unlinkSync(gate);
      await held.reached;
      await stop("SIGKILL");
      held.release();
      await start();
      await Bun.sleep(7000);
      expect(thread("401.1")).toHaveLength(2);
      // Slack can accept the final post and then return a platform error.
      unlinkSync(s.scenarioPath + ".worker-max-ready");
      writeFileSync(gate, "");
      s.json(["run", "add", "@engineering", "third"]);
      await until(() => existsSync(s.scenarioPath + ".worker-max-ready"));
      emit({ channel: "D11", ts: "402.1", text: "run #3" });
      await until(() => thread("402.1").length === 1);
      ambiguous();
      unlinkSync(gate);
      await until(() => thread("402.1").length === 2);
      await Bun.sleep(4500);
      expect(thread("402.1")).toHaveLength(2);
    },
  );
  slackTest(
    "owner DMs follow, cancel and reassign runs without prompts or edits",
    async ({ s, start, posts, emit, until, acked }) => {
      const replies = [
        { match: "## Group @team", text: COORDINATOR_REPLY },
        { match: "", text: "Private result" },
      ];
      s.json(["create", "luna", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
      s.json(["group", "create", "team", "--lead", "alex", "--members", "alex,max,luna"]);
      s.setScenario({ replies, rejectWorkers: ["max"] });
      s.json(["run", "add", "@team", "very-private-run-prompt"]);
      expect(s.json(["run", "step", "1"]).run.state).toBe("blocked");
      // Pinned to another host, so this daemon leaves it queued.
      s.setScenario({ replies, host: "host-b" });
      s.json(["run", "add", "@team", "queued second"]);
      s.setScenario({ replies });
      await start();
      const cases = [
        "runs",
        "run #1",
        "cancel run #2",
        "Retry  run #1 MAX to luna",
        "run #9",
        "cancel run",
      ];
      for (const [i, text] of cases.entries()) emit({ channel: "D11", ts: "300." + i, text });
      await until(() => acked() && posts.length >= cases.length);
      const thread = (ts: string) =>
        posts.filter((p) => p["thread_ts"] === ts).map((p) => p["text"]);
      const reply = (i: number) => thread("300." + i)[0];
      expect(reply(0)).toContain("#1 @team blocked");
      expect(reply(0)).toContain("#2 @team queued");
      expect(reply(1)).toContain("max → max failed");
      expect(reply(1)).not.toContain("I will reply");
      expect(reply(2)).toContain("cancelled");
      expect(reply(3)).toMatch(/retried task #\d+ as task #\d+ → luna/);
      expect(reply(4)).toContain("Cannot");
      expect(reply(5)).toContain("Usage");
      expect(s.json(["run", "show", "2"]).run.state).toBe("cancelled");
      const reassigned = s.json(["run", "show", "1"]).plan.slots[0];
      expect(reassigned).toMatchObject({ key: "max", member: "luna" });
      expect(reassigned.attempts).toHaveLength(2);
      // A reply in the thread never acts.
      emit({ channel: "D11", ts: "301.1", thread_ts: "300.3", text: "retry run #1 max to luna" });
      await until(() => acked() && thread("300.3").length === 2);
      expect(thread("300.3")[1]).toContain("Start a new DM");
      // Follow an active run: one immediate status, then exactly one final reply.
      const hold = s.scenarioPath + ".hold-worker-max";
      writeFileSync(hold, "");
      s.setScenario({ replies, holdWorkers: ["max"] });
      s.json(["run", "add", "@team", "third private prompt"]);
      await until(() => existsSync(s.scenarioPath + ".worker-max-ready"));
      emit({ channel: "D11", ts: "302.1", text: "run #3" });
      await until(() => thread("302.1").length === 1);
      expect(thread("302.1")[0]).toContain("#3 @team active");
      expect(thread("302.1")[0]).toContain("I will reply here once");
      unlinkSync(hold);
      await until(() => thread("302.1").length === 2);
      expect(thread("302.1")[1]).toContain("#3 @team completed");
      await Bun.sleep(1500);
      expect(thread("302.1")).toHaveLength(2);
      for (const secret of [
        "very-private-run-prompt",
        "third private prompt",
        "Private result",
        "auth logs",
      ])
        expect(JSON.stringify(posts)).not.toContain(secret);
    },
  );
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
