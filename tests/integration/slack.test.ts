import { Database } from "bun:sqlite";
import { afterAll, beforeEach, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { existsSync, chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cliScenarios, trackScenario } from "../../packages/channels/test/channel-test-plan.ts";
import { assignmentPlan, bin, buildCli, COORDINATOR_REPLY, sandbox } from "./cli-sandbox.ts";

const coverage = trackScenario(cliScenarios.slack);
const test = coverage.tests(bunTest);
beforeEach(coverage.executed);
beforeAll(buildCli);
afterAll(() => expect(coverage.problems(coverage.scope())).toEqual([]));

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
    const code = await child.exited;
    coverage.command(args, code);
    expect(code, err + out).toBe(0);
    expect(out + err).not.toContain("xoxb-fake");
    const result = JSON.parse(out);
    return result;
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

describe("Slack CLI", () => {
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
