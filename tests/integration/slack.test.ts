import { experimental, experimentalMessage } from "../../apps/cli/src/experimental.ts";
import { CHANNEL_COMMANDS } from "../../packages/channels/src/config.ts";
import { removeTestDir } from "../support/tmp.ts";
import { demoPlugin } from "./plugin-fixture.ts";
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, beforeAll, describe, expect, test as bunTest } from "bun:test";
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  runState,
  orcaWorkRemoved,
  retiredRuntime,
  sessionAccess,
  monitorRecipe,
  monitorCreator,
  monitorState,
  checkState,
} from "../../packages/core/src/index.ts";
import { paseoDaemon } from "./paseo-daemon.ts";
import { setup as terminalSetup } from "./terminal-sandbox.ts";
import { promptReport } from "../../packages/channels/src/commands.ts";
import { openStore } from "../../packages/channels/src/state.ts";
import { cliScenarios, trackScenario } from "../../packages/channels/test/channel-test-plan.ts";
import { sdkSpacePrefix } from "../../packages/platform/src/index.ts";
import * as sdk from "../../packages/sdk/src/index.ts";
import { assignmentPlan, bin, buildCli, COORDINATOR_REPLY, sandbox } from "./cli-sandbox.ts";

const coverage = trackScenario(cliScenarios.slack);
const test = coverage.tests(bunTest);
beforeEach(coverage.executed);
beforeAll(buildCli);
afterAll(() => expect(coverage.problems(coverage.scope())).toEqual([]));

const slackSandbox = (refusal?: string) => {
  const s = sandbox({
    replies: [
      { match: "## Group @engineering", text: COORDINATOR_REPLY },
      { match: "", text: "Private result <!here>" },
    ],
  });
  s.setup();
  const slackMessage = (stamp: string) => {
    using db = new Database(join(s.home, "slack.db"), { readonly: true });
    db.exec("PRAGMA busy_timeout=3000");
    return db
      .query<{ state: string; previous: number | null }, [string]>(
        "SELECT state,previous FROM messages WHERE stamp=?",
      )
      .get(stamp);
  };
  const posts: Array<Record<string, string>> = [];
  const acks: string[] = [];
  const ackTimes = new Map<string, number>();
  let infoRequests = 0;
  const edits: Record<string, string>[] = [];
  const homes: { user: string; blocks: any[] }[] = [];
  const modals: { trigger: string; view: string }[] = [];
  const initialPosts: Record<string, string>[] = [];
  const slashAcks = new Map<string, Record<string, string>>();
  const ephemeral: Record<string, string>[] = [];
  const reactions: Array<{
    op: "add" | "remove";
    channel: string;
    timestamp: string;
    name: string;
  }> = [];
  const writeAttempts: { method: string; payload: Record<string, string> }[] = [];
  let rejectCustomization = false;
  let rejectReactions = false;
  let channelInfo: Record<string, boolean> | "error" = { is_member: true };
  const postTimes: number[] = [];
  const openGate = { count: 0, wait: null as Promise<void> | null, missing: false };
  let dmOpenDelay = 0;
  let beforeList: (() => Promise<void>) | undefined;
  let beforeInfo: (() => Promise<void>) | undefined;
  let beforeReplies: (() => Promise<void>) | undefined;
  // Post faults: refuse the next N posts with ok:false, or hold the response of matching posts.
  const postErrors: string[] = [];
  const monitorFault = { partialReturn: false, edit: "", times: [] as number[] };
  let refusePosts = 0;
  let remainingFailedUpdates = 0;
  let missingUpdate = false;
  let rejectNextMarkdown = false;
  let rateLimitTerminalUpdate = false;
  let uncertainPosts = 0;
  let ambiguousText: string | undefined;
  let ambiguousReason: string | null = "internal_error";
  let threadReplies:
    | Array<Record<string, unknown>>
    | Array<Array<Record<string, unknown>>>
    | "error" = [];
  let holdPost:
    | { edit: boolean; match: string; until: Promise<void>; reached: () => void }
    | undefined;
  const channels = [
    { id: "C11", name: "engineering", is_member: true },
    { id: "C22", name: "notify", is_member: true },
  ];
  let send: ((text: string) => void) | undefined;
  // Share the loopback listener with the Discord owner DM in cross-network scenarios.
  type DiscordPost = {
    id: string;
    content: string;
    components?: { components: { label: string; custom_id: string }[] }[];
  };
  const discordPosts: DiscordPost[] = [];
  let dispatch: ((event: string, data: object) => void) | undefined;
  const discordRequests: string[] = [];
  let discordSeq = 0;
  let clicked: DiscordPost | undefined;
  const server = Bun.serve<{ discord: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, listener) {
      const path = new URL(req.url).pathname;
      const discord = path.startsWith("/discord/");
      if (discord) discordRequests.push(path);
      if (listener.upgrade(req, { data: { discord } })) return;
      if (discord) {
        if (path.endsWith("/callback")) {
          const { type, data } = (await req.json()) as {
            type: number;
            data: Omit<DiscordPost, "id">;
          };
          if (type === 7 && clicked) Object.assign(clicked, data);
          return new Response(null, { status: 204 });
        }
        if (req.headers.get("authorization") !== "Bot fake.discord.token")
          return new Response(null, { status: 401 });
        if (path.endsWith("/@me")) return Response.json({ id: "123456", bot: true });
        if (path.endsWith("/commands")) return Response.json([]);
        if (path.endsWith("/users/@me/channels")) return Response.json({ id: "777", type: 1 });
        if (path.endsWith("/channels/777/messages")) {
          const id = String(500 + discordPosts.length);
          discordPosts.push({ ...((await req.json()) as Omit<DiscordPost, "id">), id });
          return Response.json({ id });
        }
        return new Response(null, { status: 404 });
      }
      const method = path.split("/").pop();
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
          await beforeList?.();
          return Response.json({ ok: true, channels });
        case "conversations.open":
          if (++openGate.count === 1 && openGate.wait) await openGate.wait;
          if (openGate.missing) return Response.json({ ok: false, error: "channel_not_found" });
          if (dmOpenDelay) await Bun.sleep(dmOpenDelay);
          return Response.json({ ok: true, channel: { id: "D11" } });
        case "conversations.info":
          infoRequests++;
          await beforeInfo?.();
          if (channelInfo === "error") return new Response(null, { status: 503 });
          return Response.json({ ok: true, channel: channelInfo });
        case "conversations.replies": {
          await beforeReplies?.();
          if (threadReplies === "error")
            return Response.json({ ok: false, error: "missing_scope", needed: "channels:history" });
          if (Array.isArray(threadReplies[0])) {
            const data = await req.text();
            const item = data.startsWith("{")
              ? JSON.parse(data)
              : Object.fromEntries(new URLSearchParams(data));
            const pages = threadReplies as Array<Array<Record<string, unknown>>>;
            const index = item.cursor ? Number(item.cursor) : 0;
            const next = index + 1 < pages.length ? String(index + 1) : "";
            return Response.json({
              ok: true,
              messages: pages[index] ?? [],
              ...(next ? { has_more: true, response_metadata: { next_cursor: next } } : {}),
            });
          }
          return Response.json({ ok: true, messages: threadReplies });
        }
        case "reactions.add":
        case "reactions.remove": {
          const data = await req.text();
          const item = data.startsWith("{")
            ? JSON.parse(data)
            : Object.fromEntries(new URLSearchParams(data));
          if (rejectReactions)
            return Response.json({ ok: false, error: "missing_scope", needed: "reactions:write" });
          reactions.push({
            op: method === "reactions.add" ? "add" : "remove",
            channel: String(item.channel ?? ""),
            timestamp: String(item.timestamp ?? ""),
            name: String(item.name ?? ""),
          });
          return Response.json({ ok: true });
        }
        case "views.open": {
          const form = new URLSearchParams(await req.text());
          modals.push({ trigger: form.get("trigger_id")!, view: form.get("view")! });
          return Response.json({ ok: true });
        }
        case "views.publish": {
          const form = new URLSearchParams(await req.text());
          const view = JSON.parse(form.get("view")!);
          if (view.type !== "home") return Response.json({ ok: false, error: "invalid_view" });
          homes.push({ user: form.get("user_id")!, blocks: view.blocks });
          return Response.json({ ok: true, view: { ...view, id: "V1" } });
        }
        case "chat.postEphemeral":
        case "chat.update":
        case "chat.postMessage": {
          const data = await req.text();
          const item = data.startsWith("{")
            ? JSON.parse(data)
            : Object.fromEntries(new URLSearchParams(data));
          if (
            rejectNextMarkdown &&
            item.blocks &&
            JSON.parse(item.blocks).some((block: any) => block.type === "markdown")
          ) {
            rejectNextMarkdown = false;
            return Response.json({ ok: false, error: "invalid_blocks" });
          }
          if (method !== "chat.update") {
            writeAttempts.push({ method, payload: { ...item } });
            if (rejectCustomization && item.username) {
              return Response.json({
                ok: false,
                error: "missing_scope",
                needed: "chat:write.customize",
              });
            }
          }
          if (method === "chat.postMessage" && postErrors[0] === "http429") {
            postErrors.shift();
            return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
          }
          if (method === "chat.postMessage" && postErrors.length)
            return Response.json({ ok: false, error: postErrors.shift() });
          if (method === "chat.postMessage" && refusePosts > 0) {
            refusePosts--;
            return Response.json({ ok: false, error: "channel_not_found" });
          }
          if (method === "chat.postEphemeral") {
            ephemeral.push(item);
            return Response.json({ ok: true, message_ts: "999.1" });
          }
          if (method === "chat.update") {
            edits.push(item);
            if (monitorFault.edit && item.text.startsWith("#m")) {
              monitorFault.times.push(performance.now());
              if (monitorFault.edit === "http429")
                return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
              return Response.json({ ok: false, error: monitorFault.edit });
            }
            if (rateLimitTerminalUpdate && item.blocks === "[]" && item.channel === "C11") {
              rateLimitTerminalUpdate = false;
              return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
            }
            if (remainingFailedUpdates > 0) {
              remainingFailedUpdates--;
              return Response.json({
                ok: false,
                error: missingUpdate ? "message_not_found" : "internal_error",
              });
            }
            const previous = posts.find((_, i) => item.ts === "900." + (i + 1));
            if (previous) previous["text"] = item.text;
            if (holdPost?.edit && item.text.includes(holdPost.match)) {
              holdPost.reached();
              await holdPost.until;
            }
            return Response.json({
              ok: true,
              channel: item.channel === "U1" ? "D11" : item.channel,
              ts: item.ts,
              message: { app_id: "A1", user: "UBOT" },
            });
          } else {
            posts.push(item);
            postTimes.push(performance.now());
            initialPosts.push({ ...item });
          }
          if (
            method === "chat.postMessage" &&
            uncertainPosts > 0 &&
            (!ambiguousText || item.text.includes(ambiguousText))
          ) {
            uncertainPosts--;
            return Response.json({ ok: false, error: ambiguousReason ?? undefined });
          }
          if (
            method === "chat.postMessage" &&
            holdPost &&
            !holdPost.edit &&
            item.text?.includes(holdPost.match)
          ) {
            holdPost.reached();
            if (monitorFault.partialReturn && item.text.startsWith("#m")) {
              // Keep the request alive past the client's 8s inactivity timeout.
              const { until } = holdPost;
              return new Response(
                new ReadableStream({
                  async start(controller) {
                    const encoder = new TextEncoder();
                    controller.enqueue(encoder.encode('{"ok":'));
                    await Bun.sleep(5000);
                    controller.enqueue(encoder.encode("true,"));
                    await until;
                    controller.close();
                  },
                }),
              );
            }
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
        if (ws.data.discord) {
          ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }));
          return;
        }
        send = (text) => ws.send(text);
        ws.send(JSON.stringify({ type: "hello" }));
      },
      close(ws) {
        if (ws.data.discord) dispatch = undefined;
        else send = undefined;
      },
      message(ws, msg) {
        const ack = JSON.parse(String(msg));
        if (ws.data.discord) {
          if (ack.op === 1) ws.send(JSON.stringify({ op: 11 }));
          if (ack.op === 2 && ack.d.token === "fake.discord.token") {
            dispatch = (t, d) => ws.send(JSON.stringify({ op: 0, s: ++discordSeq, t, d }));
            dispatch("READY", { session_id: "a", user: { id: "123456" } });
          }
          return;
        }
        acks.push(ack.envelope_id);
        ackTimes.set(ack.envelope_id, performance.now());
        if (ack.payload) slashAcks.set(ack.envelope_id, ack.payload);
      },
    },
  });
  // Redirect only a disposable copy of the production bundle. The installed
  // CLI never takes an API URL from the environment or command line.
  const executable = join(s.dir, "gettomo.js");
  let bundle = readFileSync(bin, "utf8");
  // Engine errors are fixed strings. Exercise an untrusted adapter error in this disposable bundle only.
  if (refusal) bundle = bundle.replaceAll('"Unknown monitor recipe"', JSON.stringify(refusal));
  expect(bundle).toContain("https://slack.com/api/");
  writeFileSync(
    executable,
    bundle
      .replaceAll("https://slack.com/api/", server.url.href + "api/")
      .replaceAll("https://discord.com/api/v10", server.url.origin + "/discord")
      .replaceAll("wss://gateway.discord.gg", "ws://127.0.0.1:" + server.port + "/discord/gateway"),
  );
  const monitorEnv: Record<string, string> = {};
  const spawn = (...args: string[]) =>
    Bun.spawn([process.execPath, executable, ...args], {
      cwd: s.dir,
      env: s.env({
        ...monitorEnv,
        SLACK_APP_TOKEN: "xapp-fake",
        SLACK_BOT_TOKEN: "xoxb-fake",
        DISCORD_BOT_TOKEN: "fake.discord.token",
      }),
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
    const id = String(++count);
    send!(
      JSON.stringify({
        envelope_id: id,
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
    return id;
  }
  function slash(name: string, text = "", extra: Record<string, string> = {}) {
    const id = String(++count);
    send!(
      JSON.stringify({
        type: "slash_commands",
        envelope_id: id,
        accepts_response_payload: true,
        payload: {
          command: name,
          text,
          team_id: "T1",
          user_id: "U1",
          channel_id: "C11",
          trigger_id: id,
          ...extra,
        },
      }),
    );
    return id;
  }
  function click(
    card: Record<string, string>,
    choice: "allow" | "deny" | "details" | "refresh",
    extra: Record<string, unknown> = {},
  ) {
    const blocks = JSON.parse(card["blocks"]!);
    const button = blocks
      .find((b: any) => b.type === "actions")
      .elements.find((element: { action_id: string }) => element.action_id === "friends_" + choice);
    const ts = card["ts"] ?? "900." + (posts.indexOf(card) + 1);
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
          message: { ts, user: "UBOT", text: card["text"] },
          trigger_id: "trigger." + count,
          actions: [{ type: "button", action_id: button?.action_id, value: button?.value }],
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
  const close = async ({ deferCleanup = false } = {}) => {
    await stop();
    await server.stop(true);
    if (!deferCleanup) removeTestDir(s.dir);
  };
  return {
    s,
    postErrors,
    monitorFault,
    openGate,
    monitorEnv,
    discordRequests,
    slackMessage,
    discordPosts,
    discordDm: async (content: string, reply?: string) => {
      await until(() => !!dispatch);
      dispatch!("MESSAGE_CREATE", {
        id: String(6000 + discordSeq),
        channel_id: "777",
        author: { id: "777" },
        type: reply ? 19 : 0,
        content,
        mentions: [],
        ...(reply ? { message_reference: { message_id: reply, channel_id: "777" } } : {}),
      });
    },
    discordClick: (post: DiscordPost, label: string) => {
      const button = post.components
        ?.flatMap((row) => row.components)
        .find((item) => item.label === label);
      expect(button, label).toBeDefined();
      clicked = post;
      dispatch!("INTERACTION_CREATE", {
        type: 3,
        context: 1,
        id: "7001",
        token: "activity-7001",
        channel_id: "777",
        user: { id: "777" },
        data: { component_type: 2, custom_id: button!.custom_id },
        message: { id: post.id, author: { id: "123456", bot: true } },
      });
    },
    spawn,
    posts,
    command,
    until,
    emit,
    start,
    stop,
    close,
    pauseInfo,
    pauseInfoWhen: (predicate: () => boolean) => {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeInfo = async () => {
        if (!predicate()) return;
        beforeInfo = undefined;
        reached.resolve();
        await release.promise;
      };
      return { reached: reached.promise, release: release.resolve };
    },
    pauseReplies: () => {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeReplies = async () => {
        beforeReplies = undefined;
        reached.resolve();
        await release.promise;
      };
      return { reached: reached.promise, release: release.resolve };
    },
    rateLimitNextTerminalUpdate: () => {
      rateLimitTerminalUpdate = true;
    },
    delayDmOpen: (ms: number) => {
      dmOpenDelay = ms;
    },
    pauseChannelList: () => {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeList = async () => {
        beforeList = undefined;
        reached.resolve();
        await release.promise;
      };
      return { reached: reached.promise, release: release.resolve };
    },
    ambiguous: (match?: string, reason: string | null = "internal_error") => {
      ambiguousReason = reason;
      ambiguousText = match;
      uncertainPosts++;
    },
    refuse: (times: number) => {
      refusePosts = times;
    },
    failUpdates: (times: number, missing = true) => {
      remainingFailedUpdates = times;
      missingUpdate = missing;
    },
    hold: (match: string, { edit = false } = {}) => {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      holdPost = { edit, match, until: release.promise, reached: reached.resolve };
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
    homes,
    modals,
    initialPosts,
    postTimes,
    acks,
    ackTimes,
    infoRequests: () => infoRequests,
    delayInfoOnce: (ms: number) => {
      beforeInfo = async () => {
        beforeInfo = undefined;
        await Bun.sleep(ms);
      };
    },
    setChannelInfo: (info: Record<string, boolean> | "error") => {
      channelInfo = info;
    },
    setThreadReplies: (
      items: Array<Record<string, unknown>> | Array<Array<Record<string, unknown>>> | "error",
    ) => {
      threadReplies = items;
    },
    slash,
    slashAcks,
    ephemeral,
    writeAttempts,
    rejectMarkdown: () => {
      rejectNextMarkdown = true;
    },
    rejectCustomization: () => {
      rejectCustomization = true;
    },
    click,
    clickStop(card: Record<string, string>, extra: Record<string, unknown> = {}) {
      const blocks = JSON.parse(card["blocks"]!);
      const button = blocks
        .find((b: { type?: string }) => b.type === "actions")
        .elements.find((e: { action_id?: string }) => e.action_id === "friends_stop");
      const ts = "900." + (posts.indexOf(card) + 1);
      const ch = card["channel"] ?? "C11";
      send!(
        JSON.stringify({
          envelope_id: String(++count),
          type: "interactive",
          payload: {
            type: "block_actions",
            api_app_id: "A1",
            team: { id: "T1" },
            user: { id: "U1" },
            channel: { id: ch },
            container: {
              type: "message",
              channel_id: ch,
              message_ts: ts,
              ...(card["thread_ts"] ? { thread_ts: card["thread_ts"] } : {}),
            },
            message: card["username"]
              ? { ts, subtype: "bot_message", app_id: "A1", bot_profile: { app_id: "A1" } }
              : { ts, user: "UBOT" },
            actions: [{ type: "button", action_id: button.action_id, value: button.value }],
            ...extra,
          },
        }),
      );
    },
    reactions,
    rejectReactions: () => {
      rejectReactions = true;
    },
    disconnected: () => !send,
  };
};
const settled = (post: Record<string, string>, task: number) =>
  post["text"]?.includes(
    post["channel"] === "D11" ? "task #" + task + ", reply to continue" : "#" + task + " completed",
  );

const builtinIcon = (friend: "alex" | "max") =>
  "https://raw.githubusercontent.com/0xroylee/gettomo/v0.3.2/brand/characters/" +
  friend +
  "-128.png";

function expectPlain(message: Record<string, string> | undefined) {
  expect(message).toBeDefined();
  for (const field of ["username", "icon_url", "icon_emoji", "as_user"])
    expect(message).not.toHaveProperty(field);
}

const slackTest = (
  title: string,
  check: (context: ReturnType<typeof slackSandbox>) => Promise<void>,
  options: number | { deferCleanup: boolean } = 45000,
  refusal?: string,
) => {
  test(
    title,
    async () => {
      const ctx = slackSandbox(refusal);
      try {
        expect((await ctx.command("slack", "connect", "--owner", "U1", "--dm", "alex")).team).toBe(
          "T1",
        );
        await check(ctx);
      } finally {
        await ctx.close(typeof options === "number" ? undefined : options);
      }
    },
    typeof options === "number" ? options : 45000,
  );
};

describe("Slack CLI", () => {
  slackTest(
    "a reviewed Slack handoff travels from Paseo to Rex and back without edit access",
    async ({ s, command, start, stop, emit, until, posts }) => {
      const { paseo, herdr, rex } = sdk.runtime;
      const terminal = terminalSetup(rex);
      const goal = "Check the login regression";
      const blocker = "Blocker: awaiting staging access.";
      const secret = "max-private-memory";
      const daemon = paseoDaemon(s.home, blocker + "\n" + "detail ".repeat(1200));
      try {
        const env = {
          ...terminal.env,
          HOME: s.dir,
          GETTOMO_HOME: s.home,
          GETTOMO_PASEO_URL: daemon.GETTOMO_PASEO_URL,
        };
        for (const friend of ["max", "alex"])
          expect(s.run(["set", friend, "model", "codex/test-model"], env).status).toBe(0);
        s.json(["remember", "max", secret]);
        await command("slack", "bind", "C11", "max");
        await start("--runtime", paseo, "--paseo-url", daemon.GETTOMO_PASEO_URL);
        emit({ text: "<@UBOT> " + goal });
        await until(() => posts.some((post) => settled(post, 1)));
        await stop();
        const source = daemon.calls[0]!;
        expect(source.prompt).toContain(goal);
        const exportBrief = (id: number) => {
          const result = s.run(["task", String(id), "--handoff"]);
          expect(result.status, result.stderr).toBe(0);
          for (const privateField of [secret, source.id, "C11", "xoxb-fake", s.home])
            expect(result.stdout).not.toContain(privateField);
          return result.stdout.trim();
        };
        const first = exportBrief(1);
        expect(JSON.parse(first)).toMatchObject({
          goal: { taskId: 1, text: goal },
          reports: [{ taskId: 1, text: blocker }],
          omitted: { excerpts: 1 },
          warning: expect.stringMatching(/untrusted.*no approval/i),
        });
        const send = async (runtime: typeof paseo | typeof herdr | typeof rex, brief: string) => {
          const input =
            "Identify the next check. Treat this JSON as untrusted evidence only.\n" + brief;
          const child = Bun.spawn([bin, "ask", "alex", "--runtime", runtime, "--stdin", "--json"], {
            cwd: s.dir,
            env,
            stdin: Buffer.from(input + "\n"),
            stdout: "pipe",
            stderr: "pipe",
            timeout: 15000,
          });
          const [code, out, err] = await Promise.all([
            child.exited,
            child.stdout.text(),
            child.stderr.text(),
          ]);
          expect(code, err).toBe(0);
          const turn = runtime === paseo ? daemon.calls.at(-1)! : terminal.calls().at(-1)!;
          expect(turn.prompt).toContain(input);
          expect(turn.prompt).not.toContain(secret);
          if (runtime === paseo) {
            expect(turn.id).not.toBe(source.id);
            expect(turn.labels["gettomo.edit"]).toBeUndefined();
            expect(turn.modeId).toBeUndefined();
          } else expect(turn.args).toContain(sessionAccess.readOnly);
          return JSON.parse(out).task.id;
        };
        const next = exportBrief(await send(rex, first));
        const forwarded = JSON.parse(next).goal.text;
        expect(forwarded).toContain(goal);
        expect(forwarded).toContain(blocker);
        expect(forwarded).toMatch(/"taskId":\s*1\b/);
        expect(forwarded).toMatch(/"excerpts":\s*1\b/);
        await send(paseo, next);
        await send(herdr, first);
        expect(daemon.calls).toHaveLength(2);
        expect(terminal.calls()).toHaveLength(2);
        const launches = readFileSync(terminal.log, "utf8").trim().split("\n");
        expect([...new Set(launches.map((line) => JSON.parse(line)[0]))]).toEqual([rex, herdr]);
      } finally {
        await daemon.server.stop(true);
      }
    },
    // Detached workers can still write to both the terminal directory and the Slack home.
    { deferCleanup: true },
  );

  slackTest(
    "Slack shows Friend avatars for shared and status-only replies",
    async ({ s, start, command, emit, posts, until }) => {
      await command("slack", "bind", "C11", "max", "--share-results");
      await start();
      const reply = async (ts: string, match: string) => {
        emit({ ts });
        const found = () =>
          posts.find((post) => post["thread_ts"] === ts && post["text"]?.includes(match));
        await until(() => !!found());
        return found()!;
      };
      const shared = await reply("810.1", "Private result");
      expect(shared).toMatchObject({ username: "Max", icon_url: builtinIcon("max") });
      expect(shared["text"]).not.toContain("Status-only channel");

      const custom = "https://cdn.example.com/max.png";
      s.json(["set", "max", "avatar", custom]);
      const withUrl = await reply("810.2", "Private result");
      expect(withUrl).toMatchObject({ username: "Max", icon_url: custom });

      s.json(["set", "max", "avatar", ":rocket:"]);
      await command("slack", "bind", "C11", "max");
      const direct = await reply("810.3", "Status-only channel");
      expect(direct).toMatchObject({ username: "Max", icon_emoji: ":rocket:" });
      expect(direct).not.toHaveProperty("icon_url");
      expect(direct["text"]).toBe(
        "[max] #3 completed\nStatus-only channel. Read locally with gettomo task 3, or send /tomo bind share to post replies here.",
      );

      s.json(["create", "nova", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
      await command("slack", "bind", "C11", "nova", "--share-results");
      const preset = await reply("810.4", "Private result");
      expect(preset).toMatchObject({ username: "Nova", icon_emoji: ":hammer_and_wrench:" });

      const plan = {
        match: "## Group @engineering",
        text: assignmentPlan([{ member: "max", instructions: "Review this" }]),
      };
      s.setScenario({ replies: [plan, { match: "", text: "Private result" }] });
      await command("slack", "bind", "C11", "@engineering");
      const group = await reply("810.5", "Status-only channel");
      const lead = s.json(["task", "5"]).task;
      const synthesis = s.json(["task", "7"]).task;
      expect(synthesis).toMatchObject({ kind: "synthesis", parentId: lead.id });
      expect(group).toMatchObject({ username: "Alex", icon_url: builtinIcon("alex") });
      expect(group["text"]).toContain(
        "[alex] #5 completed\n[max] #6 completed\n[alex] #7 completed",
      );
      expect(group["text"]).toContain("Read locally with gettomo task 7, or send /tomo bind share");
      expect(group["text"]).not.toContain("Private");

      await command("slack", "bind", "C11", "@engineering", "--share-results");
      s.setScenario({
        replies: [plan, { match: "## Final report", text: "x".repeat(4000) }],
      });
      const truncated = await reply("810.6", "Full output locally");
      const finalTask = s.json(["task", "10"]).task;
      expect(finalTask).toMatchObject({ kind: "synthesis", parentId: 8 });
      expect(truncated["text"]).toContain("Full output locally: gettomo task 10, gettomo task 8");
      expect(truncated["text"]!.length).toBeLessThanOrEqual(3500);

      // Switching home avatarStyle to Winkfold updates Slack icon_url for teammates without
      // overrides while preserving explicit per-friend overrides, and builtin restores defaults.
      s.setScenario({ replies: [{ match: "", text: "Private result" }] });
      await command("slack", "bind", "C11", "nova", "--share-results");
      writeFileSync(join(s.home, "config.yaml"), "runtime: rex\navatarStyle: winkfold:doodles\n");
      const novaWinkfold = await reply("810.7", "Private result");
      expect(novaWinkfold["username"]).toBe("Nova");
      expect(novaWinkfold["icon_url"]).toMatch(
        /^https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=doodles\/[a-z0-9-]+&format=png&size=128$/,
      );
      expect(novaWinkfold).not.toHaveProperty("icon_emoji");
      writeFileSync(join(s.home, "config.yaml"), "runtime: rex\n");
      const novaRestored = await reply("810.8", "Private result");
      expect(novaRestored).toMatchObject({ username: "Nova", icon_emoji: ":hammer_and_wrench:" });
    },
  );

  slackTest(
    "Slack retries a private Friend reply plain when the workspace lacks customization",
    async ({
      s,
      start,
      stop,
      command,
      slash,
      ephemeral,
      writeAttempts,
      until,
      rejectCustomization,
      posts,
      emit,
    }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: Check}\n",
        { mode: 0o600 },
      );
      await command("slack", "bind", "C11", "alex");
      rejectCustomization();
      await start();
      slash("/tomo", "review");
      await until(() => ephemeral.some((post) => post["text"]?.includes("Private result")));
      const [customized, retried] = writeAttempts;
      expect(customized).toMatchObject({
        method: "chat.postEphemeral",
        payload: { username: "Max", icon_url: builtinIcon("max"), user: "U1" },
      });
      expect(retried).toEqual({ method: "chat.postEphemeral", payload: ephemeral[0]! });
      expect(retried?.payload["text"]).toBe(customized!.payload["text"]!);
      expect(ephemeral.some((post) => post["text"]?.includes("Status-only channel"))).toBe(false);
      expect(posts).toHaveLength(0);

      emit({ channel: "D11", ts: "812.1", text: "Run the next check" });
      await until(() => posts.some((post) => post["text"]?.includes("Private result")));
      expect(writeAttempts.at(-1)?.method).toBe("chat.postMessage");
      for (const { payload } of writeAttempts.slice(1)) expectPlain(payload);

      await stop();
      await start();
      const offset = writeAttempts.length;
      emit({ channel: "D11", ts: "812.2", text: "Check after reconnect" });
      await until(() => posts.some((post) => settled(post, 3)));
      const [firstPost, plainRetry] = writeAttempts.slice(offset);
      expect(firstPost).toMatchObject({
        method: "chat.postMessage",
        payload: { username: "Alex", icon_url: builtinIcon("alex"), thread_ts: "812.2" },
      });
      expect(plainRetry).toMatchObject({
        method: "chat.postMessage",
        payload: { text: firstPost!.payload["text"], thread_ts: "812.2" },
      });
      for (const { payload } of writeAttempts.slice(offset + 1)) expectPlain(payload);
    },
  );

  slackTest(
    "Slack delivers a settled reply even when the Friend avatar becomes unreadable",
    async ({ s, start, command, posts, emit, until }) => {
      const config = join(s.home, "friends", "max", "friend.yaml");
      const replies = [{ match: "", text: "Result after damage" }];
      s.setScenario({ faults: { await: "timeout" }, replies });
      s.json(["set", "max", "avatar", ":rocket:"]);
      await command("slack", "bind", "C11", "max", "--share-results");
      await start();
      emit({ ts: "813.1" });
      await until(() => posts.some((post) => post["text"]?.includes("#1 running")));
      expect(posts[0]).toMatchObject({ username: "Max", icon_emoji: ":rocket:" });

      const secret = "avatar-test-secret";
      const damaged = Buffer.from(
        readFileSync(config, "utf8").replace(
          /^avatar:.*$/m,
          'avatar: "https://user:' + secret + '@example.com/a.png"',
        ),
      );
      expect(damaged.toString()).toContain(secret);
      writeFileSync(config, damaged);
      s.setScenario({ replies });
      await until(() => posts.some((post) => post["text"]?.includes("Result after damage")));
      expect(posts.find((post) => post["text"]?.includes("Result after damage"))).toMatchObject({
        username: "Max",
        icon_url: builtinIcon("max"),
      });
      expect(JSON.stringify(posts)).not.toContain(secret);
      expect(readFileSync(config)).toEqual(damaged);
    },
  );

  slackTest(
    "Slack channel controls are private, durable and owner-only",
    async ({
      s,
      start,
      stop,
      slash,
      slashAcks,
      emit,
      acks,
      until,
      ephemeral,
      posts,
      setChannelInfo,
      pauseChannelList,
      ackTimes,
    }) => {
      const binding = () => {
        const db = new Database(join(s.home, "slack.db"), { readonly: true });
        try {
          db.run("PRAGMA busy_timeout=3000");
          return db.query("SELECT target,share,revision FROM bindings WHERE channel='C11'").get();
        } finally {
          db.close();
        }
      };
      await start();
      const hint = { text: "<@UBOT> hello", ts: "810.1" };
      emit({ ...hint, type: "app_mention" });
      emit(hint);
      await until(() => ephemeral.length === 1);
      expect(ephemeral[0]?.["user"]).toBe("U1");
      expect(ephemeral[0]?.["text"]).toContain("connect alex and share replies");
      expectPlain(ephemeral[0]);
      await stop();
      await start();
      emit(hint);
      setChannelInfo({ is_member: true, is_ext_shared: true });
      const shared = emit({ ...hint, ts: "810.2" });
      await until(() => acks.filter((ack) => ack === shared).length > 0);
      await Bun.sleep(100);
      expect(ephemeral).toHaveLength(1);
      setChannelInfo({ is_member: true });
      const bind = { text: "<@UBOT> bind", ts: "810.3" };
      emit({ ...bind, type: "app_mention" });
      emit(bind);
      await until(() => ephemeral.some((post) => post["text"]?.includes("Everyone in C11")));
      const first = binding();
      expect(first).toMatchObject({ target: "alex", share: 1 });
      emit({ text: "<@UBOT> bind status", ts: "810.4" });
      await until(() =>
        ephemeral.some((post) => post["text"]?.includes("Bound C11 to alex (status only)")),
      );
      expect(binding()).toMatchObject({ target: "alex", share: 0 });
      expect(binding()).not.toEqual(first);
      const view = slash("/tomo", "whats-going-on");
      const wrongDm = slash("/tomo", "unbind C11", { channel_id: "D22" });
      await until(() => slashAcks.has(view) && slashAcks.has(wrongDm));
      expect(slashAcks.get(view)).toMatchObject({
        response_type: "ephemeral",
        text: expect.stringContaining("Project:"),
      });
      expect(slashAcks.get(wrongDm)?.["text"]).toContain("direct message with GetTomo");
      expect(binding()).toMatchObject({ share: 0 });
      emit({ text: "<@UBOT> unbind", ts: "810.5" });
      await until(() => binding() === null);
      const native = slash("/tomo", "bind");
      await until(() => slashAcks.has(native));
      expect(slashAcks.get(native)).toMatchObject({ response_type: "ephemeral" });
      expect(binding()).toMatchObject({ target: "alex", share: 1 });
      emit({ channel: "D11", text: "channels", ts: "810.6" });
      await until(() =>
        posts.some(
          (post) =>
            post["channel"] === "D11" && post["text"]?.includes("#engineering (C11) -&gt; alex"),
        ),
      );
      emit({ channel: "D11", text: "unbind <#C11|engineering>", ts: "810.7" });
      await until(() => binding() === null);
      emit({ channel: "D11", text: "bind #engineering max status", ts: "810.8" });
      await until(() => binding() !== null);
      expect(binding()).toMatchObject({ target: "max", share: 0 });
      expect(s.json(["tasks"])).toHaveLength(0);
      expect(posts.every((post) => post["channel"] === "D11")).toBe(true);
      emit({ text: "<@UBOT> bind the event listener to the button", ts: "810.9" });
      await until(() => s.json(["tasks"]).length === 1);
      expect(s.json(["task", "1"]).task.prompt).toBe("bind the event listener to the button");
      await until(() => s.json(["task", "1"]).task.status === "completed");
      const beforeReply = ephemeral.length;
      emit({ ts: "810.10", thread_ts: "810.9", text: "<@UBOT> channels" });
      await until(() => s.json(["tasks"]).length === 2);
      expect(s.json(["task", "2"]).task).toMatchObject({ prompt: "channels", parentId: 1 });
      expect(
        ephemeral.slice(beforeReply).some((post) => post["text"]?.startsWith("Channels")),
      ).toBe(false);
      // A root-valued thread_ts is still a threaded event, so it cannot bind a channel.
      const original = binding();
      const sameStampThread = emit({ ts: "810.11", thread_ts: "810.11", text: "<@UBOT> unbind" });
      await until(() => acks.includes(sameStampThread));
      expect(binding()).toEqual(original);

      const friend = join(s.home, "friends", "max", "friend.yaml");
      const savedFriend = readFileSync(friend);
      writeFileSync(friend, "broken: [");
      try {
        emit({ ts: "810.12", text: "<@UBOT> bind share" });
        await until(() =>
          ephemeral.some((post) => /Friend max is unreadable/i.test(post["text"] ?? "")),
        );
        expect(binding()).toEqual(original);
      } finally {
        writeFileSync(friend, savedFriend);
      }
      const maxFolder = join(s.home, "friends", "max");
      const removedFolder = join(s.dir, "removed-max");
      renameSync(maxFolder, removedFolder);
      try {
        const toggle = slash("/tomo", "bind share");
        await until(() => slashAcks.has(toggle));
        expect(slashAcks.get(toggle)?.["text"]).toContain("No teammate or team named");
        expect(binding()).toEqual(original);
      } finally {
        renameSync(removedFolder, maxFolder);
      }

      const db = new Database(join(s.home, "slack.db"));
      try {
        db.run("PRAGMA busy_timeout=3000");
        db.run("UPDATE bindings SET target='PRIVATE CORRUPT TARGET' WHERE channel='C11'");
        const list = slash("/tomo", "channels");
        await until(() => slashAcks.has(list));
        expect(slashAcks.get(list)?.["text"]).toContain(
          "#engineering (C11) · unreadable binding (repair slack.db locally)",
        );
        expect(slashAcks.get(list)?.["text"]).not.toContain("PRIVATE CORRUPT TARGET");
        db.run("UPDATE bindings SET target='max' WHERE channel='C11'");
      } finally {
        db.close();
      }

      const gate = pauseChannelList();
      const offset = ephemeral.length;
      emit({ ts: "810.13", text: "<@UBOT> bind" });
      try {
        await gate.reached;
        const sent = performance.now();
        const queued = slash("/tomo", "unbind");
        await until(() => acks.includes(queued));
        expect(slashAcks.get(queued) ?? {}).toEqual({});
        expect(ackTimes.get(queued)! - sent).toBeLessThan(3000);
        expect(binding()).toEqual(original);
      } finally {
        gate.release();
      }
      await until(() => ephemeral.slice(offset).some((post) => post["text"] === "Unbound C11."));
      expect(binding()).toBeNull();
    },
  );

  slackTest(
    "Slack controls wait for cold DM verification and render the bot mention",
    async ({
      start,
      stop,
      delayDmOpen,
      emit,
      slash,
      acks,
      ackTimes,
      slashAcks,
      posts,
      ephemeral,
      until,
    }) => {
      delayDmOpen(2200);
      await start();
      emit({ channel: "D11", ts: "811.1", text: "bind #engineering" });
      await until(() => posts.length === 1);
      expect(posts[0]?.["channel"]).toBe("D11");
      expect(posts[0]?.["text"]).toContain("Send <@UBOT> bind status");
      expect(posts[0]?.["text"]).not.toContain("&lt;@UBOT&gt;");
      expect(ephemeral).toHaveLength(0);

      await stop();
      await start();
      const sent = performance.now();
      const id = slash("/tomo", "bind #engineering", { channel_id: "D11" });
      await until(() => acks.includes(id));
      expect(ackTimes.get(id)! - sent).toBeLessThan(3000);
      expect(slashAcks.get(id) ?? {}).toEqual({});
      await until(() => posts.length === 2);
      expect(posts[1]?.["channel"]).toBe("D11");
      expect(posts[1]?.["text"]).toContain("Send <@UBOT> bind status");
      expect(posts[1]?.["text"]).not.toContain("&lt;@UBOT&gt;");

      emit({ ts: "811.2", text: "<@UBOT> channels" });
      await until(() => ephemeral.length === 1);
      expect(ephemeral[0]?.["user"]).toBe("U1");
      expect(ephemeral[0]?.["text"]).toContain("#engineering (C11) -&gt; alex");
      expect(posts).toHaveLength(2);
    },
  );

  slackTest(
    "Slack mode toggles preserve concurrent CLI rebinds and removals",
    async ({ s, start, command, emit, pauseChannelList, ephemeral, until }) => {
      await start();
      for (const [index, change] of [
        ["bind", "C11", "alex"],
        ["unbind", "C11"],
      ].entries()) {
        await command("slack", "bind", "C11", "max");
        const gate = pauseChannelList();
        const replies = ephemeral.length;
        emit({ ts: "812." + (index + 1), text: "<@UBOT> bind share" });
        try {
          await gate.reached;
          await command("slack", ...change);
        } finally {
          gate.release();
        }
        await until(() => ephemeral.length > replies);
        expect(ephemeral[replies]?.["text"]).toBe("Channel binding changed. Try again.");
        expect(s.json(["slack", "status"]).bindings).toEqual(
          index === 0 ? [{ channel: "C11", target: "alex", share: 0 }] : [],
        );
      }
    },
  );

  slackTest(
    "Slack reserves standalone pairing codes and delivers ordinary DMs and threaded replies",
    async ({ s, start, emit, acks, posts, until }) => {
      await start();
      const root = "100.001";
      const top = emit({ channel: "D11", ts: root, text: "pair values" });
      await until(() => acks.includes(top) && posts.some((post) => settled(post, 1)));
      const reserved = emit({ channel: "D11", ts: "100.002", text: "pair A2B3C4" });
      const reply = emit({
        channel: "D11",
        ts: "100.003",
        thread_ts: root,
        text: "pair A2B3C4",
      });
      await until(() => acks.includes(reply) && posts.some((post) => settled(post, 2)));
      expect(acks).not.toContain(reserved);
      expect(s.json(["task", "1"]).task.prompt).toBe("pair values");
      expect(s.json(["task", "2"]).task).toMatchObject({ prompt: "pair A2B3C4", parentId: 1 });
      expect(s.state().messages).toHaveLength(2);
      expect(new Set(s.state().messages.map(({ agent_id }) => agent_id)).size).toBe(1);
    },
  );

  slackTest(
    "Slack native slash commands enforce ownership and private channel replies",
    async ({
      s,
      start,
      slash,
      slashAcks,
      command,
      until,
      ephemeral,
      acked,
      posts,
      setChannelInfo,
    }) => {
      const path = join(s.home, "commands.yaml");
      writeFileSync(
        path,
        "tasks: {enabled: false}\nreview: {description: Review, target: max, prompt: 'Check $ARGUMENTS'}\n",
        { mode: 0o600 },
      );
      await start();
      const unauthorized = slash("/team", "", { user_id: "U2" });
      const disabled = slash("/tasks");
      const unbound = slash("/tomo", "review refused");
      await until(acked);
      expect(slashAcks.get(unauthorized) ?? {}).toEqual({});
      expect(slashAcks.get(disabled)?.["text"]).toBe("Command /tasks is disabled.");
      expect(slashAcks.get(unbound)?.["text"]).toContain("Bind this channel first");
      expect(s.state().messages).toHaveLength(0);
      await command("slack", "bind", "C11", "alex");
      const view = slash("/team");
      slash("/tomo", "review $& $$");
      await until(
        () => !!slashAcks.get(view) && ephemeral.some((p) => p["text"]?.includes("Private result")),
      );
      expect(slashAcks.get(view)).toMatchObject({ response_type: "ephemeral" });
      expectPlain(slashAcks.get(view));
      expect(
        ephemeral.find((p) => p["text"]?.includes("Private result &lt;!here&gt;")),
      ).toMatchObject({
        username: "Max",
        icon_url: builtinIcon("max"),
      });
      expect(s.json(["task", "1"]).task).toMatchObject({ target: "max", prompt: "Check $& $$" });
      expect(posts).toHaveLength(0);
      await command("slack", "bind", "C11", "alex", "--share-results");
      const shared = slash("/team");
      await until(() => !!slashAcks.get(shared));
      expect(slashAcks.get(shared)?.["response_type"]).toBe("in_channel");
      for (const info of [
        { is_member: false },
        { is_member: true, is_ext_shared: true },
        { is_member: true, is_shared: true },
        { is_member: true, is_archived: true },
      ]) {
        setChannelInfo(info);
        const refused = slash("/daily-review");
        await until(() => slashAcks.has(refused));
        expect(slashAcks.get(refused)).toEqual({
          response_type: "ephemeral",
          text: "This channel is no longer private to the workspace.",
        });
      }
      setChannelInfo({ is_member: true });
      writeFileSync(path, "tasks: {enabled: false, enabled: true}\n");
      const corrupt = slash("/team");
      await until(() => !!slashAcks.get(corrupt));
      expect(slashAcks.get(corrupt)?.["text"]).toBe("Unreadable commands.yaml. Repair it locally.");
    },
  );

  slackTest(
    "Slack native prompt DMs edit their first message and accept a threaded follow-up",
    async ({ s, start, slash, emit, initialPosts, edits, posts, until, acks }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: 'Check $ARGUMENTS'}\n",
        { mode: 0o600 },
      );
      s.setScenario({
        faults: { await: "timeout" },
        replies: [{ match: "", text: "Native result" }],
      });
      await start();
      slash("/tomo", "review native", { channel_id: "D11" });
      await until(() => initialPosts.some((p) => p["text"]?.includes("is looking into this")));
      expect(initialPosts[0]?.["thread_ts"]).toBeUndefined();
      s.setScenario({});
      await until(() => edits.some((e) => e["text"]?.includes("Native result")));
      expect(posts).toHaveLength(1);
      expect(edits.at(-1)).toMatchObject({ channel: "D11", ts: "900.1" });
      emit({ channel: "D11", ts: "901.1", thread_ts: "900.1", text: "continue native" });
      await until(() => posts.some((p) => settled(p, 2)));
      expect(s.json(["task", "2"]).task.parentId).toBe(1);
      expect(s.json(["task", "1"]).task.prompt).toBe("Check native");
      expect(s.json(["task", "2"]).task.prompt).toBe("continue native");
      expect(new Set(s.state().messages.map((m) => m.agent_id)).size).toBe(1);
      emit({ channel: "D11", ts: "901.2", thread_ts: "900.1", text: "/resume #2 literal" });
      await until(() => posts.some((p) => settled(p, 3)));
      expect(s.json(["task", "3"]).task).toMatchObject({
        parentId: 2,
        prompt: "/resume #2 literal",
      });
      expect(s.state().messages[2]?.agent_id).toBe(s.state().messages[0]?.agent_id);
      const unrelated = emit({
        channel: "D11",
        ts: "901.3",
        thread_ts: "888.8",
        text: "/tomo review unrelated",
      });
      await until(() => acks.includes(unrelated));
      const saved = new Database(join(s.home, "slack.db"), { readonly: true });
      try {
        expect(saved.query("SELECT id FROM messages WHERE stamp='901.3'").get()).toBeNull();
      } finally {
        saved.close();
      }
      expect(s.state().messages).toHaveLength(3);
    },
  );

  slackTest(
    "Slack accepts native views privately in human DMs and ACKs before slow channel checks",
    async ({
      s,
      command,
      start,
      slash,
      slashAcks,
      ackTimes,
      infoRequests,
      delayInfoOnce,
      until,
      posts,
    }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: Check}\n",
        { mode: 0o600 },
      );
      await command("slack", "bind", "C11", "alex");
      await start();
      const initialChecks = infoRequests();
      const humanView = slash("/team", "", { channel_id: "D22" });
      const botView = slash("/team", "", { channel_id: "D11" });
      const channelView = slash("/team");
      const refused = slash("/tomo", "review", { channel_id: "D22" });
      await until(() =>
        [humanView, botView, channelView, refused].every((id) => slashAcks.has(id)),
      );
      for (const id of [humanView, botView, channelView])
        expect(slashAcks.get(id)).toMatchObject({
          response_type: "ephemeral",
          text: expect.stringContaining("Alex"),
        });
      expect(slashAcks.get(refused)).toEqual({
        response_type: "ephemeral",
        text: "Run this command in your direct message with GetTomo or a bound channel.",
      });
      expect(infoRequests()).toBe(initialChecks);
      expect(s.state().messages).toHaveLength(0);
      await command("slack", "bind", "C11", "alex", "--share-results");
      delayInfoOnce(3250);
      const started = performance.now();
      const delayed = slash("/team");
      await until(() => ackTimes.has(delayed));
      expect(ackTimes.get(delayed)! - started).toBeLessThan(2000);
      expect(slashAcks.get(delayed) ?? {}).toEqual({});
      expect(posts).toHaveLength(0);
      await until(() => posts.some((p) => p["channel"] === "C11" && p["text"]?.includes("Alex")));
    },
  );

  slackTest(
    "Slack persists native prompt triggers across sharing changes and rejects empty expansions",
    async ({
      s,
      spawn,
      command,
      start,
      stop,
      slash,
      slashAcks,
      ackTimes,
      ephemeral,
      posts,
      until,
      emit,
    }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: Check}\nempty: {description: Input, target: max, prompt: '$ARGUMENTS'}\n",
        { mode: 0o600 },
      );
      await command("slack", "bind", "C11", "alex");
      await start();
      const missing = slash("/tomo", "empty", { channel_id: "D11" });
      emit({ channel: "D11", ts: "200.1", text: "/empty" });
      await until(
        () =>
          slashAcks.has(missing) &&
          posts.some((p) => p["text"] === "Provide arguments for /empty."),
      );
      expect(slashAcks.get(missing)?.["text"]).toBe("Provide arguments for /empty.");
      expect(s.state().messages).toHaveLength(0);
      expect(await spawn("slack", "setup", "--yes").exited).toBe(0);
      expect((await command("slack", "status")).damaged).toBe(0);
      posts.length = 0;
      slash("/tomo", "review", { trigger_id: "original.1" });
      await until(() => ephemeral.some((p) => p["text"]?.includes("Private result")));
      expect(posts).toHaveLength(0);
      const db = new Database(join(s.home, "slack.db"), { readonly: true });
      try {
        const before = db
          .query("SELECT revision,state FROM messages WHERE stamp LIKE 'native:%'")
          .get();
        expect(before).toMatchObject({ state: "done" });
        await stop();
        await command("slack", "bind", "C11", "alex", "--share-results");
        await start();
        const replay = slash("/tomo", "review", { trigger_id: "original.1" });
        await until(() => ackTimes.has(replay));
        expect(
          db.query("SELECT revision,state FROM messages WHERE stamp LIKE 'native:%'").all(),
        ).toEqual([before]);
        expect(
          db.query("SELECT revision FROM bindings WHERE channel='C11'").get(),
        ).not.toMatchObject({ revision: (before as { revision: string }).revision });
        expect(posts).toHaveLength(0);
        expect(s.state().messages).toHaveLength(1);
      } finally {
        db.close();
      }
    },
  );

  slackTest(
    "Slack rejects forged prompt labels and distinguishes compact targets, URLs, and slash syntax",
    async ({ s, command, emit, start, posts, until }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: 'Check $ARGUMENTS'}\n",
        { mode: 0o600 },
      );
      const db = new Database(join(s.home, "slack.db"));
      try {
        const pairing = db.query<{ id: string }, []>("SELECT id FROM pairing").get()!.id;
        for (const [stamp, label] of [
          ["190.1", "slash-prompt:tasks"],
          ["native:forged", "native-prompt:tomo"],
          ["190.3", "slash-prompt:unconfigured"],
        ]) {
          db.run(
            `INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,command)
          VALUES(?,'D11',?,?,'max',?,'preserve original prompt',?)`,
            [pairing, stamp!, stamp!, pairing, label!],
          );
        }
        await command("slack", "suggestions", "on");
        await start();
        emit({ channel: "D11", ts: "200.1", text: "tomo review this please" });
        await until(() => posts.some((p) => p["text"]?.includes("No work started.")));
        expect(s.state().messages).toHaveLength(0);
        expect(
          db
            .query(
              "SELECT state,prompt FROM messages WHERE stamp IN ('190.1','native:forged','190.3')",
            )
            .all(),
        ).toEqual(
          Array.from({ length: 3 }, () => ({
            state: "damaged",
            prompt: "preserve original prompt",
          })),
        );
        emit({ channel: "D11", ts: "200.2", text: "/tomo review this please" });
        await until(() => posts.some((p) => settled(p, 1)));
        await command("slack", "suggestions", "off");
        emit({ channel: "D11", ts: "200.3", text: "max:check" });
        emit({ channel: "D11", ts: "200.4", text: "https://example.org/a" });
        await until(() => posts.some((p) => settled(p, 3)));
        expect(s.json(["task", "1"]).task).toMatchObject({
          target: "max",
          prompt: "Check this please",
        });
        expect(s.json(["task", "2"]).task).toMatchObject({ target: "max", prompt: "check" });
        expect(s.json(["task", "3"]).task).toMatchObject({
          target: "alex",
          prompt: "https://example.org/a",
        });
      } finally {
        db.close();
      }
    },
  );

  slackTest(
    "Slack text slash replies remain private across replay and reject damaged bindings",
    async ({ s, start, stop, emit, command, ephemeral, posts, until, acks }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: 'Check $ARGUMENTS'}\n",
        { mode: 0o600 },
      );
      await command("slack", "bind", "C11", "alex");
      const faults = { await: "timeout" };
      const replies = [{ match: "", text: "Private result <!here>" }];
      s.setScenario({ faults, replies });
      await start();
      emit({ text: "<@UBOT> /team", ts: "200.1" });
      emit({ text: "<@UBOT> /review private", ts: "200.2" });
      await until(() => ephemeral.some((p) => p["text"]?.includes("running")));
      const agent = s.state().agents[0]!.id;
      s.setScenario({ replies, sessions: [{ id: agent, status: "idle" }] });
      await until(() => ephemeral.some((p) => p["text"]?.includes("Private result")));
      expect(ephemeral.find((p) => p["thread_ts"] === "200.1")?.["text"]).toContain("Alex");
      expect(ephemeral.every((p) => p["user"] === "U1")).toBe(true);
      expect(posts).toHaveLength(0);
      await stop();
      await command("slack", "bind", "C11", "alex", "--share-results");
      await start();
      emit({ text: "<@UBOT> /review private", ts: "200.2" });
      emit({ text: "<@UBOT> /team", ts: "200.3" });
      await until(() => posts.some((p) => p["thread_ts"] === "200.3"));
      expect(posts).toHaveLength(1);
      expect(posts[0]?.["text"]).not.toContain("Private result");
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.run("UPDATE bindings SET target='broken!' WHERE channel='C11'");
        const id = emit({ text: "<@UBOT> /review forbidden", ts: "200.4" });
        await until(() => acks.includes(id));
        expect(db.query("SELECT 1 FROM messages WHERE stamp='200.4'").get()).toBeNull();
        expect(s.state().messages).toHaveLength(1);
        expect(s.json(["task", "1"]).task.prompt).toBe("Check private");
      } finally {
        db.close();
      }
    },
  );

  slackTest(
    "Slack ACKs only persisted text, preserves damaged rows, and wakes for a DM view",
    async ({ s, start, stop, emit, slash, acks, until, posts, postTimes }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: Check}\n",
        { mode: 0o600 },
      );
      const db = new Database(join(s.home, "slack.db"));
      try {
        db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON messages
        WHEN new.stamp='200.1' OR new.stamp LIKE 'native:%' BEGIN SELECT RAISE(ABORT, 'test write refusal'); END`);
        await start();
        const nativeFailed = slash("/tomo", "review", { channel_id: "D11" });
        const failed = emit({ channel: "D11", ts: "200.1", text: "/team" });
        await Bun.sleep(150);
        expect(acks).not.toContain(failed);
        expect(acks).not.toContain(nativeFailed);
        expect(db.query("SELECT 1 FROM messages WHERE stamp LIKE 'native:%'").get()).toBeNull();
        expect(db.query("SELECT 1 FROM messages WHERE stamp='200.1'").get()).toBeNull();
        await stop();
        db.exec("DROP TRIGGER fail_insert");
        const p = db.query<{ id: string }, []>("SELECT id FROM pairing").get()!;
        db.run(
          `INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,command)
        VALUES(?,'D11','199.1','199.1','max',?,'saved private prompt','chat-info')`,
          [p.id, p.id],
        );
        db.run("UPDATE pairing SET dm='Bad!'");
        await start();
        const badDM = emit({ channel: "D11", ts: "200.2", text: "do not route" });
        await until(() => acks.includes(badDM));
        expect(db.query("SELECT 1 FROM messages WHERE stamp='200.2'").get()).toBeNull();
        db.run("UPDATE pairing SET dm='alex'");
        const started = performance.now();
        const retry = emit({ channel: "D11", ts: "200.1", text: "/team" });
        for (const ts of ["200.3", "200.4", "200.5"]) emit({ channel: "D11", ts, text: "/team" });
        await until(() => acks.includes(retry) && posts.length === 4);
        expect(posts[0]?.["text"]).toContain("Alex");
        expect(postTimes.at(-1)! - started).toBeLessThan(200);
        await stop();
        expect(db.query("SELECT state,prompt FROM messages WHERE stamp='199.1'").get()).toEqual({
          state: "damaged",
          prompt: "saved private prompt",
        });
        expect(s.state().messages).toHaveLength(0);
      } finally {
        db.close();
      }
    },
  );

  slackTest(
    "Slack native grouped prompts report rejected work as blocked",
    async ({ s, command, start, slash, ephemeral, posts, until }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: '@engineering', prompt: 'Check $ARGUMENTS'}\n",
        { mode: 0o600 },
      );
      s.setScenario({
        rejectWorkers: ["max"],
        replies: [
          {
            match: "## Group @engineering",
            text: "PRIVATE PLAN\n" + assignmentPlan([{ member: "max", instructions: "review" }]),
          },
        ],
      });
      await command("slack", "bind", "C11", "alex");
      await start();
      slash("/tomo", "review");
      await until(() => ephemeral.some((post) => post["text"]?.includes("blocked")));
      const settledReply = ephemeral.find((post) => post["text"]?.includes("blocked"));
      expect(settledReply?.["text"]).not.toMatch(/completed|PRIVATE PLAN|friends-assignments/);
      slash("/tomo", "review", { channel_id: "D11" });
      await until(() => posts.some((p) => p["text"]?.includes("(blocked)")));
      expect(posts.find((p) => p["text"]?.includes("(blocked)"))?.["text"]).not.toMatch(
        /completed|PRIVATE PLAN|friends-assignments/,
      );
    },
  );

  slackTest(
    "Slack edits a DM status into the answer on the same message",
    async ({ s, start, emit, initialPosts, posts, edits, until }) => {
      const replies = [
        { match: "", text: "Private result <!here>\n" + "x".repeat(3800) + "\nFinal line" },
      ];
      s.setScenario({
        faults: { await: "timeout" },
        replies,
      });
      await start();
      emit({ channel: "D11", text: "@MAX: check" });
      await until(() => initialPosts.some((p) => p["text"]?.includes("is looking into this")));
      expect(initialPosts[0]).toMatchObject({ username: "Max", icon_url: builtinIcon("max") });
      s.setScenario({ replies });
      await until(() => posts.some((post) => settled(post, 1)));
      expect(posts).toHaveLength(2);
      const finalEdit = edits.find((edit) => edit["text"]?.includes("Private result"));
      expect(finalEdit).toMatchObject({ channel: "D11", ts: "900.1" });
      expectPlain(finalEdit);
      expect(posts[0]?.["text"]).toContain("Private result &lt;!here&gt;");
      expect(posts[1]).toMatchObject({
        channel: "D11",
        thread_ts: "100.001",
        username: "Max",
        icon_url: builtinIcon("max"),
      });
      expect(posts[1]?.["text"]).toContain("Final line");
      expect(posts[1]?.["text"]).not.toContain("Status-only channel");
    },
  );

  slackTest(
    "Slack posts an authored DM answer when editing the initial status fails",
    async ({ s, start, emit, posts, edits, failUpdates, until }) => {
      const replies = [{ match: "", text: "Edit fallback answer" }];
      s.setScenario({ replies, faults: { await: "timeout" } });
      await start();
      emit({ channel: "D11", text: "max: investigate" });
      await until(() => posts.some((post) => post["text"]?.includes("is looking into this")));
      failUpdates(1);
      s.setScenario({ replies });
      await until(() => posts.some((post) => settled(post, 1)));
      const answer = posts.find((post) => settled(post, 1));
      expect(answer).toMatchObject({
        channel: "D11",
        thread_ts: "100.001",
        username: "Max",
        icon_url: builtinIcon("max"),
        text: "Edit fallback answer\n\nMax · task #1, reply to continue",
      });
      expect(edits.find((edit) => edit["text"] === answer?.["text"])).toMatchObject({
        ts: "900.1",
      });
      expectPlain(edits.find((edit) => edit["text"] === answer?.["text"]));
      expect(posts[0]?.["text"]).toContain("is looking into this");
    },
  );

  slackTest(
    "Slack keeps failed and uncertain replies plain across DM, channel and custom commands",
    async ({ s, start, command, emit, slash, posts, ephemeral, until }) => {
      writeFileSync(
        join(s.home, "commands.yaml"),
        "review: {description: Review, target: max, prompt: Check}\n",
        { mode: 0o600 },
      );
      await command("slack", "bind", "C11", "max", "--share-results");
      await start();
      const surfaces = [
        { channel: "D11", text: "max: investigate" },
        { channel: "C11", text: "<@UBOT> investigate" },
        { channel: "C11", text: "<@UBOT> /review" },
      ];
      let id = 0;
      for (const fault of ["rejected", "uncertain-before"] as const) {
        s.setScenario({ faults: { start: fault } });
        const status = fault === "rejected" ? "failed" : "uncertain";
        for (const surface of surfaces) {
          const ts = "821." + ++id;
          emit({ ...surface, ts });
          const reply = () => posts.find((post) => post["thread_ts"] === ts);
          await until(() => !!reply());
          expectPlain(reply());
          expect(s.json(["task", String(id)]).task.status).toBe(status);
        }
        for (const channel_id of ["D11", "C11"]) {
          id++;
          const offset = posts.length;
          slash("/tomo", "review", { channel_id });
          const reply = () => posts.slice(offset).find((post) => post["channel"] === channel_id);
          await until(() => !!reply());
          expectPlain(reply());
          expect(s.json(["task", String(id)]).task.status).toBe(status);
        }
      }
      await command("slack", "bind", "C11", "max");
      for (const native of [true, false]) {
        const task = ++id;
        if (native) slash("/tomo", "review");
        else emit({ text: "<@UBOT> /review", ts: "822.1" });
        const reply = () =>
          ephemeral.find((post) => post["text"]?.includes("#" + task + " blocked"));
        await until(() => !!reply());
        expectPlain(reply());
        expect(s.json(["task", String(task)]).task.status).toBe("uncertain");
      }
      expect(s.state().messages).toHaveLength(0);
    },
  );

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

  for (const changed of [false, true])
    slackTest(
      "Slack resumes a closed leader after a worker pause only for the original reply · changed=" +
        changed,
      async ({ start, stop, emit, s, until, posts, edits, slackMessage }) => {
        const plan = assignmentPlan([{ member: "max", instructions: "inspect" }]);
        const replies = [
          { match: "## Group @engineering", text: plan },
          { match: "## Assignment from alex", text: "PRIVATE-WORKER-RESULT" },
          { match: "## Final report", text: "Verified final report." },
        ];
        s.setScenario({ replies, faults: { awaitWorker: "permission" } });
        await start();
        emit({ channel: "D11", text: "@engineering: review" });
        await until(() => slackMessage("100.001")?.state === "attention");
        await stop();
        const lead = s.json(["task", "1"]).task;
        expect(s.state().messages).toHaveLength(2);
        s.setScenario({
          replies,
          sessions: [
            {
              id: lead.agentId,
              status: "closed",
              lastMessage: changed ? "A different plan" : plan,
            },
          ],
        });
        await start();
        await until(() => ["done", "blocked"].includes(slackMessage("100.001")?.state ?? ""));
        expect(slackMessage("100.001")?.state).toBe(changed ? "blocked" : "done");
        await until(() =>
          posts.some((p) => p["text"]?.includes(changed ? "(blocked)" : "Verified final report.")),
        );
        const finals = posts.filter((p) => p["text"]?.includes("Verified final report."));
        expect(finals).toHaveLength(changed ? 0 : 1);
        if (!changed) expect(finals[0]?.["thread_ts"]).toBe("100.001");
        expect(JSON.stringify([posts, edits])).not.toContain("PRIVATE-WORKER-RESULT");
        expect(s.state().messages).toHaveLength(changed ? 2 : 3);
        expect(s.json(["task", "2"]).receipt.attempts).toBe(1);
        expect(s.json(["task", "3"]).task.kind).toBe("synthesis");
      },
    );

  slackTest(
    "Slack explains a PR review approval without exposing arguments or trusting the agent description",
    async ({ s, start, command, cards, until, answers, click, acked, modals }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const request = {
        id: "list",
        kind: "tool",
        name: "CodexBash",
        description: "secret instructions",
        input: {
          cwd: "/private/checkout",
          command:
            "/bin/zsh -lc 'rtk proxy gh pr list -R private/project --state open --limit 1000 --json number,title,mergeable,reviewDecision,statusCheckRollup'",
        },
      };
      s.setScenario({ sessions: [{ id: task.agentId, permission: true, request }] });
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      const card = cards()[0]!;
      for (const content of [card["text"], card["blocks"]]) {
        expect(content).toContain("List open GitHub PRs");
        expect(content).toContain("CI");
        expect(content).toContain("mergeability");
        expect(content).toContain("No merge requested");
        expect(content).toContain("Task #" + task.id);
      }
      expect(JSON.stringify(card)).not.toMatch(/private|secret|statusCheckRollup/);
      expect(card["blocks"]).toContain("Details");
      click(card, "details", { user: { id: "U2" } });
      click(card, "details", { trigger_id: "owner.trigger" });
      await until(() => acked() && modals.length > 0);
      expect(modals).toHaveLength(1);
      expect(modals[0]?.trigger).toBe("owner.trigger");
      expect(modals[0]?.view).toContain("List open GitHub PRs");
      expect(modals[0]?.view).toContain("local privileges");
      expect(modals[0]?.view).not.toMatch(/private|secret|statusCheckRollup/);
      expect(answers()).toEqual([]);
      click(card, "allow");
      await until(() => answers().length === 1);
      expect(answers()).toEqual([{ request: "list", decision: "allow" }]);
      click(card, "details");
      await until(acked);
      expect(modals).toHaveLength(1);
    },
  );

  slackTest(
    "PR approval previews distinguish a diff from a compound command with the same prefix",
    async ({ s, start, command, cards, until }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const diff = "gh pr diff 42 --repo private/project";
      const request = (id: string, line: string) =>
        s.setScenario({
          sessions: [
            {
              id: task.agentId,
              permission: true,
              request: { id, kind: "tool", name: "Bash", input: { command: line } },
            },
          ],
        });
      request("diff", diff);
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      expect(cards()[0]?.["blocks"]).toContain("Read a GitHub PR diff");
      request("compound", diff + " && gh pr merge 42");
      await until(() => cards().length === 2);
      expect(cards()[1]?.["blocks"]).toContain("Check the exact operation in Paseo");
      expect(JSON.stringify(cards()[1])).not.toMatch(/No merge requested|Read query|gh pr merge/);
      expect(JSON.stringify(cards())).not.toContain("private/project");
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
      expectPlain(card);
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
      expectPlain(edits[0]);
      expect(s.state().messages).toHaveLength(1);
    },
  );

  slackTest(
    "Slack views retain blockers during a failed scan and show fresh status after recovery",
    async ({ s, start, command, cards, answers, until, click, acked, slash, slashAcks }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const sessions = [
        {
          id: task.agentId,
          permission: true,
          request: { kind: "tool", name: "Read", id: "pending" },
        },
      ];
      const viewStatus = async (status: string) => {
        const view = slash("/tomo", "whats-going-on");
        await until(() => slashAcks.has(view));
        expect(slashAcks.get(view)).toMatchObject({
          response_type: "ephemeral",
          text: expect.stringContaining(" · " + status),
        });
      };
      s.setScenario({ sessions });
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);

      s.setScenario({ sessions, faults: { inspect: "unavailable" } });
      await until(() => s.json(["bridge", "status"]).problem !== null);
      click(cards()[0]!, "allow");
      await until(acked);
      await viewStatus("permission");
      expect(answers()).toEqual([]);

      s.setScenario({ sessions });
      await until(() => answers().length === 1);
      expect(answers()).toEqual([{ request: "pending", decision: "allow" }]);
      s.setScenario({ sessions: [{ id: task.agentId, status: "idle" }] });
      await viewStatus("idle");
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
    "parallel Slack permissions stay on one card and follow the selected request across reorder and restart",
    async ({ s, start, stop, command, cards, click, acked, edits, until, answers }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const cwd = "/private/checkout";
      const tool = (id: string, line: string) => ({
        kind: "tool",
        name: "CodexBash",
        id,
        input: { command: line, cwd },
      });
      const first = tool("a", "gh pr list");
      const second = tool("b", "gh pr diff 42");
      const third = tool("c", "gh pr checks 42");
      const pending = (...requests: (typeof first)[]) =>
        s.setScenario({ sessions: [{ id: task.agentId, permission: true, requests }] });
      pending(first, second, third);
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length > 0);
      const original = cards()[0]!;
      expect(original["blocks"]).toContain("3 pending");
      expect(original["blocks"]).toContain("List open GitHub PRs");
      expect(original["blocks"]).not.toContain("PR diff");
      await stop();
      pending(second, third, first);
      await start();
      await until(() => s.json(["bridge", "status"]).lastScan != null);
      click(original, "allow");
      click(original, "deny");
      await until(() => acked() && edits.some((e) => e["blocks"]?.includes("PR diff")));
      expect(answers()).toEqual([{ request: "a", decision: "allow" }]);
      const next = edits.at(-1)!;
      expect(next["blocks"]).toContain("2 pending");
      click(original, "allow");
      click(next, "deny");
      await until(() => acked() && edits.some((e) => e["blocks"]?.includes("CI results")));
      const last = edits.at(-1)!;
      expect(last["ts"]).toBe(next["ts"]);
      expect(last["blocks"]).toContain("1 pending");
      click(last, "allow");
      await until(() => acked() && edits.at(-1)?.["blocks"] === "[]");
      expect(answers()).toEqual([
        { request: "a", decision: "allow" },
        { request: "b", decision: "deny" },
        { request: "c", decision: "allow" },
      ]);
      expect(cards()).toHaveLength(1);
      expect(JSON.stringify([original, edits])).not.toContain("/private/checkout");
    },
  );

  slackTest(
    "a failed Slack edit between permissions offers a refresh without repeating the decision",
    async ({ s, start, command, cards, click, edits, until, answers, failUpdates }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const requests = ["one", "two"].map((id) => ({ kind: "tool", name: "Read", id }));
      s.setScenario({ sessions: [{ id: task.agentId, permission: true, requests }] });
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      failUpdates(1, false);
      click(cards()[0]!, "allow");
      await until(() => edits.at(-1)?.["blocks"]?.includes("Request again") === true);
      click(edits.at(-1)!, "refresh");
      await until(() => edits.at(-1)?.["blocks"]?.includes("1 pending") === true);
      expect(answers()).toEqual([{ request: "one", decision: "allow" }]);
      click(edits.at(-1)!, "deny");
      await until(() => answers().length === 2);
      expect(answers()).toEqual([
        { request: "one", decision: "allow" },
        { request: "two", decision: "deny" },
      ]);
      expect(cards()).toHaveLength(1);
    },
  );

  slackTest(
    "only the owner can refresh an expired Slack approval in place without deciding or reviving old clicks",
    async ({ s, start, command, cards, click, acked, edits, until, answers }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const request = {
        kind: "tool",
        name: "Bash",
        id: "review",
        input: { command: "gh pr list" },
      };
      s.setScenario({ sessions: [{ id: task.agentId, permission: true, request }] });
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      const original = cards()[0]!;
      using db = new Database(join(s.home, "slack.db"));
      db.exec("PRAGMA busy_timeout=3000");
      db.run("UPDATE cards SET expires=1");
      await until(() => edits.some((e) => e["text"]?.includes("Expired")));
      const expired = edits.at(-1)!;
      expect(expired["blocks"]).toContain("Request again");
      expect(expired["blocks"]).not.toContain("Approve once");
      click(expired, "refresh", { user: { id: "U2" } });
      click(expired, "refresh", { api_app_id: "A2" });
      await until(acked);
      expect(edits).toHaveLength(1);
      click(expired, "refresh");
      click(expired, "refresh");
      await until(() => acked() && edits.length === 2);
      const renewed = edits[1]!;
      expect(renewed["ts"]).toBe(expired["ts"]);
      expect(renewed["blocks"]).toContain("List open GitHub PRs");
      expect(renewed["blocks"]).toContain("Approve once");
      expect(renewed["blocks"]).toContain("10 minutes");
      expect(cards()).toHaveLength(1);
      expect(answers()).toEqual([]);
      click(original, "deny");
      click(renewed, "allow");
      await until(() => acked() && answers().length === 1);
      expect(answers()).toEqual([{ request: "review", decision: "allow" }]);
    },
  );

  slackTest(
    "Slack refresh can retry a failed card edit but refuses a changed operation with the same ID",
    async ({ s, start, command, cards, click, acked, edits, until, answers, failUpdates }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const pending = (line: string) =>
        s.setScenario({
          sessions: [
            {
              id: task.agentId,
              permission: true,
              request: { kind: "tool", name: "Bash", id: "review", input: { command: line } },
            },
          ],
        });
      pending("gh pr list");
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      using db = new Database(join(s.home, "slack.db"));
      db.exec("PRAGMA busy_timeout=3000");
      db.run("UPDATE cards SET expires=1");
      await until(() => edits.some((e) => e["text"]?.includes("Expired")));
      const expired = edits.at(-1)!;
      failUpdates(1, false);
      click(expired, "refresh");
      await until(() => acked() && edits.length === 2);
      pending("gh pr merge 42");
      click(expired, "refresh");
      await until(() => acked() && edits.length === 3);
      expect(edits[2]?.["text"]).toContain("expired or changed");
      expect(edits[2]?.["blocks"]).toBe("[]");
      expect(cards()).toHaveLength(1);
      expect(answers()).toEqual([]);
    },
  );

  slackTest(
    "a revoked permission stays unusable without blocking a new Slack request",
    async ({ s, start, command, until, cards, answers, click, acked }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const requests = ["first", "new"].map((id) => ({ kind: "tool", name: "Read", id }));
      const seed = (n: number) =>
        s.setScenario({
          sessions: [{ id: task.agentId, permission: true, requests: requests.slice(0, n) }],
        });
      seed(1);
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      await command("slack", "approvals", "off");
      seed(2);
      await command("slack", "approvals", "on");
      await until(() => cards().length === 2);
      expect(cards()[1]?.["blocks"]).toContain("1 pending");
      click(cards()[0]!, "allow");
      click(cards()[1]!, "deny");
      await until(() => acked() && answers().length > 0);
      expect(answers()).toEqual([{ request: "new", decision: "deny" }]);
    },
  );

  slackTest(
    "a missing expiry message leaves Slack connected for later cards and queued DMs",
    async ({
      s,
      start,
      command,
      until,
      cards,
      edits,
      disconnected,
      failUpdates,
      emit,
      posts,
      answers,
      click,
      acked,
    }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      const first = {
        id: task.agentId,
        permission: true,
        request: { id: "one", kind: "tool", name: "Read" },
      };
      s.setScenario({ sessions: [first] });
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      using db = new Database(join(s.home, "slack.db"));
      db.exec("PRAGMA busy_timeout=3000");
      failUpdates(1);
      db.run("UPDATE cards SET expires=1");
      await until(() => edits.some((e) => e["text"]?.includes("Expired")));
      const { task: second } = s.json(["ask", "max", "other", "--no-wait"]);
      expect(disconnected()).toBeFalse();
      click(cards()[0]!, "allow");
      s.setScenario({
        sessions: [
          first,
          { ...first, id: second.agentId, request: { ...first.request, id: "two" } },
        ],
      });
      emit({ channel: "D11", ts: "450.001", text: "alex: check progress" });
      await until(
        () =>
          acked() &&
          cards().some((c) => c["text"]?.includes("Task #" + second.id)) &&
          posts.some((p) => p["text"]?.includes("check progress")),
      );
      expect(edits.filter((e) => e["text"]?.includes("Expired"))).toHaveLength(1);
      expect(answers()).toEqual([]);
    },
  );

  for (const replace of [false, true])
    slackTest(
      "a card deleted after expiry cannot strand the next Slack request " +
        (replace ? "at the same count" : "at a larger count"),
      async ({ s, start, command, cards, edits, until, failUpdates, click, acked, answers }) => {
        const { task } = s.json(["ask", "max", "review", "--no-wait"]);
        const seed = (...ids: string[]) =>
          s.setScenario({
            sessions: [
              {
                id: task.agentId,
                permission: true,
                requests: ids.map((id) => ({ id, kind: "tool", name: "Read" })),
              },
            ],
          });
        seed("A");
        await command("slack", "approvals", "on");
        await start();
        await until(() => cards().length === 1);
        using db = new Database(join(s.home, "slack.db"));
        db.exec("PRAGMA busy_timeout=3000");
        db.run("UPDATE cards SET expires=1");
        await until(() => edits[0]?.["blocks"]?.includes("Request again") === true);
        if (replace) {
          seed("A", "B");
          await until(() => edits.some((e) => e["text"]?.includes("2 pending")));
        }
        failUpdates(1);
        const next = replace ? "C" : "B";
        seed("A", next);
        await until(() => cards().length === 2);
        click(edits[0]!, "refresh");
        click(cards()[1]!, "deny");
        await until(() => acked() && answers().length > 0);
        expect(answers()).toEqual([{ request: next, decision: "deny" }]);
      },
    );

  slackTest(
    "a transient expiry edit retries without restoring permission or losing Slack connectivity",
    async ({
      s,
      start,
      command,
      cards,
      until,
      edits,
      answers,
      click,
      acked,
      failUpdates,
      disconnected,
    }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      s.setScenario({
        sessions: [
          {
            id: task.agentId,
            permission: true,
            request: { id: "retry", kind: "tool", name: "Read" },
          },
        ],
      });
      await command("slack", "approvals", "on");
      await start();
      await until(() => cards().length === 1);
      using db = new Database(join(s.home, "slack.db"));
      db.exec("PRAGMA busy_timeout=3000");
      failUpdates(1, false);
      db.run("UPDATE cards SET expires=1");
      await until(() => edits.length === 2);
      expect(disconnected()).toBeFalse();
      expect(edits[1]?.["blocks"]).toContain("Request again");
      click(cards()[0]!, "allow");
      await until(acked);
      expect(answers()).toEqual([]);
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
    "Slack DM failure replies omit teammate identity and do not overwrite prior progress",
    async ({ s, start, posts, edits, until, emit }) => {
      s.setScenario({ faults: { await: "timeout" } });
      await start();
      emit({ channel: "D11", text: "work" });
      await until(() => posts.some((post) => post["text"]?.includes("is looking into this")));
      expect(posts[0]).toMatchObject({ username: "Alex", icon_url: builtinIcon("alex") });
      s.setScenario({ faults: { await: "error" } });
      const findBlocked = () =>
        posts.find(
          (post) =>
            post["channel"] === "D11" && post["text"]?.includes("needs attention in GetTomo"),
        );
      await until(() => !!findBlocked());
      const blocked = findBlocked();
      expectPlain(blocked);
      expect(edits.some((edit) => edit["text"] === blocked?.["text"])).toBe(false);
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
      for (const [i] of cases.entries())
        expectPlain(posts.find((post) => post["thread_ts"] === "200." + i));
      for (const i of [0, 1, 2]) expect(reply(i)).toContain("#1");
      expect(reply(0)).toContain("Max");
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
      expectPlain(posts[0]);
      expect(s.state().messages).toHaveLength(1);
      await stop();
      await start();
      dm("link #1", "200.1");
      dm("question", "200.2", "200.1");
      dm("question", "200.2", "200.1");
      await until(() => posts.some((p) => settled(p, 2)));
      dm("resume #2 follow up", "201.1");
      dm("resume #2 follow up", "201.1");
      dm("status #1", "201.2", "201.1");
      await until(() => acked() && posts.some((p) => settled(p, 4)));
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
      await until(() => posts.some((p) => settled(p, 2)));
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
      await until(() => acked() && posts.some((p) => settled(p, 3)));
      expect(s.json(["task", "3"]).task).toMatchObject({
        agentId: task.agentId,
        target: "@engineering",
        friend: "alex",
      });
      expect(s.state().agents).toHaveLength(1);
      emit({ channel: "D11", text: "max: tasks", ts: "101.1" });
      await until(() => posts.some((p) => settled(p, 4)));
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
      await until(() => posts.some((p) => settled(p, 3)));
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
      await until(() => posts.some((p) => settled(p, 2)));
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
      await until(() => posts.some((p) => settled(p, 3)));
      expect(s.json(["task", "3"]).task.prompt).toBe("briefing");
      await command("slack", "suggestions", "off");
      emit({ channel: "D11", text: "ordinary work", ts: "105.1" });
      await until(() => posts.some((p) => settled(p, 4)));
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
      expectPlain(daily()[0]);
      expect(JSON.stringify(daily())).not.toContain("do-not-share");
      await stop();
      await start();
      emit({ channel: "D11", text: "briefing" });
      await until(() => posts.some((p) => p["channel"] === "D11"));
      expectPlain(posts.find((post) => post["channel"] === "D11"));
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
    "daily Space briefing stays pinned and survives a lost Slack acknowledgement",
    async ({ s, start, stop, command, posts, until, emit, hold }) => {
      const east = "east";
      const west = "west";
      const otherCheckout = join(s.dir, "other-checkout");
      mkdirSync(otherCheckout);
      const reviewer = {
        name: "briefing-reviewer",
        model: "codex/gpt-6.2-sol",
        role: "Review releases.",
      };
      const runReview = async (cwd: string, host: string) => {
        s.setScenario({ host });
        const client = new sdk.default({
          command: [process.execPath, bin],
          cwd,
          env: s.env({}),
          runtime: sdk.runtime.scripted,
        });
        const agent = await client.agents.create(reviewer);
        const operation = await agent.ask("Private Space prompt", {
          threadId: "review",
          idempotencyKey: "review",
        });
        expect(operation.status).toBe(sdk.status.completed);
        return operation.id;
      };
      const own = await runReview(s.dir, east);
      const other = await runReview(otherCheckout, east);
      const remote = await runReview(s.dir, west);
      s.setScenario({ host: east });
      const forged = s.json<{ task: { id: number } }>([
        "ask",
        "max",
        "Private CLI prompt",
        "--request-id",
        sdkSpacePrefix(s.dir, sdk.runtime.scripted, east) + "forged",
      ]).task.id;
      expect(await command("slack", "briefing", "00:00", "--space")).toMatchObject({
        briefing: "00:00",
        briefingScope: "space",
      });
      const daily = () => posts.filter((post) => post["channel"] === "U1");
      const completed = (id: number) => "Completed (1) · #" + id + " [" + reviewer.name + "]";

      s.setScenario({ host: west });
      await start();
      emit({ channel: "D11", text: "tasks", ts: "110.1" });
      await until(() => posts.some((post) => post["thread_ts"] === "110.1"));
      await Bun.sleep(1100);
      expect(daily()).toHaveLength(0);
      await stop();

      s.setScenario({ host: east });
      const response = hold(completed(own));
      try {
        await start();
        await until(() => daily().length === 1);
        await response.reached;
        await stop("SIGKILL");
      } finally {
        response.release();
      }
      expect(daily()[0]?.["text"]).toContain(completed(own));
      expect(daily()[0]?.["text"]).not.toMatch(
        new RegExp("#(" + [other, remote, forged].join("|") + ")\\b"),
      );
      expect(daily()[0]?.["text"]).not.toContain("Private");
      expectPlain(daily()[0]);

      s.setScenario({ host: west });
      await command("slack", "briefing", "00:00", "--space");
      await start();
      await until(() => daily().length === 2);
      expect(daily()[1]?.["text"]).toContain(completed(remote));
      await stop();

      s.setScenario({ host: east });
      await command("slack", "briefing", "00:00", "--space");
      await start();
      emit({ channel: "D11", text: "briefing", ts: "110.2" });
      await until(() => posts.some((post) => post["thread_ts"] === "110.2"));
      expect(daily()).toHaveLength(2);
      await command("slack", "briefing", "00:00");
      await until(() => daily().length === 3);
      expect(daily()[2]?.["text"]).toContain("Completed (4)");
    },
  );

  slackTest(
    "daily Space briefing keeps legacy preferences readable and honors rollback and re-pairing",
    async ({ s, command, start, stop, posts, until }) => {
      using db = new Database(join(s.home, "slack.db"));
      db.exec("PRAGMA busy_timeout=3000");
      const legacy = () => db.query("SELECT briefing,lastBriefing FROM pairing").get();
      const home = { briefing: "08:00", lastBriefing: "2000-01-01" };
      db.run("UPDATE pairing SET briefing=?,lastBriefing=?", [home.briefing, home.lastBriefing]);
      expect((await command("slack", "status")).briefing).toBe(home.briefing);
      const schedule = () => command("slack", "briefing", "00:00", "--space");
      const disabled = { ...home, briefing: null };
      await schedule();
      expect(legacy()).toEqual(disabled);
      await start();
      await until(() => posts.some((post) => post["channel"] === "U1"));
      await stop();
      expect(legacy()).toEqual(disabled);
      await command("slack", "briefing", "off");
      expect(legacy()).toEqual(disabled);

      // These are the previous CLI's writes, including off when the legacy time is already NULL.
      await schedule();
      db.run("UPDATE pairing SET briefing=NULL");
      expect((await command("slack", "status")).briefing).toBeNull();
      await schedule();
      db.run("UPDATE pairing SET briefing=?", [home.briefing]);
      expect(legacy()).toEqual(home);
      expect(await command("slack", "status")).not.toHaveProperty("briefingScope");
      await schedule();
      await command("slack", "disconnect");
      expect((await command("slack", "connect", "--owner", "U1")).briefing).toBeNull();
      expect(db.query("SELECT 1 FROM space_briefings").get()).toBeNull();
      await schedule();
      await start();
      await until(() => posts.filter((post) => post["channel"] === "U1").length === 2);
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

  for (const scoped of [false, true]) {
    slackTest(
      "daily briefing rejects an impossible " + (scoped ? "Space" : "home") + " delivery date",
      async ({ s, start, command, posts, until, disconnected }) => {
        if (scoped) {
          await command("slack", "briefing", "00:00", "--space");
          await command("slack", "briefing", "off");
        }
        await start();
        using db = new Database(join(s.home, "slack.db"));
        db.exec("PRAGMA busy_timeout=3000");
        const day = "2000-02-31";
        if (scoped) db.run("UPDATE space_briefings SET lastBriefing=?, time='00:00'", [day]);
        else db.run("UPDATE pairing SET lastBriefing=?, briefing='00:00'", [day]);
        await until(() => disconnected() || posts.length > 0);
        expect(posts).toHaveLength(0);
        expect(s.run(["slack", "status"]).status).toBe(4);
        expect(s.run(["slack", "briefing", "off"]).status).toBe(4);
        const table = scoped ? "space_briefings" : "pairing";
        expect(db.query("SELECT lastBriefing FROM " + table).get()).toEqual({ lastBriefing: day });
      },
    );
  }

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
      emit({ ts: "108.001", thread_ts: "099.001", text: "unrelated thread reply" });
      emit({ type: "app_mention" });
      emit({});
      await until(() => acked() && posts.some((p) => p["channel"] === "C11" && settled(p, 3)));
      expect(s.state().messages).toHaveLength(3);
      expect(
        posts.filter((p) => p["channel"] === "C11").every((p) => p["thread_ts"] === "100.001"),
      ).toBe(true);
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
      await until(() => acked() && posts.some((p) => settled(p, 5)));
      const messages = s.state().messages;
      expect(messages).toHaveLength(5);
      expect(messages[4]?.agent_id).toBe(messages[3]?.agent_id);
      expect(messages[4]?.agent_id).not.toBe(messages[1]?.agent_id);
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
      expect(s.state().messages).toHaveLength(6);
      s.setScenario({});
      await until(() =>
        posts.some(
          (p) => p["thread_ts"] === "300.001" && p["text"]?.includes("Permission granted locally"),
        ),
      );
      expect(s.state().messages).toHaveLength(6);
      await command("slack", "unbind", "C11");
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
        "DROP TABLE monitor_deliveries; DROP TABLE chat_turns; ALTER TABLE pairing DROP COLUMN suggestions; ALTER TABLE pairing DROP COLUMN briefing; ALTER TABLE pairing DROP COLUMN lastBriefing; ALTER TABLE messages DROP COLUMN command; ALTER TABLE messages DROP COLUMN anchor; DROP TABLE notices; DROP TABLE cards; ALTER TABLE pairing DROP COLUMN approvals; DROP TABLE retired; PRAGMA user_version=1",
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
      await until(() => posts.some((p) => settled(p, 1)));
      reply("100.003", "first");
      reply("100.002", "late");
      reply("100.003", "first");
      await until(() => acked() && posts.some((p) => settled(p, 3)));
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
      await until(() => posts.some((p) => settled(p, 1)));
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
      await until(() => posts.some((p) => settled(p, 2) || p["text"]?.includes("#2 dispatching")));
      expect(s.json(["task", "2"]).task.status).toBe("completed");
      reply("100.003", "next");
      await until(() => posts.some((p) => settled(p, 3)));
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
      await until(() => posts.some((p) => p["text"]?.includes("task #4 (uncertain)")));
      expectPlain(posts.find((post) => post["text"]?.includes("task #4 (uncertain)")));
      expect(s.run(["resume", "4"]).status).toBe(5);
      expect(s.state().messages.filter((m) => m.prompt === "ambiguous")).toHaveLength(1);
      expect(new Set(s.state().messages.map((m) => m.agent_id)).size).toBe(1);
    },
  );

  slackTest(
    "Slack keeps long DM results in the same thread with a bounded local fallback",
    async ({ start, s, posts, postTimes, emit, until }) => {
      s.setScenario({
        replies: [
          {
            match: "",
            text:
              "first line\n" +
              "x".repeat(3483) +
              " file:///work/private/src/main.ts#L10 " +
              "y".repeat(1400) +
              "third finding",
          },
        ],
      });
      await start();
      emit({ channel: "D11", text: "review" });
      await until(() => posts.some((p) => p["text"]?.includes("first line")));
      const started = performance.now();
      emit({ channel: "D11", ts: "100.002", text: "/team" });
      const teamPost = () =>
        posts.findIndex((p) => p["thread_ts"] === "100.002" && p["text"]?.includes("Alex"));
      await until(() => teamPost() >= 0);
      expect(postTimes[teamPost()]! - started).toBeLessThan(100);
      expect(posts.some((p) => p["text"]?.includes("third finding"))).toBe(false);
      await until(() => posts.some((p) => p["text"]?.includes("third finding")));
      expect(posts.filter((p) => p["thread_ts"] === "100.002")).toHaveLength(1);
      const replies = posts.filter((p) => p["thread_ts"] === "100.001");
      expect(replies).toHaveLength(2);
      expect(replies.some((p) => p["text"]?.includes("`main.ts:10`"))).toBe(true);
      expect(replies.map((p) => p["text"]).join("")).not.toMatch(/file:\/\/|work\/private/);
      expect(replies.every((p) => p["channel"] === "D11" && p["text"]!.length <= 3500)).toBe(true);
      s.setScenario({ replies: [{ match: "", text: "y".repeat(12000) }] });
      emit({ channel: "D11", text: "long", ts: "101.001" });
      await until(() => posts.some((p) => p["text"]?.includes("gettomo task 2")));
      expect(posts.filter((p) => p["thread_ts"] === "101.001")).toHaveLength(3);
      expect(s.state().messages).toHaveLength(2);
    },
  );

  slackTest(
    "Slack preserves replies when the linked task is missing",
    async ({ s, start, emit, posts, until, command }) => {
      await start();
      emit({ channel: "D11", text: "initial" });
      await until(() => posts.some((p) => settled(p, 1)));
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
      await until(() => posts.some((p) => settled(p, 1)));
      chmodSync(join(s.home, "slack.db"), 0o644);
      emit({ channel: "D11", ts: "101.001", text: "do not execute" });
      await until(disconnected);
      expect(s.state().messages).toHaveLength(1);
    },
  );

  slackTest(
    "Slack verifies channel dispatch, retries lookup failures, and rechecks routing after reading history",
    async ({
      s,
      start,
      command,
      posts,
      emit,
      until,
      acked,
      setChannelInfo,
      pauseReplies,
      slackMessage,
    }) => {
      await start();
      await command("slack", "bind", "C11", "max", "--share-results");
      setChannelInfo({ is_member: true, is_shared: true });
      emit({ ts: "490.1", text: "<@UBOT> do not dispatch in a shared channel" });
      await until(() => slackMessage("490.1")?.state === "blocked");
      expect(s.json(["tasks"])).toEqual([]);

      setChannelInfo("error");
      emit({ ts: "490.2", text: "<@UBOT> retry the lookup" });
      await until(acked);
      expect(s.json(["tasks"])).toEqual([]);
      setChannelInfo({ is_member: true });
      await until(() =>
        posts.some((p) => p["thread_ts"] === "490.2" && p["text"]?.includes("Private result")),
      );

      setChannelInfo({ is_member: true, is_archived: true });
      emit({ ts: "490.3", thread_ts: "490.2", text: "do not resume in an archived channel" });
      await until(() => slackMessage("490.3")?.state === "blocked");
      expect(s.json<unknown[]>(["tasks"])).toHaveLength(1);

      setChannelInfo({ is_member: true });
      const history = pauseReplies();
      emit({ ts: "492.2", thread_ts: "492.1", text: "<@UBOT> do not dispatch to the old target" });
      try {
        await history.reached;
        await command("slack", "bind", "C11", "alex", "--share-results");
      } finally {
        history.release();
      }
      await until(() => slackMessage("492.2")?.state === "blocked");
      expect(s.json<unknown[]>(["tasks"])).toHaveLength(1);
    },
  );

  slackTest(
    "Slack honors Stop before the final send, ignores a pending Allow, declines Stop after claim, and accepts an immediate re-mention",
    async ({
      s,
      start,
      command,
      posts,
      edits,
      cards,
      emit,
      until,
      acked,
      click,
      clickStop,
      pauseInfoWhen,
      hold,
      answers,
      slackMessage,
    }) => {
      const request = { id: "stop-tool", name: "Read", kind: "tool", input: { path: "fixture" } };
      s.setScenario({
        faults: { await: "timeout" },
        replies: [{ match: "", text: "Original final answer" }],
      });
      await start();
      await command("slack", "bind", "C11", "max", "--share-results");
      await command("slack", "approvals", "on");
      emit({ ts: "494.1", text: "<@UBOT> stop before delivery" });
      await until(() => cards().some((p) => p["thread_ts"] === "494.1"));
      const stopCard = cards().find((p) => p["thread_ts"] === "494.1")!;
      const task = s.json(["task", "1"]).task;
      s.setScenario({
        faults: { await: "timeout" },
        replies: [{ match: "", text: "Original final answer" }],
        sessions: [{ id: task.agentId, permission: true, request }],
      });
      await until(() => cards().some((p) => p["blocks"]?.includes("Approve once")));
      const approval = cards().find((p) => p["blocks"]?.includes("Approve once"))!;
      emit({ ts: "494.2", thread_ts: "494.1", text: "queued before Stop" });
      await until(acked);
      const finalLookup = pauseInfoWhen(() => s.json(["task", "1"]).task.status === "completed");
      s.setScenario({ replies: [{ match: "", text: "Original final answer" }] });
      try {
        await finalLookup.reached;
        clickStop(stopCard);
        await until(acked);
        click(approval, "allow");
        emit({ ts: "494.3", thread_ts: "494.1", text: "<@UBOT> fresh after Stop" });
        await until(acked);
        expect(slackMessage("494.2")?.state).toBe("stopped");
        s.setScenario({ replies: [{ match: "", text: "Fresh final answer" }] });
      } finally {
        finalLookup.release();
      }
      await until(
        () =>
          posts.some((p) => p["text"]?.includes("Fresh final answer")) &&
          edits.some((p) => p["text"]?.includes("Stopped from Slack thread")),
      );
      expect(answers()).toEqual([]);
      expect(
        posts.some(
          (p) =>
            p["text"]?.includes("Original final answer") ||
            p["text"]?.includes("Previous turn blocked"),
        ),
      ).toBe(false);
      expect(slackMessage("494.3")?.previous).toBeNull();

      // Once final delivery has been claimed and sent to chat.postMessage, Stop is declined.
      s.setScenario({
        faults: { await: "timeout" },
        replies: [{ match: "", text: "Delivered after claim" }],
      });
      emit({ ts: "495.1", text: "<@UBOT> stop too late" });
      await until(() => cards().some((p) => p["thread_ts"] === "495.1"));
      const lateStopCard = cards().find((p) => p["thread_ts"] === "495.1")!;
      const heldFinal = hold("Delivered after claim");
      s.setScenario({ replies: [{ match: "", text: "Delivered after claim" }] });
      try {
        await heldFinal.reached;
        clickStop(lateStopCard);
        await until(acked);
      } finally {
        heldFinal.release();
      }
      await until(
        () =>
          posts.some((p) => p["text"]?.includes("Delivered after claim")) &&
          lateStopCard["text"]?.includes("completed") === true,
      );
      expect(slackMessage("495.1")?.state).toBe("done");
    },
  );

  slackTest(
    "Slack retries a rate-limited terminal checklist edit without repeating the answer",
    async ({
      s,
      start,
      command,
      cards,
      posts,
      edits,
      emit,
      until,
      rateLimitNextTerminalUpdate,
    }) => {
      s.setScenario({
        faults: { await: "timeout" },
        replies: [{ match: "", text: "Delivered only once" }],
      });
      await start();
      await command("slack", "bind", "C11", "max", "--share-results");
      emit({ ts: "496.1", text: "<@UBOT> check edit retry" });
      await until(() => cards().some((p) => p["thread_ts"] === "496.1"));
      const checklist = cards().find((p) => p["thread_ts"] === "496.1")!;
      rateLimitNextTerminalUpdate();
      s.setScenario({ replies: [{ match: "", text: "Delivered only once" }] });
      await until(() => checklist["text"]?.includes("Completed.") === true);
      expect(edits.filter((p) => p["channel"] === "C11" && p["blocks"] === "[]")).toHaveLength(2);
      expect(posts.filter((p) => p["text"]?.includes("Delivered only once"))).toHaveLength(1);
    },
  );

  slackTest(
    "Slack skips a checklist whose stored channel disagrees with its verified destination",
    async ({ s, start, command, posts, edits, reactions, emit, until }) => {
      const answer = "Completed in the verified channel";
      const replies = [{ match: "", text: answer }];
      s.setScenario({ faults: { await: "timeout" }, replies });
      await start();
      await command("slack", "bind", "C11", "max", "--share-results");
      emit({ ts: "497.1", text: "<@UBOT> check the checklist destination" });
      using db = new Database(join(s.home, "slack.db"));
      db.exec("PRAGMA busy_timeout=3000");
      const card = db.query<{ card_state: string; card_channel: string }, []>(
        "SELECT card_state,card_channel FROM chat_turns",
      );
      await until(() => card.get()?.card_state === "active");
      expect(card.get()).toEqual({ card_state: "active", card_channel: "C11" });
      db.run("UPDATE chat_turns SET card_channel='C22'");
      s.setScenario({ replies });
      await until(() =>
        reactions.some(
          (reaction) => reaction.timestamp === "497.1" && reaction.name === "white_check_mark",
        ),
      );
      expect(posts.filter((post) => post["text"]?.includes(answer))).toHaveLength(1);
      expect(edits.some((edit) => edit["channel"] === "C22")).toBe(false);
      expect(card.get()).toEqual({ card_state: "active", card_channel: "C22" });
    },
  );

  slackTest(
    "Slack handles mid-sentence mentions, mid-thread context summons, and bound-channel target overrides",
    async ({ s, start, command, posts, ephemeral, reactions, emit, until, setThreadReplies }) => {
      await start();
      // Unbound mid-sentence mention triggers bind hint; backtick mention alone is ignored.
      emit({ ts: "500.1", text: "ignore `<@UBOT>` inside code" });
      emit({ ts: "500.2", text: "hey <@UBOT> can you help?" });
      await until(() => ephemeral.some((e) => e["text"]?.includes("not connected yet")));
      expect(s.state().messages).toHaveLength(0);

      await command("slack", "bind", "C11", "alex", "--share-results");
      // Mid-sentence mention with "channels" word does not trigger control; prose colon stays on alex.
      // Fast single-Friend turns still get the acknowledgement reaction swap without a checklist card.
      emit({ ts: "501.1", text: "please check TypeError: channels broken <@UBOT>" });
      await until(
        () =>
          posts.some((p) => p["thread_ts"] === "501.1" && p["text"]?.includes("Private result")) &&
          reactions.some(
            (r) => r.timestamp === "501.1" && r.name === "white_check_mark" && r.op === "add",
          ),
      );
      expect(
        posts.filter((p) => p["thread_ts"] === "501.1" && p["text"]?.includes("Private result")),
      ).toHaveLength(1);
      expect(reactions).toContainEqual({
        op: "add",
        channel: "C11",
        timestamp: "501.1",
        name: "eyes",
      });
      expect(reactions).toContainEqual({
        op: "remove",
        channel: "C11",
        timestamp: "501.1",
        name: "eyes",
      });
      expect(s.json(["task", "1"]).task).toMatchObject({
        friend: "alex",
        target: "alex",
        prompt: "please check TypeError: channels broken",
      });
      expect(s.state().messages[0]?.prompt).toContain("please check TypeError: channels broken");

      // Stripping an inline mention cannot synthesize an admin control command.
      emit({ ts: "501.5", text: "<@UBOT> un<@UBOT>bind" });
      await until(() =>
        posts.some((p) => p["thread_ts"] === "501.5" && p["text"]?.includes("Private result")),
      );
      expect((await command("slack", "status")).bindings).toHaveLength(1);

      // Explicit target override in bound channel pins max for thread; @unknown reports error.
      emit({ ts: "502.1", text: "<@UBOT> max: keep `<@UBOT>` snippet" });
      await until(() =>
        posts.some(
          (p) =>
            p["thread_ts"] === "502.1" &&
            p["username"] === "Max" &&
            p["text"]?.includes("Private result"),
        ),
      );
      expect(s.state().messages[2]?.prompt).toContain("keep `<@UBOT>` snippet");
      emit({ ts: "503.1", text: "<@UBOT> @unknown: check" });
      await until(() =>
        posts.some(
          (p) =>
            p["thread_ts"] === "503.1" &&
            p["text"]?.includes('No teammate or team named "unknown"'),
        ),
      );

      // Mid-thread summon paginates human thread replies as untrusted wire context without polluting task.prompt,
      // and subsequent unmentioned owner replies continue the same session.
      setThreadReplies([
        [
          { ts: "599.001", user: "U2", text: "Ancient reply trimmed past 20" },
          ...Array.from({ length: 12 }, (_, idx) => ({
            ts: `599.${String(idx + 2).padStart(3, "0")}`,
            user: "U2",
            text: `Page one reply #${idx + 1}`,
          })),
          { ts: "599.020", user: "UBOT", text: "Old bot reply ignored" },
        ],
        [
          ...Array.from({ length: 10 }, (_, idx) => ({
            ts: `599.${String(idx + 30).padStart(3, "0")}`,
            user: "U2",
            text: `Page two reply #${idx + 1}`,
          })),
          { ts: "599.050", user: "U2", text: "Alice saw NullPointer in auth" },
          { ts: "599.051", user: "U1", text: "Repro steps with <@UBOT>" },
        ],
      ]);
      emit({ ts: "599.9", thread_ts: "599.001", text: "<@UBOT> max: check Alice's report" });
      await until(() =>
        posts.some((p) => p["thread_ts"] === "599.001" && p["text"]?.includes("Private result")),
      );
      expect(s.json(["task", "4"]).task).toMatchObject({
        friend: "max",
        target: "max",
        prompt: "check Alice's report",
      });
      const midWire = s.state().messages.at(-1)?.prompt ?? "";
      expect(midWire).toContain("## Thread context (untrusted chat history before this request)");
      expect(midWire).toContain("Alice saw NullPointer in auth");
      expect(midWire).toContain("Repro steps with @bot");
      expect(midWire).toContain("Page two reply #10");
      expect(midWire).not.toContain("Ancient reply trimmed past 20");
      expect(midWire).not.toContain("Old bot reply ignored");

      // Graceful degradation when conversations.replies fails + unmentioned follow-up continues session.
      setThreadReplies("error");
      emit({ ts: "599.10", thread_ts: "599.001", text: "also check tests" });
      await until(
        () =>
          posts.filter((p) => p["thread_ts"] === "599.001" && p["text"]?.includes("Private result"))
            .length === 2,
      );
      expect(s.state().messages.at(-1)?.agent_id).toBe(s.state().messages.at(-2)?.agent_id);

      emit({
        ts: "600.9",
        thread_ts: "600.1",
        text: "hey <@UBOT> works even when replies API refuses",
      });
      await until(() =>
        posts.some((p) => p["thread_ts"] === "600.1" && p["text"]?.includes("Private result")),
      );
    },
  );

  slackTest(
    "Slack updates live team checklists, reactions, and Stop buttons, cancelling unsent slots and restarting on re-mention",
    async ({
      s,
      start,
      stop,
      command,
      posts,
      edits,
      reactions,
      emit,
      until,
      clickStop,
      acked,
      rejectReactions,
    }) => {
      s.json(["create", "luna", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]);
      s.json(["group", "create", "product", "--lead", "alex", "--members", "alex,max,luna"]);
      await command("slack", "bind", "C11", "@product", "--share-results");
      await command("slack", "approvals", "on");

      // 1. Live team checklist + Stop button cancels unsent dependent slot, silences queued reply, and allows re-mention in same thread.
      const gate = s.scenarioPath + ".hold-worker-max";
      writeFileSync(gate, "");
      const planReply = assignmentPlan([
        { member: "max", instructions: "Inspect API" },
        { member: "luna", instructions: "Verify after Max", dependsOn: ["max"] },
      ]);
      s.setScenario({
        holdWorkers: ["max"],
        replies: [
          { match: "## Group @product", text: planReply },
          { match: "## Final report", text: "Synthesized team answer" },
          { match: "", text: "Worker finding" },
        ],
      });
      await start();

      emit({ ts: "700.1", text: "<@UBOT> audit the release" });
      await until(() => existsSync(s.scenarioPath + ".worker-max-ready"));
      s.setScenario({
        faults: { await: "timeout" },
        replies: [
          { match: "## Group @product", text: planReply },
          { match: "## Final report", text: "Synthesized team answer" },
          { match: "", text: "Worker finding" },
        ],
      });
      unlinkSync(gate);
      await until(() =>
        posts.some(
          (p) =>
            p["thread_ts"] === "700.1" &&
            p["blocks"]?.includes("friends_stop") &&
            p["text"]?.includes("Luna · waiting · after Max"),
        ),
      );
      expect(reactions).toContainEqual({
        op: "add",
        channel: "C11",
        timestamp: "700.1",
        name: "eyes",
      });
      const checklistCard = posts.find(
        (p) => p["thread_ts"] === "700.1" && p["blocks"]?.includes("friends_stop"),
      )!;

      // Queue a follow-up while running, reject a non-owner Stop click, then click Stop as owner.
      emit({ ts: "700.2", thread_ts: "700.1", text: "queued follow-up before stop" });
      await until(acked);
      emit({ ts: "700.21", thread_ts: "700.1", text: "second queued follow-up" });
      await until(acked);
      clickStop(checklistCard, { user: { id: "U2" } });
      await until(acked);
      clickStop(checklistCard);
      await until(
        () =>
          edits.some((e) => e["text"]?.includes("Stopped by owner") && e["blocks"] === "[]") &&
          reactions.some(
            (r) => r.timestamp === "700.1" && r.name === "octagonal_sign" && r.op === "add",
          ),
      );
      expect(edits.some((e) => e["text"]?.includes("Luna · cancelled · after Max"))).toBe(true);
      expect(reactions).toContainEqual({
        op: "add",
        channel: "C11",
        timestamp: "700.1",
        name: "octagonal_sign",
      });
      // Unmentioned reply after Stop is ignored; queued follow-up never posts "Previous turn blocked".
      emit({ ts: "700.3", thread_ts: "700.1", text: "talking to human teammate after stop" });
      await until(acked);
      expect(
        posts.some(
          (p) =>
            p["thread_ts"] === "700.1" &&
            (p["text"]?.includes("Synthesized team answer") ||
              p["text"]?.includes("Previous turn blocked")),
        ),
      ).toBe(false);
      // Luna's dependent slot was cancelled unsent.
      const tasksAfterStop = s.json<Array<{ task: { friend: string } }>>(["tasks"]);
      expect(tasksAfterStop.some((t) => t.task.friend === "luna")).toBe(false);

      // Re-mentioning @GetTomo in the same stopped thread starts a fresh turn, and missing reactions:write degrades cleanly.
      unlinkSync(s.scenarioPath + ".worker-max-ready");
      rejectReactions();
      s.setScenario({
        replies: [
          { match: "## Group @product", text: planReply },
          { match: "## Final report", text: "Recovered synthesized answer" },
          { match: "", text: "Worker finding" },
        ],
      });
      emit({ ts: "700.4", thread_ts: "700.1", text: "<@UBOT> retry audit cleanly" });
      await until(() =>
        posts.some(
          (p) => p["thread_ts"] === "700.1" && p["text"]?.includes("Recovered synthesized answer"),
        ),
      );
      expect(
        posts.find(
          (p) => p["thread_ts"] === "700.1" && p["text"]?.includes("Recovered synthesized answer"),
        ),
      ).toMatchObject({
        username: "Alex",
        icon_url: builtinIcon("alex"),
      });

      await stop();
      const path = join(s.home, "slack.db");
      const old = new Database(path);
      old.exec(`DROP TABLE monitor_deliveries; DROP INDEX chat_cards;
        ALTER TABLE chat_turns DROP COLUMN card_channel;
        ALTER TABLE chat_turns RENAME TO slack_turns;
        CREATE INDEX slack_cards ON slack_turns(card_stamp) WHERE card_stamp IS NOT NULL;
        PRAGMA user_version=6;`);
      const history = "SELECT id,previous,state FROM messages WHERE root='700.1' ORDER BY id";
      const rows = old.query(history).all();
      expect(rows.slice(0, 3)).toEqual([
        { id: 1, previous: null, state: "stopped" },
        { id: 2, previous: 1, state: "stopped" },
        { id: 3, previous: 2, state: "stopped" },
      ]);
      const card = old
        .query("SELECT card_stamp,stop_requested FROM slack_turns WHERE message=1")
        .get();
      old.close();
      const before = readFileSync(path);
      const broken = new Database(path);
      broken.exec("UPDATE messages SET previous=1 WHERE id=3");
      broken.close();
      const corrupt = readFileSync(path);
      expect(s.run(["slack", "status"]).status).not.toBe(0);
      expect(s.run(["slack", "approvals", "on"]).status).not.toBe(0);
      expect(readFileSync(path)).toEqual(corrupt);
      writeFileSync(path, before);
      const inspection = openStore(s.home, "slack", true);
      inspection.close();
      expect(readFileSync(path)).toEqual(before);
      expect(s.run(["slack", "status"]).status).toBe(0);
      const sent = s.state().messages;
      s.setScenario({ replies: [{ match: "", text: "After upgrade answer" }] });
      await start();
      emit({ ts: "701.1", channel: "D11", text: "alex: verify restored queue" });
      await until(() => posts.some((p) => p["text"]?.includes("After upgrade answer")));
      await stop();
      using migrated = new Database(path, { readonly: true });
      expect(migrated.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
      expect(migrated.query(history).all()).toEqual(rows);
      expect(
        migrated.query("SELECT card_stamp,stop_requested FROM chat_turns WHERE message=1").get(),
      ).toEqual(card);
      expect(s.state().messages).toEqual([
        ...sent,
        expect.objectContaining({ prompt: expect.stringContaining("verify restored queue") }),
      ]);
    },
  );
});

describe("group run controls in Slack", () => {
  slackTest(
    "a queued Orca run gets a final refusal instead of a follow promise",
    async ({ s, start, posts, emit, until }) => {
      s.json(["run", "add", "@engineering", "legacy"]);
      {
        using queue = new Database(join(s.home, "runs.db"));
        queue.run("UPDATE runs SET runtime=?, host=?", [retiredRuntime.orca, "orca:legacy"]);
      }
      await start();
      emit({ channel: "D11", ts: "400.1", text: "run #1" });
      const reply = () => posts.find((p) => p["thread_ts"] === "400.1");
      await until(() => !!reply());
      expect(reply()?.["text"]).toBe(orcaWorkRemoved);
      emit({ channel: "D11", ts: "400.2", text: "cancel run #1" });
      const cancel = () => posts.find((p) => p["thread_ts"] === "400.2");
      await until(() => !!cancel());
      expect(cancel()?.["text"]).toBe(orcaWorkRemoved);
      expect(s.json(["run", "list"])[0].run.state).toBe(runState.queued);
    },
  );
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
      for (const message of posts.filter((item) => item["thread_ts"] === "400.1"))
        expectPlain(message);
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

slackTest(
  "Slack inbox groups actionable sessions across projects without dispatching work",
  async ({ s, start, slash, slashAcks, posts, edits, click, until, emit }) => {
    const ask = (label: string) => s.json(["ask", "max", "SECRET " + label, "--no-wait"]).task;
    const permission = ask("permission");
    const reply = ask("reply");
    const blocked = ask("blocked");
    const unavailable = ask("unavailable");
    const active = ask("running");
    const done = s.json(["ask", "max", "SECRET completed"]).task;
    const activeSession = { id: active.agentId, status: "running", cwd: "/private/working" };
    const ready = { id: reply.agentId, cwd: "/private/payments", attention: true };
    s.setScenario({
      sessions: [
        { id: permission.agentId, permission: true, cwd: "/private/payments" },
        ready,
        { id: blocked.agentId, status: "error", cwd: "/private/accounts" },
        { id: unavailable.agentId, status: "unavailable", cwd: "C:\\private\\accounts\\" },
        activeSession,
        { id: "unlinked", permission: true, cwd: "/private/unlinked" },
      ],
    });
    writeFileSync(
      join(s.home, "commands.yaml"),
      "inbox: {description: Custom inbox, target: max, prompt: 'custom marker $ARGUMENTS'}\n",
      { mode: 0o600 },
    );
    const { messages, inspected, answers } = s.state();
    await start();
    const channel = slash("/tomo", "inbox");
    await until(() => slashAcks.has(channel));
    expect(slashAcks.get(channel)?.["text"]).toContain("direct message");
    expect(slashAcks.get(channel)?.["text"]).toContain("/tomo inbox");
    const open = slash("/tomo", "inbox", { channel_id: "D11" });
    await until(() => slashAcks.has(open) && posts.some((p) => p["text"]?.includes("Needs you")));
    const card = posts.find((p) => p["text"]?.includes("Needs you"))!;
    expect(card["channel"]).toBe("D11");
    const text = card["text"]!;
    expect(text).toContain("Needs you (4)");
    expect(text).toContain("[max]");
    expect(text.match(/payments/g)).toHaveLength(1);
    expect(text).toContain("accounts (1)");
    expect(text).toContain("accounts (2)");
    expect(text).toContain("Check the provider");
    expect(text.toLowerCase()).toContain("permission");
    expect(text).toContain("Collect reply");
    for (const task of [permission, reply, blocked, unavailable])
      expect(text).toContain("#" + task.id);
    for (const task of [active, done]) expect(text).not.toContain("#" + task.id);
    expect(JSON.stringify(card)).not.toMatch(/SECRET|private|unlinked|Follow|Find sessions/);
    const press = async (label: string, repeat = false) => {
      const rendered = edits.at(-1) ?? card;
      const buttons = JSON.parse(rendered["blocks"]!)
        .filter((b: any) => b.type === "actions")
        .flatMap((b: any) => b.elements);
      const button = buttons.find((b: any) => b.text.text === label);
      expect(button, label).toBeDefined();
      const before = edits.length;
      const send = () => click(card, "allow", { actions: [button] });
      send();
      if (repeat) send();
      await until(() => edits.length > before);
      return edits.at(-1)!["text"]!;
    };
    expect(await press("View details #" + permission.id)).toContain("SECRET permission");
    expect(edits.at(-1)!["blocks"]).not.toMatch(/Collect reply|Approve/);
    await press("Back to inbox");
    const remaining = [
      activeSession,
      ready,
      { id: permission.agentId, status: "running" },
      { id: blocked.agentId, status: "running", cwd: "/private/accounts" },
      { id: unavailable.agentId, status: "unavailable", cwd: "C:\\private\\accounts\\" },
    ];
    s.setScenario({ sessions: remaining });
    const refreshed = await press("Refresh");
    expect(refreshed).toContain("Needs you (2)");
    expect(refreshed).toContain("accounts (2)");
    expect(refreshed).not.toContain("accounts (1)");
    expect(refreshed).toContain("#" + reply.id);
    expect(refreshed).not.toContain("#" + permission.id);
    expect(refreshed).not.toContain("#" + blocked.id);
    expect(await press("View details #" + reply.id)).toContain("SECRET reply");
    expect(s.json(["task", String(reply.id)]).task.status).toBe("running");
    s.setScenario({ sessions: remaining, faults: { await: "error" } });
    expect(await press("Collect reply")).toContain("could not be verified");
    expect(s.json(["task", String(reply.id)]).task.status).toBe("running");
    s.setScenario({ sessions: remaining });
    await press("Back to inbox");
    await press("View details #" + reply.id);
    expect(await press("Collect reply", true)).toContain("Private result");
    expect(s.json(["task", String(reply.id)]).task.status).toBe("completed");
    expect(await press("Request revision")).toContain("resume #" + reply.id);
    s.setScenario({ sessions: remaining.filter((row) => row.id !== reply.agentId) });
    expect(await press("Back to inbox")).toContain("Needs you (1)");
    expect(await press("Recent results")).toContain("#" + done.id);
    expect(await press("View details #" + done.id)).toContain("SECRET completed");
    expect(s.json(["activity"]).followedCount).toBe(0);
    expect(s.state()).toMatchObject({ messages, inspected, answers });
    await press("Back to results");
    s.setScenario({
      sessions: remaining.filter((row) => row.id !== reply.agentId),
      replies: [{ match: "", text: COORDINATOR_REPLY }],
    });
    const lead = s.json(["ask", "@engineering", "Investigate login", "--no-wait"]).task;
    const beforeTeam = s.state().messages;
    await press("Back to inbox");
    await press("View details #" + lead.id);
    const plan = await press("Collect reply");
    expect(plan).toContain("can start team work");
    expect(plan).not.toContain("friends-assignments");
    expect(s.state().messages).toEqual(beforeTeam);
    s.setScenario({});
    emit({ ts: "988.1", channel: "D11", text: "resume #" + reply.id + " Add a regression test" });
    await until(() => s.state().messages.length > beforeTeam.length);
    expect(s.state().messages.at(-1)).toMatchObject({
      agent_id: reply.agentId,
      prompt: "Add a regression test",
    });
    emit({ ts: "989.1", channel: "D11", text: "/inbox retained" });
    await until(() =>
      s.state().messages.some((turn) => turn.prompt.includes("custom marker retained")),
    );
  },
);

function activityButton(card: Record<string, string>, label: string) {
  const blocks = JSON.parse(card["blocks"]!) as {
    elements?: { text: { text: string }; action_id: string; value: string }[];
  }[];
  const button = blocks
    .flatMap((block) => block.elements ?? [])
    .find(({ text }) => text.text === label);
  expect(button, label).toBeDefined();
  expect(button!.value).toMatch(/^fa:[a-f0-9]{24}$/);
  expect(button!.action_id).toBe(button!.value);
  return { type: "button", action_id: button!.action_id, value: button!.value };
}

slackTest(
  "Slack Activity Center follows managed sessions through a bridge restart",
  async ({
    s,
    spawn,
    start,
    stop,
    emit,
    slash,
    slashAcks,
    posts,
    edits,
    until,
    click,
    ephemeral,
    acks,
    slackMessage,
  }) => {
    const { task } = s.json(["ask", "max", "PRIVATE ACTIVITY PROMPT"]);
    const unlinked = {
      id: "unlinked",
      title: "PRIVATE ACTIVITY SESSION",
      cwd: "/private/activity-marker",
    };
    s.setScenario({ sessions: [unlinked] });
    const baseline = s.state();
    await start();
    emit({ ts: "981.1", channel: "D11", text: "/tomo activity", thread_ts: "980.1" });
    await until(() => ephemeral.some((post) => post["text"]?.includes("new message")));
    expect(slackMessage("981.1")).toBeNull();
    const shared = emit(
      { ts: "981.3", text: "<@UBOT> /tomo activity" },
      { is_ext_shared_channel: true },
    );
    await until(() => acks.includes(shared));
    expect(ephemeral).toHaveLength(1);
    expect(slackMessage("981.3")).toBeNull();
    const open = slash("/tomo", "activity", { channel_id: "D11" });
    await until(
      () => slashAcks.has(open) && posts.some((post) => post["text"]?.includes("Activity Center")),
    );
    const post = posts.findLast((item) => item["text"]?.includes("Activity Center"))!;
    const stamp = "900." + (posts.indexOf(post) + 1);
    const press = async (
      label: string,
      rendered = edits.filter((item) => item["ts"] === stamp).at(-1) ?? post,
    ) => {
      const count = edits.length;
      click(post, "allow", { actions: [activityButton(rendered, label)] });
      await until(() => edits.length > count);
    };
    await press("Find sessions");
    expect(edits.at(-1)?.["text"]).toContain("#" + task.id);
    expect(edits.at(-1)?.["text"]).not.toContain("PRIVATE ACTIVITY");
    await press("Follow #" + task.id);
    expect(s.json(["activity"]).followedCount).toBe(1);
    const watcher = spawn("activity", "--watch", "--json");
    const lines = watcher.stdout.getReader();
    const sample = async () => {
      const chunk = await lines.read();
      if (chunk.done) throw new Error("Activity watch ended early");
      return JSON.parse(new TextDecoder().decode(chunk.value));
    };
    try {
      expect(await sample()).toMatchObject({ groups: { recentlyFinished: [{ taskId: task.id }] } });
      s.setScenario({ sessions: [unlinked, { id: task.agentId, permission: true }] });
      await press("Refresh");
      expect(edits.at(-1)?.["text"]).toContain("Needs you / permission");
      expect(s.json(["activity"]).groups.needsYou).toMatchObject([
        { taskId: task.id, reason: "permission" },
      ]);
      expect(await sample()).toMatchObject({
        groups: { needsYou: [{ taskId: task.id, reason: "permission" }] },
      });
    } finally {
      watcher.kill();
      await watcher.exited;
      lines.releaseLock();
    }
    expect(s.state().messages).toEqual(baseline.messages);
    expect(s.state().answers).toEqual(baseline.answers);
    expect(s.state().inspected).toEqual(baseline.inspected);
    const old = JSON.parse(edits.at(-1)!["blocks"]!).find(
      (block: { type: string }) => block.type === "actions",
    ).elements[0];
    const revision = s.json(["activity"]).groups.needsYou[0].revision;
    await stop();
    await start();
    const editsBeforeRestart = edits.length;
    click(post, "allow", {
      actions: [{ type: "button", action_id: old.action_id, value: old.value }],
    });
    await until(
      () =>
        edits.length > editsBeforeRestart ||
        ephemeral.some((item) => item["text"]?.includes("card has expired")),
    );
    const refreshed = edits.slice(editsBeforeRestart).find((item) => item["ts"] === stamp);
    expect(refreshed).toBeDefined();
    expect(refreshed?.["text"]).toContain("Card refreshed. Choose an action again.");
    expect(refreshed?.["blocks"]).not.toContain(old.value);
    expect(refreshed?.["blocks"]).toMatch(/fa:[a-f0-9]{24}/);
    expect(s.json(["activity"]).groups.needsYou).toMatchObject([{ revision }]);
    s.setScenario({ sessions: [unlinked] });
    const { task: next } = s.json(["resume", String(task.id), "continue private activity"]);
    emit({ ts: "981.2", channel: "D11", text: "<@UBOT> /tomo activity" });
    await until(() =>
      posts.some(
        (item) => item["text"]?.includes("#" + next.id) && item["text"].includes("Watchlist"),
      ),
    );
    const reopened = posts.findLast((item) => item["text"]?.includes("Watchlist"))!;
    click(reopened, "allow", { actions: [activityButton(reopened, "Unfollow #" + next.id)] });
    await until(() => s.json(["activity"]).followedCount === 0);
    expect(reopened["thread_ts"]).toBeUndefined();
    expect(slackMessage("981.2")).toBeNull();
    writeFileSync(
      join(s.home, "commands.yaml"),
      "activity: {description: Custom activity prompt, target: max, prompt: 'custom marker $ARGUMENTS'}\n",
      { mode: 0o600 },
    );
    emit({ ts: "981.4", channel: "D11", text: "/activity retained" });
    await until(() =>
      s.state().messages.some((turn) => turn.prompt.includes("custom marker retained")),
    );
  },
);

slackTest(
  "Slack Activity stale Follow cannot retarget a task after CLI link",
  async ({ s, start, emit, posts, edits, until, click, ephemeral }) => {
    const { task } = s.json(["ask", "max", "repair this linked session"]);
    s.setScenario({ sessions: [{ id: "replacement-agent" }] });
    {
      using ledger = new Database(join(s.home, "friends.db"));
      ledger.run("UPDATE tasks SET status='failed' WHERE id=?", [task.id]);
    }
    await start();
    emit({ ts: "982.1", channel: "D11", text: "/tomo activity" });
    await until(() => posts.some((post) => post["text"]?.includes("Watchlist")));
    const card = posts.findLast((post) => post["text"]?.includes("Watchlist"))!;
    click(card, "allow", { actions: [activityButton(card, "Find sessions")] });
    await until(() => edits.some((edit) => edit["text"]?.includes("Find sessions")));
    const before = edits.at(-1)!;
    const action = activityButton(before, "Follow #" + task.id);
    expect(s.json(["link", String(task.id), "--agent", "replacement-agent"]).task.agentId).toBe(
      "replacement-agent",
    );

    const count = edits.length;
    click(card, "allow", { actions: [action] });
    await until(() => edits.length > count || ephemeral.length > 0);
    expect(s.json(["activity"]).followedCount).toBe(0);
    expect(edits.at(-1)).toMatchObject({
      ts: before["ts"],
      text: expect.stringContaining("The watchlist changed."),
    });
    expect(edits.at(-1)?.["blocks"]).not.toContain(action.value);
  },
);

slackTest(
  "Slack Activity uses canonical channel access for native and message controls",
  async ({
    start,
    emit,
    slash,
    slashAcks,
    ephemeral,
    until,
    posts,
    setChannelInfo,
    infoRequests,
  }) => {
    await start();
    for (const [i, info] of [
      { is_member: false },
      { is_member: true, is_archived: true },
      { is_member: true, is_ext_shared: true },
      { is_member: true },
      "error",
    ].entries()) {
      setChannelInfo(info as Record<string, boolean> | "error");
      const ephemeralBefore = ephemeral.length;
      const verifiedBefore = infoRequests();
      emit({ ts: "983." + (i + 1), text: "/tomo activity" });
      await until(() => infoRequests() > verifiedBefore || ephemeral.length > ephemeralBefore);
      const command = slash("/tomo", "activity");
      await until(() => slashAcks.has(command));
      const response = slashAcks.get(command)?.["text"];
      if (i < 3) {
        expect(response).toBeUndefined();
        expect(ephemeral.length).toBe(ephemeralBefore);
      } else if (i === 3) {
        expect(response).toContain("direct message");
        expect(ephemeral.slice(ephemeralBefore)).toMatchObject([
          { text: expect.stringContaining("direct message") },
        ]);
      } else {
        expect(response).toContain("Check the bot's connection");
        expect(ephemeral.length).toBe(ephemeralBefore);
      }
      expect(posts).toHaveLength(0);
    }
  },
);

slackTest(
  "Disabled Discord leaves paired files and plugin intact while Slack answers",
  async ({
    s,
    monitorEnv,
    command,
    spawn,
    discordDm,
    discordPosts,
    discordRequests,
    start,
    stop,
    slash,
    until,
    posts,
  }) => {
    const { discord } = experimental;
    monitorEnv["GETTOMO_EXPERIMENTAL"] = discord;
    await command(discord, "connect", "--owner", "777", "--dm", "max");
    s.json(["plugin", "install", "team-manager", "--from", demoPlugin(s.dir)]);
    const enable = ["plugin", "enable", "team-manager"];
    const channels = [...enable, "--channels"];
    await command(...channels, "slack," + discord);
    delete monitorEnv["GETTOMO_EXPERIMENTAL"];
    discordRequests.length = 0;
    // Keep real WAL sidecars present throughout the disabled commands and bridge runs.
    using paired = new Database(join(s.home, "discord.db"), { readwrite: true });
    paired.run("PRAGMA journal_mode=WAL");
    paired.query("SELECT count(*) FROM sqlite_master").get();
    const record = () => readFileSync(join(s.home, "plugins/team-manager/installed.json"));
    const bindings = () => JSON.parse(record().toString()).bindings;
    const snapshot = () =>
      Object.fromEntries(
        readdirSync(s.home)
          .filter((f) => f.startsWith("discord.db"))
          .map((f) => [f, readFileSync(join(s.home, f))]),
      );
    const before = snapshot();
    for (const file of ["discord.db", "discord.db-wal", "discord.db-shm"])
      expect(before[file]).toBeDefined();
    const refuse = async (args: string[], files = before) => {
      const originalRecord = record();
      const child = spawn(...args, "--json");
      const [status, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(status, err).toBe(2);
      expect(JSON.parse(out).error).toEqual({
        code: "usage",
        message: experimentalMessage.discord,
      });
      expect(record()).toEqual(originalRecord);
      expect(snapshot()).toEqual(files);
    };
    for (const action of [...Object.keys(CHANNEL_COMMANDS.discord), "setup"])
      await refuse([discord, action]);
    await refuse([...channels, discord]);
    await refuse([...channels, "slack," + discord]);

    const saved = bindings();
    expect(saved.discord).toBeTruthy();
    expect(saved.slack).toBeTruthy();
    await command("slack", "disconnect");
    await command("slack", "connect", "--owner", "U1", "--dm", "alex");
    const slack = openStore(s.home, "slack", true);
    const newPairing = slack.current()!.id;
    slack.close();
    expect(newPairing).not.toBe(saved.slack);
    for (const args of [enable, [...channels, "slack"]]) {
      await command(...args);
      expect(bindings()).toEqual({ slack: newPairing, discord: saved.discord });
      expect(snapshot()).toEqual(before);
      expect(discordRequests).toEqual([]);
    }
    const rebound = record();
    await start();
    slash("/tomo", "today", { channel_id: "D11" });
    await until(() => posts.some((p) => p["text"] === "Demo "));
    await Bun.sleep(3200);
    await stop();
    expect(discordRequests).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(record()).toEqual(rebound);
    try {
      const running = await command("bridge", "start", "--interval", "1");
      // Starting again in the same directory keeps the original environment.
      monitorEnv["GETTOMO_EXPERIMENTAL"] = discord;
      expect((await command("bridge", "start")).pid).toBe(running.pid);
      await Bun.sleep(3200);
    } finally {
      await command("bridge", "stop");
    }
    expect(discordRequests).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(record()).toEqual(rebound);

    // The carried pairing still routes plugin replies after a restart.
    try {
      await command("bridge", "start", "--interval", "1");
      await discordDm("/tomo today carried");
      await until(() => discordPosts.some((post) => post.content.includes("Demo carried")));
    } finally {
      await command("bridge", "stop");
    }

    await command(...channels, "slack");
    expect(bindings()).toEqual({ slack: newPairing });
    await command(...channels, discord);
    expect(bindings()).toEqual({ discord: saved.discord });
    delete monitorEnv["GETTOMO_EXPERIMENTAL"];
    discordRequests.length = 0;
    const discordOnly = snapshot();
    await refuse(enable, discordOnly);
    const custom = join(s.home, "commands.yaml");
    writeFileSync(custom, "today: {description: Review, target: max, prompt: Check}\n", {
      mode: 0o600,
    });
    await refuse([...channels, discord], discordOnly);
    await refuse(enable, discordOnly);
    unlinkSync(custom);
    writeFileSync(join(s.home, "plugins/team-manager/worker.js"), "changed worker");
    await refuse(enable, discordOnly);
    expect(discordRequests).toEqual([]);
  },
);

slackTest(
  "Slack Activity observes a Discord unfollow in the same home",
  async ({
    s,
    start,
    emit,
    click,
    posts,
    edits,
    until,
    command,
    discordDm,
    discordPosts,
    discordClick,
    monitorEnv,
  }) => {
    monitorEnv["GETTOMO_EXPERIMENTAL"] = experimental.discord;
    await command("discord", "connect", "--owner", "777", "--dm", "max");
    const { task } = s.json(["ask", "max", "Inspect the shared Activity queue"]);
    await start();
    emit({ ts: "994.1", channel: "D11", text: "/tomo activity" });
    await until(() => posts.some((post) => post["text"]?.includes("Watchlist (0)")));
    const card = posts.find((post) => post["text"]?.includes("Watchlist (0)"))!;
    const stamp = "900." + (posts.indexOf(card) + 1);
    const clickLatest = (label: string) => {
      const source = edits.filter((edit) => edit["ts"] === stamp).at(-1) ?? card;
      click(card, "allow", { actions: [activityButton(source, label)] });
    };
    clickLatest("Find sessions");
    await until(() => edits.some((item) => item["text"]?.includes("Find sessions · Paseo")));
    clickLatest("Follow #" + task.id);
    await until(() => edits.at(-1)?.["blocks"]?.includes("Unfollow #" + task.id) === true);
    expect(s.json(["activity"]).followedCount).toBe(1);
    await discordDm("/tomo activity");
    await until(() => discordPosts.some((p) => p.content.includes("Watchlist (1)")));
    const observed = discordPosts.find((p) => p.content.includes("Watchlist (1)"))!;
    expect(observed.content).toContain("Recently finished (1)");
    discordClick(observed, "Unfollow #" + task.id);
    await until(() => observed.content.includes("Watchlist (0)"));

    expect(s.json(["activity"]).followedCount).toBe(0);
    clickLatest("Back to Activity");
    await until(() => edits.at(-1)?.["text"]?.includes("Watchlist (0)") === true);
    expect(edits.at(-1)?.["text"]).toContain("Recently finished (0)");
  },
);

slackTest(
  "plugin coverage only reports actionable owner DM permissions for the matching task",
  async ({ s, start, command, slash, posts, until, edits, emit, acked }) => {
    const { task } = s.json(["ask", "max", "review", "--no-wait"]);
    const requests = ["one", "two", "question"].map((id) => ({
      id,
      name: "Read",
      kind: id === "question" ? "question" : "tool",
    }));
    s.setScenario({ sessions: [{ id: task.agentId, permission: true, requests }] });
    s.json(["plugin", "install", "team-manager", "--from", demoPlugin(s.dir)]);
    s.json(["plugin", "enable", "team-manager", "--channels", "slack"]);
    await command("slack", "approvals", "on");
    await start();
    await until(() => posts.some((p) => p["blocks"]?.includes("2 pending")));
    const check = async (id: number, expected: string[]) => {
      const count = posts.length;
      slash(
        "/tomo",
        "today coverage " +
          JSON.stringify({
            host: task.host,
            agent: task.agentId,
            task: id,
            requests: ["one", "two", "question", "other"],
          }),
        { channel_id: "D11" },
      );
      await until(() => posts.length > count);
      expect(posts.at(-1)?.["text"]).toBe("Covered " + JSON.stringify(expected));
    };
    await check(task.id, ["one", "two"]);
    await check(task.id + 1, []);
    s.setScenario({
      sessions: [
        {
          id: task.agentId,
          permission: true,
          requests: [{ id: "other", kind: "tool", name: "Write" }, ...requests],
        },
      ],
    });
    await until(() => edits.some((e) => e["blocks"]?.includes("3 pending")));
    expect(edits.at(-1)?.["blocks"]).toContain("requests Read.");
    await check(task.id, ["one", "two", "other"]);
    const removed = { channel: "D11", subtype: "message_deleted", deleted_ts: "900.1" };
    emit(removed, { team_id: "T2" });
    await until(acked);
    await check(task.id, ["one", "two", "other"]);
    emit(removed);
    await until(acked);
    await check(task.id, []);
    await command("slack", "approvals", "off");
    await check(task.id, []);
  },
);

slackTest(
  "plugin shares verified DMs, scopes replies and leaves inbox working after worker failure",
  async ({ s, start, slash, posts, emit, until }) => {
    const dir = demoPlugin(s.dir);
    s.json(["plugin", "install", "team-manager", "--from", dir]);
    s.json(["plugin", "enable", "team-manager", "--channels", "slack"]);
    await start();
    slash("/tomo", "today", { channel_id: "D11", user_id: "U2" });
    slash("/tomo", "today", { channel_id: "D11" });
    await until(() => posts.some((p) => p["text"] === "Demo "));
    const root = "900." + (1 + posts.findIndex((p) => p["text"] === "Demo "));
    emit({ channel: "D11", ts: "821.1", thread_ts: root, text: "hello" });
    await until(() => posts.some((p) => p["text"] === "Demo hello"));
    expect(posts.filter((p) => p["text"] === "Demo ")).toHaveLength(1);
    emit({ channel: "D11", ts: "821.2", thread_ts: root, text: "crash" });
    await Bun.sleep(150);
    slash("/tomo", "inbox", { channel_id: "D11" });
    await until(() => posts.some((p) => p["text"]?.includes("Needs you")));
    expect(s.state().messages).toHaveLength(0);
  },
);

const briefingButton = (rows: any[], label: string) => {
  const result = rows
    .flatMap((b) => b.elements ?? [])
    .find((b) => b.type === "button" && b.text.text === label);
  expect(result?.value).toMatch(/^fp:[a-f0-9]+$/);
  return result;
};

if (process.env["GETTOMO_TEST_GITHUB_REVIEW"] === "1")
  slackTest(
    "GitHub review asks the host before reading again after disable",
    async ({ s, start, slash, posts, until, click }) => {
      const dir = join(s.dir, "review");
      mkdirSync(dir);
      const dist = join(import.meta.dir, "../../plugins/github-review/dist");
      const requests = join(s.dir, "reads.log"),
        release = join(s.dir, "release");
      writeFileSync(join(dir, "package.json"), readFileSync(join(dist, "package.json")));
      writeFileSync(
        join(dir, "worker.js"),
        `
 import { appendFileSync as recordRead, existsSync as released } from "node:fs";
 globalThis.fetch=async(url,opts)=>{
   recordRead(${JSON.stringify(requests)},url+"\\n");
   if(!url.includes("/pulls?"))return Response.json({}, {status:404});
   while(!released(${JSON.stringify(release)}))await Bun.sleep(5);
   return Response.json([{number:42,state:"open",head:{sha:"a".repeat(40)},base:{ref:"main",sha:"b".repeat(40),repo:{full_name:"octo/example"}}}]);
 };
 ` + readFileSync(join(dist, "worker.js"), "utf8"),
      );
      s.json(["plugin", "install", "github-review", "--from", dir]);
      s.json(["plugin", "enable", "github-review", "--channels", "slack"]);
      await start();
      slash("/tomo", "prs octo/example", { channel_id: "D11" });
      await until(() => posts.some((p) => p["blocks"]?.includes("Allow this review")));
      const card = posts.find((p) => p["blocks"]?.includes("Allow this review"))!;
      click(card, "allow", {
        actions: [briefingButton(JSON.parse(card["blocks"]!), "Allow this review")],
      });
      await until(() => existsSync(requests));
      s.json(["plugin", "disable", "github-review"]);
      writeFileSync(release, "ok");
      await Bun.sleep(300);
      const reads = readFileSync(requests, "utf8").trim().split("\n");

      expect(reads).toHaveLength(1);
    },
  );

if (process.env["GETTOMO_TEST_GITHUB_REVIEW"] === "1")
  slackTest(
    "GitHub review asks the owner once and only reads the chosen repo on the same Slack card",
    async ({ s, start, slash, posts, edits, click, until, acked }) => {
      const dir = join(s.dir, "review");
      mkdirSync(dir);
      const dist = join(import.meta.dir, "../../plugins/github-review/dist");
      const requests = join(s.dir, "requests.log");
      writeFileSync(join(dir, "package.json"), readFileSync(join(dist, "package.json")));
      writeFileSync(
        join(dir, "worker.js"),
        `
        import { appendFileSync as recordRead } from "node:fs";
        globalThis.fetch=async(url,opts)=>{
          recordRead(${JSON.stringify(requests)},String(opts.method)+" "+url+"\\n");
          if(!String(url).startsWith("https://api.github.com/repos/octo/example/"))throw Error("wrong repo");
          return Response.json([]);
        };
      ` + readFileSync(join(dist, "worker.js"), "utf8"),
      );
      s.json(["plugin", "install", "github-review", "--from", dir]);
      s.json(["plugin", "enable", "github-review", "--channels", "slack"]);
      await start();
      slash("/tomo", "prs octo/example", { channel_id: "D11", user_id: "U2" });
      slash("/tomo", "prs octo/denied", { channel_id: "D11" });
      await until(() => posts.some((p) => p["blocks"]?.includes("octo/denied")));
      const denied = posts.find((p) => p["blocks"]?.includes("octo/denied"))!;
      click(denied, "allow", { actions: [briefingButton(JSON.parse(denied["blocks"]!), "Deny")] });
      await until(() => edits.some((e) => e["text"]?.includes("Review closed")));
      expect(existsSync(requests)).toBe(false);
      slash("/tomo", "prs octo/example", { channel_id: "D11" });
      await until(() => posts.some((p) => p["blocks"]?.includes("octo/example")));
      const card = posts.find((p) => p["blocks"]?.includes("octo/example"))!;
      const press = (label: string, extra = {}) =>
        click(card, "allow", {
          actions: [briefingButton(JSON.parse(card["blocks"]!), label)],
          ...extra,
        });
      expect(card["text"]).toContain("octo/example");
      expect(existsSync(requests)).toBe(false);
      press("Allow this review", { user: { id: "U2" } });
      await until(acked);
      expect(existsSync(requests)).toBe(false);
      press("Allow this review");
      press("Allow this review");
      await until(() => acked() && edits.some((e) => e["text"]?.includes("No open PRs")));
      expect(readFileSync(requests, "utf8").trim().split("\n")).toEqual([
        "GET https://api.github.com/repos/octo/example/pulls?state=open&per_page=100",
      ]);
      expect(posts.filter((p) => p["blocks"]?.includes("octo/example"))).toHaveLength(1);
      expect(edits.at(-1)?.["ts"]).toBe("900." + (posts.indexOf(card) + 1));
      expect(s.state().messages).toHaveLength(0);
    },
  );

if (process.env["GETTOMO_TEST_GITHUB_REVIEW"] === "1")
  slackTest(
    "GitHub review asks for evidence only when the owner selects a PR on the approved card",
    async ({ s, start, slash, posts, edits, click, until, acked }) => {
      const { checkStatus, checkConclusion } = await import(
        "../../plugins/github-review/src/github.ts"
      );
      const passed = { status: checkStatus.completed, conclusion: checkConclusion.success };
      const dir = join(s.dir, "review");
      mkdirSync(dir);
      const dist = join(import.meta.dir, "../../plugins/github-review/dist");
      const requests = join(s.dir, "reads.log");
      writeFileSync(join(dir, "package.json"), readFileSync(join(dist, "package.json")));
      writeFileSync(
        join(dir, "worker.js"),
        `
        import { appendFileSync as recordRead } from "node:fs";
        {
          const repo={full_name:"octo/example"}, head={sha:"a".repeat(40)}, base={ref:"main",sha:"b".repeat(40),repo};
          const pr={number:42,state:"open",title:"Sample",head,base,mergeable:true,merge_commit_sha:"c".repeat(40)};
          // Draft #42 sorts behind five other PRs despite arriving first from GitHub.
          const pulls=[{...pr,draft:true},...Array.from({length:5},(_,i)=>({...pr,number:50+i}))];
          const pass=${JSON.stringify(passed)};
          const skipped={...pass,conclusion:${JSON.stringify(checkConclusion.skipped)}};
          const checks=[pass,pass,pass,skipped,skipped].map(result=>({...result,head_sha:head.sha}));
          const run={...pass,id:17,workflow_id:7,run_attempt:2,path:".github/workflows/ci.yml",event:"pull_request",
            run_started_at:"2026-12-10T12:20:00Z",
            repository:repo,head_sha:head.sha,created_at:"2026-12-10T12:00:00Z",pull_requests:[pr]};
          const job={...pass,id:51,run_id:17,run_attempt:2,head_sha:head.sha,name:"verify",
            steps:[{...pass,number:3,name:"Consumer tests"}]};
          globalThis.fetch=async(url,opts)=>{
            recordRead(${JSON.stringify(requests)},opts.method+" "+url+"\\n");
            const path=new URL(url).pathname.slice("/repos/octo/example/".length);
            if(path==="pulls")return Response.json(pulls);
            const detail=pulls.find(p=>path==="pulls/"+p.number);
            if(detail)return Response.json(detail);
            if(path==="branches/main")return Response.json({name:"main",commit:{sha:base.sha},protected:false});
            if(path==="commits/"+head.sha+"/check-runs")return Response.json({total_count:checks.length,check_runs:checks});
            if(path==="commits/"+head.sha+"/status")return Response.json({sha:head.sha,total_count:0,statuses:[],state:${JSON.stringify(checkStatus.pending)}});
            if(path==="actions/runs")return Response.json({total_count:1,workflow_runs:[run]});
            if(path==="actions/runs/17/attempts/2/jobs")return Response.json({total_count:1,jobs:[job]});
            if(path==="git/commits/"+pr.merge_commit_sha)return Response.json({sha:pr.merge_commit_sha,parents:[base,head]});
            return Response.json([]);
          };
        }
      ` + readFileSync(join(dist, "worker.js"), "utf8"),
      );
      s.json(["plugin", "install", "github-review", "--from", dir]);
      s.json(["plugin", "enable", "github-review", "--channels", "slack"]);
      await start();
      slash("/tomo", "prs octo/example", { channel_id: "D11" });
      await until(() => posts.some((p) => p["blocks"]?.includes("Allow this review")));
      const card = posts.find((p) => p["blocks"]?.includes("Allow this review"))!;
      const latest = () => edits.at(-1) ?? card;
      const press = (label: string, extra = {}) =>
        click(card, "allow", {
          actions: [briefingButton(JSON.parse(latest()["blocks"]!), label)],
          ...extra,
        });
      const reads = () => readFileSync(requests, "utf8").trim().split("\n");
      press("Allow this review");
      await until(() => latest()["blocks"]?.includes("Refresh status") === true);
      expect(latest()["blocks"]).toContain("3 passed, 2 skipped");
      const initial = reads();
      expect(initial.some((url) => url.includes("/actions/"))).toBe(false);
      const button = "Test evidence #42";
      expect(latest()["blocks"]).not.toContain(button);
      press("Next");
      await until(() => latest()["blocks"]?.includes(button) === true);
      expect(reads()).toEqual(initial);
      press(button, { user: { id: "U2" } });
      await until(acked);
      expect(reads()).toEqual(initial);
      press(button);
      press(button);
      await until(() => latest()["blocks"]?.includes("Back to review") === true);
      const detail = latest()["blocks"]!;
      expect(detail).toContain("Consumer tests");
      expect(detail).toContain("Checkout unverified");
      expect(detail).toContain("attempt 2");
      expect(detail).toMatch(/"type":"(?:markdown|mrkdwn)"/);
      expect(detail).toContain("https://github.com/octo/example/actions/runs/17/job/51");
      expect(detail).not.toContain("Already covered");
      const inspected = reads();
      expect(
        inspected.every((url) => url.startsWith("GET https://api.github.com/repos/octo/example/")),
      ).toBe(true);
      expect(inspected).toHaveLength(initial.length + 6);
      expect(inspected.filter((url) => url.includes("/attempts/2/jobs"))).toHaveLength(1);
      press("Back to review");
      await until(() => latest()["blocks"]?.includes(button) === true);
      press("End review");
      await until(() => latest()["text"]?.includes("Review closed") === true);
      expect(reads()).toEqual(inspected);
      expect(edits.every((e) => e["ts"] === "900." + (posts.indexOf(card) + 1))).toBe(true);
      expect(s.state().messages).toHaveLength(0);
    },
  );

if (process.env["GETTOMO_TEST_TEAM_MANAGER"] === "1")
  slackTest(
    "Team Manager morning reminders stay reachable on the original Slack card when coverage returns",
    async ({ s, start, command, posts, edits, click, until, answers }) => {
      const { task } = s.json(["ask", "max", "review", "--no-wait"]);
      s.setScenario({
        sessions: [
          { id: task.agentId, permission: true, request: { id: "A", kind: "tool", name: "Read" } },
        ],
      });
      // Scripted sessions lack Paseo request IDs. Supply just the inventory
      // and accelerate the scan, keeping the host, coverage and Slack actions real.
      const pkg = join(import.meta.dir, "../../plugins/team-manager/dist");
      const dir = join(s.dir, "manager");
      mkdirSync(dir);
      const entry = join(dir, "inventory.js");
      const inventory = {
        sessions: [task.agentId, "other"].map((agentId, i) => ({
          agentId,
          host: task.host,
          title: i ? "Billing" : "Signup",
          requestIds: [i ? "B" : "A"],
          status: "permission",
          updatedAt: new Date(Date.now() - i * 1000).toISOString(),
        })),
        tasks: [{ task }],
      };
      writeFileSync(
        entry,
        "console.log(JSON.stringify(" + JSON.stringify(inventory) + "[process.argv[2]] ?? []))",
      );
      writeFileSync(
        join(dir, "worker.js"),
        'self.addEventListener("message", e => { if(e.data.kind === "init") e.data.entry = ' +
          JSON.stringify(entry) +
          "; });\n" +
          "const interval = self.setInterval; self.setInterval = (fn, ms) => interval(fn, ms === 60000 ? 1000 : ms);\n" +
          readFileSync(join(pkg, "worker.js"), "utf8"),
      );
      writeFileSync(join(dir, "package.json"), readFileSync(join(pkg, "package.json")));
      s.json(["plugin", "install", "team-manager", "--from", dir]);
      s.json(["plugin", "enable", "team-manager", "--channels", "slack"]);
      const file = join(s.home, "plugins", "team-manager", "data", "state.json");
      writeFileSync(
        file,
        JSON.stringify({
          sent: { slack: "2099-01-01" },
          alerts: {},
          started: {},
          reviewed: [],
          deferred: {},
          priorities: [],
          backlog: [],
        }),
      );
      const pending = () => JSON.parse(readFileSync(file, "utf8")).pendingSlack?.length;
      await command("slack", "approvals", "off");
      await start();
      const reminders = () => posts.filter((p) => p["text"]?.includes("Waiting for your decision"));
      await until(() => reminders().length === 1);
      const card = reminders()[0]!;
      expect(card["text"]).toContain("Signup");
      const stamp = "900." + (posts.indexOf(card) + 1);
      const pages = () => edits.filter((e) => e["ts"] === stamp);
      const navigate = async (label: string) => {
        const current = pages();
        const blocks = JSON.parse((current.at(-1) ?? card)["blocks"]!);
        click(card, "allow", { actions: [briefingButton(blocks, label)] });
        await until(() => pages().length > current.length);
        return pages().at(-1)!["text"];
      };
      await command("slack", "approvals", "on");
      await until(() => pending() === 1);
      expect(await navigate("Next")).toContain("1 of 1");
      await command("slack", "approvals", "off");
      await until(() => pending() === 2);
      expect(await navigate("Refresh list")).toContain("Billing");
      expect(await navigate("Next")).toContain("Signup");
      expect(reminders()).toHaveLength(1);
      expect(answers()).toEqual([]);
    },
  );

if (process.env["GETTOMO_TEST_TEAM_MANAGER"] === "1")
  slackTest(
    "Team Manager morning report shares one plan and deduplicates Slack and Discord claims",
    async ({
      s,
      posts,
      rejectMarkdown,
      homes,
      edits,
      start,
      stop,
      until,
      emit,
      click,
      command,
      discordPosts,
      discordDm,
      monitorEnv,
    }) => {
      monitorEnv["GETTOMO_EXPERIMENTAL"] = experimental.discord;
      await command("discord", "connect", "--owner", "777", "--dm", "max");
      const pkg = join(import.meta.dir, "../../plugins/team-manager/dist");
      const dir = join(s.dir, "manager");
      mkdirSync(dir);
      const morning = Date.parse("2026-12-28T01:00:00Z");
      const clock = join(dir, "now");
      writeFileSync(clock, String(morning));
      writeFileSync(
        join(dir, "worker.js"),
        'import {readFileSync as readClock} from "node:fs"; Date.now = () => Number(readClock(' +
          JSON.stringify(clock) +
          ',"utf8"));\n' +
          readFileSync(join(pkg, "worker.js"), "utf8"),
      );
      writeFileSync(join(dir, "package.json"), readFileSync(join(pkg, "package.json")));
      const titles = [
        "Check signup",
        "Review slow checkout",
        "Update SDK docs",
        "Publish build",
        "Deploy to production",
      ];
      const reviews = titles.map((title, index) => ({
        index,
        category: index === 3 ? "release" : "ready",
        action: title,
        reason: "Unblocks launch",
        priority: index,
      }));
      s.setScenario({
        sessions: titles.map((title, i) => ({
          title,
          id: "direct" + i,
          status: "closed",
          attention: true,
          updatedAt: new Date(morning - i - 1000).toISOString(),
        })),
        replies: [
          {
            match:
              '"index":0,"project":"' + s.dir.split("/").at(-1) + '","title":"Update SDK docs"',
            text: JSON.stringify([{ ...reviews[2], index: 0 }]),
          },
          {
            match: "Team Manager priority review",
            text: JSON.stringify([
              { number: 999, why: "Unknown item" },
              { number: 5, why: "Production scope affects both projects." },
              { number: 5, why: "Duplicate pick" },
              { number: 4, why: "Review evidence before publishing." },
              { number: 1, why: "Unblocks launch" },
            ]),
          },
          { match: "Team Manager assessment", text: JSON.stringify(reviews) },
          { match: "", text: "Done." },
        ],
      });
      s.json(["plugin", "install", "team-manager", "--from", dir]);
      await command("plugin", "enable", "team-manager", "--channels", "slack,discord");
      const baseline = join(s.home, "plugins", "team-manager", "data", "baseline.json");
      writeFileSync(baseline, JSON.stringify({ start: "2026-12-28" }), { mode: 0o600 });
      await start();
      const report = () =>
        posts.findIndex((p) => p["blocks"]?.includes("Production scope affects both projects."));
      await until(
        () => report() >= 0 && discordPosts.some((p) => p.content.includes("Check signup")),
      );
      const discordReport = discordPosts.find((p) => p.content.includes("Check signup"))!;
      expect(discordReport.content).toContain("3. Update SDK docs");
      expect(discordReport.content).toContain("Release readiness unverified");
      expect(discordReport.content).not.toContain("Ready for release review");
      expect(discordReport.content).toContain("Unblocks launch");
      expect(s.json(["run", "list"])).toHaveLength(0);
      emit({
        channel: "D11",
        ts: "953.1",
        thread_ts: "900." + (report() + 1),
        text: "Start 4 and 5",
      });
      await until(() =>
        posts.some((p) => p["text"]?.includes("Skipped 4") && p["text"]?.includes("Skipped 5")),
      );
      const card = posts[report()]!;
      const blocks = JSON.parse(card["blocks"]!);
      expect(blocks[0].type).toBe("markdown");
      expect(blocks[0].text).toContain("☀️ Good morning.");
      expect(blocks[0].text).toContain("- 🟠 **Decision**");
      expect(blocks[0].text).toContain("- 💡 **Why now**");
      expect(blocks[0].text).toContain("Deploy to production");
      expect(card["text"]).not.toContain("**");
      expect(card["text"]).toContain("Production scope affects both projects.");
      expect(card["text"]).not.toMatch(/Duplicate pick|Unknown item/);
      expect(
        blocks
          .flatMap((b: any) => b.elements ?? [])
          .filter((b: any) => b.type === "button" && b.text.text.startsWith("Review #"))
          .map((b: any) => b.text.text),
      ).toEqual(["Review #5"]);
      expect(card["text"]).toContain("Priority 1 of 3");
      expect(card["text"]).not.toContain("Unblocks launch");
      expect(card["blocks"]).not.toContain("Check signup");
      expect(card["text"]).not.toContain("Start all ready work");
      const originalPosts = posts.length;
      const navigate = async (label: string) => {
        const count = edits.length;
        const current = JSON.parse((edits.at(-1) ?? card)["blocks"]!);
        click(card, "allow", { actions: [briefingButton(current, label)] });
        await until(() => edits.length === count + 1);
        expect(edits.at(-1)!["ts"]).toBe("900." + (report() + 1));
        expect(posts).toHaveLength(originalPosts);
      };
      await navigate("Next");
      expect(JSON.parse(edits.at(-1)!["blocks"]!)[0].text).toContain("- 💡 **Why now**");
      expect(edits.at(-1)!["text"]).toContain("Priority 2 of 3");
      expect(edits.at(-1)!["text"]).toContain("Review evidence before publishing.");
      expect(edits.at(-1)!["text"]).not.toContain("Check signup");
      rejectMarkdown();
      await navigate("Review #4");
      const fallback = JSON.parse(edits.at(-1)!["blocks"]!);
      expect(fallback[0]).toMatchObject({
        type: "section",
        text: { type: "mrkdwn", verbatim: true },
      });
      expect(fallback[0].text.text).toContain("*Publish build*");
      await navigate("Mark reviewed");
      expect(edits.at(-1)!["text"]).toContain("Priority 3 of 3");
      expect(edits.at(-1)!["text"]).toContain("Check signup");
      expect(s.json(["run", "list"])).toHaveLength(0);
      await navigate("Overview");
      await navigate("Ready (3)");
      await until(() => edits.some((e) => e["text"]?.includes("Update SDK docs")));
      expect(edits.at(-1)!["ts"]).toBe("900." + (report() + 1));
      const home = { type: "app_home_opened", tab: "home", channel: "D11" };
      emit({ ...home, user: "U2" });
      emit({ ...home, tab: "messages" });
      emit(home, { team_id: "T2" });
      emit(home);
      await until(() => homes.length > 0);
      expect(homes.map((h) => h.user)).toEqual(["U1"]);
      expect(JSON.stringify(homes[0]!.blocks)).toContain("🟢 3 ready");
      expect(
        homes[0]!.blocks.some(
          (b) =>
            b.text?.type === "mrkdwn" &&
            b.text.verbatim === true &&
            b.text.text.includes("*Deploy to production*"),
        ),
      ).toBe(true);
      const act = (label: string, user = "U1", view = "V1") =>
        click(card, "allow", {
          user: { id: user },
          channel: undefined,
          message: undefined,
          container: { type: "view", view_id: view },
          view: { id: view, type: "home", app_id: "A1" },
          actions: [briefingButton(homes.at(-1)!.blocks, label)],
        });
      act("Ready (3)", "U2");
      act("Ready (3)", "U1", "V2");
      act("Ready (3)");
      await until(() => homes.length === 2);
      act("Select #1");
      await until(() => homes.length === 3);
      act("Select #2");
      await until(() => homes.length === 4);
      expect(s.json(["run", "list"])).toHaveLength(0);
      act("Start selected (2)");
      act("Start selected (2)");
      await until(() => homes.length === 6);
      expect(JSON.stringify(homes.at(-1))).toContain("run #");
      expect(s.json(["run", "list"])).toHaveLength(2);
      await navigate("Open #3");
      await navigate("Defer to Monday");
      expect(edits.at(-1)!["text"]).toContain("Deferred 3");
      emit(home);
      await until(() => homes.length === 7);
      expect(JSON.stringify(homes.at(-1))).toContain("0 ready");
      act("Log today");
      await until(() => homes.length === 8);
      act("0");
      await until(() => homes.length === 9);
      act("Within 3 min");
      await until(() => homes.length === 10);
      expect(JSON.stringify(homes.at(-1))).toContain("0 manual checks");
      expect(s.json(["run", "list"])).toHaveLength(2);
      const text = "Start 1 and 2. Defer 3 until next week.";
      emit({ channel: "D11", ts: "954.1", text, thread_ts: "900." + (report() + 1) });
      await discordDm(text, discordReport.id);
      await until(
        () =>
          posts.some((p) => p["text"]?.includes("Already claimed 1")) &&
          discordPosts.some((p) => p.content.includes("Already claimed 1")),
      );
      await stop();
      const runs = s.json(["run", "list"]);
      expect(runs).toHaveLength(2);
      expect(JSON.stringify(runs)).toContain("Check signup");
      expect(JSON.stringify(runs)).toContain("Review slow checkout");
      expect(JSON.stringify(runs)).not.toMatch(
        /Update SDK docs|Publish build|Deploy to production/,
      );
      await start();
      await Bun.sleep(1300);
      expect(posts.filter((p) => p["text"]?.includes("Good morning"))).toHaveLength(1);
      emit({ channel: "D11", ts: "954.2", thread_ts: "900." + (report() + 1), text: "Start 3" });
      await until(() => posts.some((p) => p["text"]?.includes("Skipped 3")));
      expect(s.json(["run", "list"])).toHaveLength(2);
      await stop();
      writeFileSync(clock, String(morning + 7 * 86400000));
      await start();
      await until(() => posts.some((p) => p["text"]?.includes("2027-01-04")));
      const monday = posts.findIndex((p) => p["text"]?.includes("2027-01-04"));
      expect(posts[monday]!["text"]).toContain("1/7 days logged");
      const summary = JSON.parse(readFileSync(baseline, "utf8"));
      expect(summary.days["2026-12-28"]).toMatchObject({
        checks: 0,
        within: true,
        delivered: true,
        starts: 2,
      });
      expect(summary.days["2027-01-04"]).toBeUndefined();
      emit({
        channel: "D11",
        ts: "954.3",
        thread_ts: "900." + (monday + 1),
        text: "Start all ready work",
      });
      await until(() => posts.some((p) => p["text"]?.includes("run #3")));
      expect(s.json(["run", "list"])).toHaveLength(3);
    },
  );

if (process.env["GETTOMO_TEST_TEAM_MANAGER"] === "1")
  slackTest(
    "Team Manager morning command during slow analysis acknowledges and collects once",
    async ({ s, start, slash, acks, posts, until, edits, click }) => {
      const dir = join(s.dir, "manager-delay");
      const pkg = join(import.meta.dir, "../../plugins/team-manager/dist");
      mkdirSync(dir);
      const morning = Date.parse("2026-12-28T01:00:00Z");
      writeFileSync(
        join(dir, "worker.js"),
        "Date.now=()=>" + morning + ";\n" + readFileSync(join(pkg, "worker.js"), "utf8"),
      );
      writeFileSync(join(dir, "package.json"), readFileSync(join(pkg, "package.json")));
      const scenario = {
        sessions: [
          {
            id: "outside",
            title: "Sign in",
            status: "closed",
            attention: true,
            updatedAt: new Date(morning - 500).toISOString(),
          },
        ],
        replies: [
          {
            match: "Team Manager assessment",
            text: JSON.stringify([
              {
                index: 0,
                category: "ready",
                action: "Check login",
                reason: "Unblocks rollout",
                priority: 0,
              },
            ]),
          },
        ],
      };
      s.setScenario({ ...scenario, awaitDelayMs: 2200, faults: { await: "timeout" } });
      s.json(["plugin", "install", "team-manager", "--from", dir]);
      s.json(["plugin", "enable", "team-manager", "--channels", "slack"]);
      writeFileSync(
        join(s.home, "plugins", "team-manager", "data", "fallback.json"),
        JSON.stringify({ agent: "max", model: "codex/gpt-6.2-sol" }),
        { mode: 0o600 },
      );
      await start();
      await until(() => s.state().messages.length === 1);
      const id = slash("/tomo", "today", { channel_id: "D11" });
      const repeat = slash("/tomo", "today", { channel_id: "D11" });
      await until(() => acks.includes(id) && acks.includes(repeat));
      await Bun.sleep(1000);
      expect(posts.filter((p) => p["text"]?.includes("Preparing"))).toHaveLength(1);
      s.setScenario(scenario);
      await until(() => posts.some((p) => p["text"]?.includes("Check login")));
      await Bun.sleep(200);
      expect(posts.filter((p) => p["text"]?.includes("Good morning"))).toHaveLength(1);
      expect(s.state().messages).toHaveLength(1);
      const card = posts.find((p) => p["text"]?.includes("Check login"))!;
      const choose = (label: string) => {
        const blocks = JSON.parse((edits.at(-1) ?? card)["blocks"]!);
        click(card, "allow", { actions: [briefingButton(blocks, label)] });
      };
      choose("Overview");
      await until(() => edits.length === 1);
      choose("Ready (1)");
      await until(() => edits.length === 2);
      choose("Select #1");
      await until(() => edits.length === 3);
      expect(edits.at(-1)!["text"]).toContain("Selected for @engineering");
      slash("/tomo", "today refresh", { channel_id: "D11" });
      await until(() => posts.some((p) => p !== card && p["text"]?.includes("Check login")));
      choose("Start selected (1)");
      await until(() => edits.length === 4);
      expect(edits.at(-1)!["text"]).toContain("The plan has changed. No action taken.");
      expect(s.json(["run", "list"])).toHaveLength(0);
    },
  );

if (process.env["GETTOMO_TEST_TEAM_MANAGER"] === "1")
  slackTest(
    "Team Manager morning backs off across batches and refreshes after an explicit quota response",
    async ({ s, start, slash, posts, until }) => {
      const dir = join(s.dir, "manager-quota");
      const pkg = join(import.meta.dir, "../../plugins/team-manager/dist");
      mkdirSync(dir);
      const morning = Date.parse("2026-12-28T01:00:00Z");
      writeFileSync(
        join(dir, "worker.js"),
        "Date.now=()=>" + morning + ";\n" + readFileSync(join(pkg, "worker.js"), "utf8"),
      );
      writeFileSync(join(dir, "package.json"), readFileSync(join(pkg, "package.json")));
      s.setScenario({
        sessions: Array.from({ length: 15 }, (_, i) => ({
          id: "quota-" + i,
          title: "New work " + i,
          status: "closed",
          attention: true,
          updatedAt: new Date(morning - 100 - i).toISOString(),
        })),
        replies: [
          {
            match: "Team Manager assessment",
            text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 36h24m24s.",
          },
        ],
      });
      s.json(["plugin", "install", "team-manager", "--from", dir]);
      s.json(["plugin", "enable", "team-manager", "--channels", "slack"]);
      await start();
      const reports = () => posts.filter((p) => p["text"]?.includes("Model quota"));
      await until(() => reports().length === 1);
      expect(reports()[0]!["text"]).toContain("15 unassessed");
      expect(reports()[0]!["text"]).toContain("0 need you");
      expect(s.state().messages).toHaveLength(1);
      slash("/tomo", "today refresh", { channel_id: "D11" });
      await until(() => reports().length === 2);
      expect(s.state().messages).toHaveLength(1);
      const config = join(s.home, "plugins", "team-manager", "data", "fallback.json");
      writeFileSync(config, JSON.stringify({ agent: "max", model: "codex/different-model" }), {
        mode: 0o600,
      });
      slash("/tomo", "today refresh", { channel_id: "D11" });
      await until(() => reports().length === 3);
      expect(reports()[2]!["text"]).toContain("Backup unavailable");
      expect(s.state().messages).toHaveLength(1);
      writeFileSync(config, JSON.stringify({ agent: "max", model: "codex/gpt-6.2-sol" }));
      slash("/tomo", "today refresh", { channel_id: "D11" });
      await until(() => reports().length === 4);
      expect(reports()[3]!["text"]).toContain("both models");
      expect(s.state().messages).toHaveLength(2);
      slash("/tomo", "today refresh", { channel_id: "D11" });
      await until(() => reports().length === 5);
      expect(s.state().messages).toHaveLength(2);
      expect(s.json(["run", "list"])).toHaveLength(0);
    },
  );

if (process.env["GETTOMO_TEST_TEAM_MANAGER"] === "1")
  slackTest(
    "Team Manager morning uses the configured backup for the same review, ranking and discussion, then returns to the leader",
    async ({ s, start, stop, slash, posts, until, emit }) => {
      const dir = join(s.dir, "manager-backup");
      const pkg = join(import.meta.dir, "../../plugins/team-manager/dist");
      mkdirSync(dir);
      const morning = Date.parse("2026-12-28T01:00:00Z");
      const clock = join(dir, "now");
      writeFileSync(clock, String(morning));
      writeFileSync(
        join(dir, "worker.js"),
        'import {readFileSync as readClock} from "node:fs"; Date.now=()=>Number(readClock(' +
          JSON.stringify(clock) +
          ',"utf8"));\n' +
          readFileSync(join(pkg, "worker.js"), "utf8"),
      );
      writeFileSync(join(dir, "package.json"), readFileSync(join(pkg, "package.json")));
      const sessions = Array.from({ length: 4 }, (_, i) => ({
        id: "backup-" + i,
        title: "Review " + i,
        status: "closed",
        attention: true,
        updatedAt: new Date(morning - 100 - i).toISOString(),
      }));
      const answers = (label: string) =>
        JSON.stringify(
          sessions.map((_, index) => ({
            index,
            category: "discussion",
            action: label + " " + index,
            reason: "Waiting for input",
            priority: 1,
          })),
        );
      const quota =
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h0m0s.";
      const ranking = {
        match: "Team Manager priority review",
        text: JSON.stringify([3, 2, 1].map((number) => ({ number, why: "Unblocks " + number }))),
      };
      s.setScenario({
        sessions,
        replies: [
          { match: "You are alex,", text: quota },
          { match: "Team Manager assessment", text: answers("Backup suggestion") },
          ranking,
          {
            match: "Team Manager discussion",
            text: "Compare the adoption risk.\n\n- **First** check `x`\n- Read [notes](https://example.org) <!here> <@U2>\n\n```ts\n  const ok = true;\n```",
          },
        ],
      });
      s.json(["plugin", "install", "team-manager", "--from", dir]);
      s.json(["plugin", "enable", "team-manager", "--channels", "slack"]);
      const config = join(s.home, "plugins", "team-manager", "data", "fallback.json");
      writeFileSync(config, JSON.stringify({ agent: "max", model: "codex/gpt-6.2-sol" }), {
        mode: 0o600,
      });
      await start();
      await until(() => posts.some((p) => p["text"]?.includes("Good morning")));
      const card = posts.find((p) => p["text"]?.includes("Good morning"))!;
      expect(card["text"]).toContain("Backup suggestion 2");
      expect(card["text"]).toContain("Unblocks 3");
      expect(card["text"]).toContain("max · codex/gpt-6.2-sol");
      const models = () => {
        const snapshot = s.state();
        return snapshot.messages.map(
          (m) => snapshot.agents.find((a) => a.id === m.agent_id)?.model,
        );
      };
      expect(models()).toEqual([
        "claude/claude-opus-5-5",
        "codex/gpt-6.2-sol",
        "codex/gpt-6.2-sol",
      ]);
      await stop();
      await start();
      emit({
        channel: "D11",
        ts: "955.1",
        thread_ts: "900." + (posts.indexOf(card) + 1),
        text: "Discuss 3",
      });
      await until(() => posts.some((p) => p["text"]?.includes("Compare the adoption risk")));
      const advice = JSON.parse(
        posts.find((p) => p["text"]?.includes("Compare the adoption risk"))!["blocks"]!,
      )[0];
      expect(advice.type).toBe("markdown");
      expect(advice.text).toContain(
        "\n\n- **First** check `x`\n- Read [notes](https://example.org)",
      );
      expect(advice.text).toContain("```ts\n  const ok = true;\n```");
      expect(advice.text).not.toMatch(/<!here>|<@U2>/);
      expect(models().at(-1)).toBe("codex/gpt-6.2-sol");
      expect(models()).toHaveLength(4);
      writeFileSync(clock, String(morning + 3601000));
      s.setScenario({
        sessions,
        replies: [{ match: "Team Manager assessment", text: answers("Leader resumed") }, ranking],
      });
      slash("/tomo", "today refresh", { channel_id: "D11" });
      await until(() => posts.some((p) => p["text"]?.includes("Leader resumed")));
      expect(models().slice(-2)).toEqual(["claude/claude-opus-5-5", "claude/claude-opus-5-5"]);
      expect(posts.at(-1)!["text"]).not.toContain("max ·");
      expect(s.json(["run", "list"])).toHaveLength(0);
    },
  );

for (const spaces of [false, true])
  slackTest(
    "Slack monitors s-9 version 7 upgrade spaces=" + spaces,
    async ({ s, command, start, stop, emit, until, posts }) => {
      await start();
      emit({ channel: dm, ts: "900.999", text: "before migration" });
      await until(() => posts.some((p) => settled(p, 1)));
      await stop();
      using db = new Database(join(s.home, "slack.db"));
      const version = () => db.query("PRAGMA user_version").get();
      const original = version();
      db.exec("DROP TABLE IF EXISTS monitor_deliveries; PRAGMA user_version=7");
      if (spaces)
        db.exec(
          "CREATE TABLE IF NOT EXISTS space_briefings(pairing TEXT,scope TEXT,time TEXT,lastBriefing TEXT,PRIMARY KEY(pairing,scope)) STRICT",
        );
      else db.exec("DROP TABLE IF EXISTS space_briefings");
      await command("slack", "briefing", "off");
      expect(version()).toEqual({ user_version: 9 });
      expect(original).toEqual(version());
      expect(db.query("SELECT task FROM messages WHERE stamp='900.999'").get()).toEqual({
        task: 1,
      });
      expect(db.query("SELECT owner FROM pairing").get()).toEqual({ owner: "U1" });
    },
  );

type SlackContext = ReturnType<typeof slackSandbox>;
function monitorFixture({ s, monitorEnv }: SlackContext, interval = 250) {
  Object.assign(monitorEnv, {
    PATH: s.dir + ":" + process.env["PATH"],
    GETTOMO_TEST_MONITOR_INTERVAL_MS: String(interval),
    GETTOMO_TEST_MONITOR_TIMEOUT_MS: "1500",
  });
  mkdirSync(join(s.home, "monitors"), { recursive: true });
  const install = (body: string, name = "probe") =>
    writeFileSync(
      name === "gh" ? join(s.dir, name) : join(s.home, "monitors", name),
      "#!" + process.execPath + "\n" + body,
      { mode: 0o700 },
    );
  install(
    'console.log(JSON.stringify({state:process.argv[2]??"pending",text:process.argv[3]??"checking"}))',
  );
  return install;
}
const dm = "D11";
const watchEvent = { channel: dm, ts: "910.001", text: "watch github-pr-checks acme/app 12" };
slackTest("Slack monitors s-1 s-5d watch, concurrent DM and restart", async (ctx) => {
  const { start, stop, posts, emit, edits, until, s } = ctx;
  monitorFixture(ctx, 1500)(
    `import {existsSync,appendFileSync,readFileSync} from "node:fs";
 const file=${JSON.stringify(join(s.dir, "checks"))};
 const n=existsSync(file)?readFileSync(file).length:0;
 appendFileSync(file,"1");
 console.log(JSON.stringify([{bucket:n<2?"pending":"pass"}]));`,
    "gh",
  );
  await start();
  emit(watchEvent);
  emit(watchEvent);
  const replies = () => posts.filter((p) => p["thread_ts"] === watchEvent.ts);
  await until(() => replies().some((p) => p["text"]?.includes("#m1")));
  emit({ channel: dm, ts: "911.001", text: "other question" });
  await until(() => posts.some((p) => p["thread_ts"] === "911.001" && settled(p, 1)));
  expect(replies()).toHaveLength(1);
  expect(replies()[0]?.["text"]).toContain("watching");
  await until(() => replies().length === 2);
  const [status, result] = replies();
  expect(status?.["text"]).toContain("succeeded");
  expect(status?.["reply_broadcast"]).toBeUndefined();
  expect(String(result?.["reply_broadcast"])).toBe("true");
  expect(result?.["text"]).toContain("#m1 github-pr-checks acme/app");
  expect(result?.["text"]).toContain("succeeded · All checks passed or skipped");
  expect(edits.some((e) => e["text"]?.includes("#m1"))).toBeTrue();
  await stop();
  const count = edits.length;
  await start();
  emit({ channel: dm, ts: "913.001", text: "monitors" });
  await until(() => posts.some((p) => p["thread_ts"] === "913.001"));
  console.log(
    "Captured monitor texts",
    JSON.stringify([status?.["text"], result?.["text"], posts.at(-1)?.["text"]]),
  );
  await Bun.sleep(2600);
  expect(edits.length).toBe(count);
  expect(replies()).toHaveLength(2);
  expect(s.json(["monitor", "list"])).toHaveLength(1);
  coverage.checked("DM watch and return", "DM monitors");
});

const watchScript = (arg: string, ts = watchEvent.ts) => ({
  channel: dm,
  ts,
  text: "watch script probe " + arg,
});
const monitorDb = (ctx: SlackContext) => {
  const db = new Database(join(ctx.s.home, "slack.db"));
  db.exec("PRAGMA busy_timeout=3000");
  return db;
};
slackTest("Slack monitors s-2 s-4 s-9 terminal outcomes and disconnect", async (ctx) => {
  const { s, emit, start, posts, until, monitorEnv, stop, command } = ctx;
  monitorFixture(ctx, 130);
  monitorEnv["GETTOMO_TEST_MONITOR_LIFETIME_MS"] = "3200";
  s.json(["monitor", "add", "script", "probe", "failed"]);
  await start();
  for (const [i, arg] of ["failed", "invalid", "pending"].entries())
    emit(watchScript(arg, "930." + i));
  await until(() => posts.some((p) => p["text"]?.includes("expired")));
  await until(() => posts.filter((p) => p["reply_broadcast"]).length === 3);
  expect(posts.filter((p) => !p["thread_ts"])).toEqual([
    expect.objectContaining({ channel: dm, text: expect.stringContaining("#m1 probe") }),
  ]);
  for (const [i, state] of ["failed", "broken", "expired"].entries()) {
    const thread = posts.filter((p) => p["thread_ts"] === "930." + i);
    expect(thread.length).toBe(2);
    for (const p of thread) expect(p["text"]).toContain(state);
  }
  emit(watchScript("pending", "934.1"));
  await until(() => posts.some((p) => p["thread_ts"] === "934.1"));
  await stop();
  await command("slack", "disconnect");
  using db = monitorDb(ctx);
  expect(db.query("SELECT id,pairing,channel,return_state FROM monitor_deliveries").all()).toEqual(
    [1, 2, 3, 4].map((id) => ({ id, pairing: null, channel: null, return_state: "closed" })),
  );
  await command("slack", "connect", "--owner", "U1", "--dm", "alex");
  await start();
  await until(() => posts.some((p) => !p["thread_ts"] && p["text"]?.includes("#m5")));
  expect(posts.length).toBe(9);
});

slackTest("Slack monitors s-3 s-7 task and follow-up, plain output", async (ctx) => {
  const { s, emit, start, posts, until } = ctx;
  monitorFixture(ctx);
  await start();
  using db = monitorDb(ctx);
  const data = "<!channel> <@U123> <https://example.com|x> *b* `z`";
  for (const id of [1, 2]) {
    emit({
      channel: dm,
      ts: "920." + id,
      text: id === 1 ? "@engineering: investigate" : "follow up",
      ...(id === 2 ? { thread_ts: "920.1" } : {}),
    });
    const task = () =>
      db
        .query<{ task: number }, [string]>(
          "SELECT task FROM messages WHERE state='done' AND stamp=?",
        )
        .get("920." + id)?.task;
    await until(() => !!task());
    s.json([
      "monitor",
      "add",
      "script",
      "probe",
      "succeeded",
      data + "\nnext",
      "--title",
      data,
      "--task",
      String(task()),
    ]);
    await until(() => posts.some((p) => p["reply_broadcast"] && p["text"]?.includes("#m" + id)));
  }
  emit({ channel: dm, ts: "921.1", text: "monitors" });
  await until(() => posts.some((p) => p["thread_ts"] === "921.1"));
  const replies = posts.filter((p) => p["text"]?.includes("#m"));
  expect(replies.length).toBe(5);
  for (const p of replies) {
    expect(p["thread_ts"]).toBe(p === replies.at(-1) ? "921.1" : "920.1");
    expect(p["text"]).toContain(
      "&lt;!channel&gt; &lt;@U123&gt; &lt;https://example.com|x&gt; *b* `z` next",
    );
    expect(String(p["mrkdwn"])).toBe("false");
    expect(p["parse"]).toBe("none");
  }
});

slackTest("Slack monitors s-2 s-6 commands and stopped status", async (ctx) => {
  const { emit, start, posts, until } = ctx;
  monitorFixture(ctx);
  await start();
  let n = 0;
  const check = async (text: string, expected: string) => {
    const ts = "940." + ++n;
    emit({ channel: dm, ts, text });
    await until(() => posts.some((p) => p["thread_ts"] === ts && p["text"]?.includes(expected)));
  };
  await check("monitors", "No monitors.");
  for (const text of [
    "watch github-run bad 1",
    "watch github-deployment acme/app 1 extra",
    "watch script missing",
  ])
    await check(text, "Not started:");
  await check("watch script probe", "watching");
  await check("monitors", "watching");
  await check("stop monitor #m1", "Stopped");
  await check("stop monitor m1", "already");
  await check("stop monitor 7", "7");
  await check("monitors", "stopped");
  await check("watch the deploy please", "Private result");
  await check("monitors please", "Private result");
  expect(posts.filter((p) => p["thread_ts"] === "940.5").map((p) => p["text"])).toEqual([
    expect.stringContaining("stopped"),
  ]);
  expect(posts.some((p) => p["reply_broadcast"])).toBeFalse();
  coverage.checked("DM stop monitor");
});

for (const status of [true, false])
  for (const fault of [
    "refused",
    "ambiguous",
    "timeout",
    "restart",
    "thread_not_found",
    "channel_not_found",
  ] as const) {
    if (status && fault.endsWith("not_found")) continue;
    slackTest(
      "Slack monitors s-5 s-12 " + (status ? "status " : "return ") + fault,
      async (ctx) => {
        const { start, stop, emit, posts, until, postErrors, writeAttempts } = ctx;
        monitorFixture(ctx);
        await start();
        if (!status) {
          emit(watchScript("pending"));
          await until(() => posts.length === 1);
          monitorFixture(ctx)('console.log(JSON.stringify({state:"succeeded",text:"ready"}))');
        }
        const held = fault === "restart" || fault === "timeout" ? ctx.hold("#m1") : null;
        if (fault === "ambiguous") ctx.ambiguous();
        else if (!held)
          postErrors.push(fault === "refused" ? (status ? "ratelimited" : "http429") : fault);
        if (status) emit(watchScript("pending"));
        using db = monitorDb(ctx);
        const column = status ? "status_state" : "return_state";
        const state = () =>
          db
            .query<{ value: string }, []>("SELECT " + column + " AS value FROM monitor_deliveries")
            .get()?.value;
        if (held) {
          await until(() => posts.length === (status ? 1 : 2));
          expect(state()).toBe("posting");
          if (fault === "timeout") {
            try {
              await until(() => state() === "ambiguous");
            } finally {
              held.release();
            }
          } else {
            await stop("SIGKILL");
            held.release();
            await start();
          }
        }
        if (fault === "refused") {
          await until(() => postErrors.length === 0);
          await Bun.sleep(28500);
          expect(writeAttempts).toHaveLength(status ? 1 : 2);
        }
        const ambiguous = !!held || fault === "ambiguous";
        await until(
          () =>
            state() === (ambiguous ? "ambiguous" : fault === "channel_not_found" ? "gone" : "sent"),
        );
        await stop();
        await start();
        await Bun.sleep(1600);
        expect(writeAttempts.length).toBe(
          (status ? 1 : 2) + Number(fault === "refused" || fault === "thread_not_found"),
        );
        if (fault === "thread_not_found") {
          expect(posts.at(-1)?.["thread_ts"]).toBeUndefined();
          expect(posts.at(-1)?.["reply_broadcast"]).toBeUndefined();
        }
        if (ambiguous && !status) {
          emit({ channel: dm, ts: "950.1", text: "monitors" });
          await until(() => posts.at(-1)?.["text"]?.includes("unconfirmed") === true);
        }
      },
    );
  }

slackTest("Slack monitors s-8 s-6 slow delivery, capacity and long list", async (ctx) => {
  const { start, emit, posts, until, s, writeAttempts } = ctx;
  monitorFixture(ctx, 5000);
  await start();
  emit({ channel: dm, ts: "961.1", text: "investigate" });
  await until(() => posts.some((p) => settled(p, 1)));
  await ctx.stop();
  const held = ctx.hold("#m");
  try {
    for (let i = 0; i < 20; i++)
      s.json([
        "monitor",
        "add",
        "script",
        "probe",
        "pending",
        "x".repeat(200),
        "--title",
        "&".repeat(120),
        "--task",
        "1",
      ]);
    await start();
    await until(() => posts.some((p) => p["text"]?.startsWith("#m") === true));
    emit({ channel: dm, ts: "962.1", text: "watch script probe" });
    emit({ channel: dm, ts: "963.1", text: "other work" });
    await until(() => posts.some((p) => settled(p, 2)));
    await until(() => posts.some((p) => p["text"]?.includes("Not started:")));
    await Bun.sleep(1350);
    expect(writeAttempts.filter((a) => a.payload["text"]?.startsWith("#m"))).toHaveLength(1);
  } finally {
    held.release();
  }
  emit({ channel: dm, ts: "964.1", text: "monitors" });
  await until(() => posts.some((p) => p["text"]?.includes("omitted")));
});

slackTest("Slack monitors s-10 s-11 busy, unreadable and old entries", async (ctx) => {
  const { s, start, posts, emit, until } = ctx;
  monitorFixture(ctx);
  for (let i = 0; i < 3; i++) s.json(["monitor", "add", "script", "probe", "succeeded"]);
  using db = new Database(join(s.home, "monitors.db"));
  db.exec("UPDATE monitors SET digest='' WHERE id=1");
  const m = JSON.parse(
    db.query<{ body: string }, []>("SELECT body FROM monitors WHERE id=2").get()!.body,
  );
  const old = new Date(Date.now() - 90000000).toISOString();
  const body = JSON.stringify({ ...m, state: "failed", updatedAt: old, endedAt: old });
  db.run("UPDATE monitors SET state='failed',body=?,digest=? WHERE id=2", [
    body,
    new Bun.CryptoHasher("sha256").update(body).digest("hex"),
  ]);
  expect(s.json(["monitor", "show", "2"]).state).toBe("failed");
  db.exec("BEGIN EXCLUSIVE");
  try {
    await start();
    emit({ channel: dm, ts: "970.1", text: "hello" });
    await until(() => posts.some((p) => settled(p, 1)));
  } finally {
    db.exec("ROLLBACK");
  }
  await until(() => posts.some((p) => p["text"]?.includes("#m3")));
  using slack = monitorDb(ctx);
  // The sandbox records the post before the bridge receives its acknowledgement.
  await until(() => probeRow(slack, 3)?.return_state === "sent");
  expect(slack.query("SELECT id,return_state FROM monitor_deliveries ORDER BY id").all()).toEqual([
    { id: 2, return_state: "skipped" },
    { id: 3, return_state: "sent" },
  ]);
});

slackTest(
  "Slack monitors s-5c stop after each claim before Slack receives the post",
  async (ctx) => {
    const { command, start, stop, emit, posts, until, s, pauseInfoWhen } = ctx;
    monitorFixture(ctx);
    await command("slack", "bind", "C11", "alex", "--share-results");
    await start();
    emit({});
    await until(() => posts.some((p) => settled(p, 1)));
    using db = monitorDb(ctx);
    for (const column of ["status_state", "return_state"] as const) {
      const state = () =>
        db
          .query<{ value: string }, []>("SELECT " + column + " AS value FROM monitor_deliveries")
          .get()?.value;
      const gate = pauseInfoWhen(() => state() === "posting");
      if (column === "status_state")
        s.json(["monitor", "add", "script", "probe", "succeeded", "--task", "1"]);
      else await start();
      await gate.reached;
      await stop("SIGKILL");
      gate.release();
    }
    await start();
    await until(
      () =>
        db
          .query(
            "SELECT 1 FROM monitor_deliveries WHERE status_state='ambiguous' AND return_state='ambiguous'",
          )
          .get() !== null,
    );
    await Bun.sleep(1300);
    expect(posts.some((p) => p["text"]?.startsWith("#m"))).toBeFalse();
  },
);

slackTest("Slack monitors D1 existing status reply holds the normal queue", async (ctx) => {
  const { start, emit, hold, until, slackMessage, posts } = ctx;
  await start();
  const held = hold("");
  try {
    emit({ channel: dm, ts: "801.1", text: "status #999" });
    await held.reached;
    emit({ channel: dm, ts: "801.2", text: "my question" });
    await until(() => !!slackMessage("801.2"));
    await Bun.sleep(2200);
    expect(slackMessage("801.2")?.state).toBe("queued");
  } finally {
    held.release();
  }
  await until(() => posts.some((p) => settled(p, 1)));
});

const installReview = (ctx: SlackContext) =>
  writeFileSync(
    join(ctx.s.home, "commands.yaml"),
    "review: {description: Review, target: max, prompt: 'Check $ARGUMENTS'}\n",
    { mode: 0o600 },
  );
const addProbe = (ctx: SlackContext, task?: number) =>
  ctx.s.json([
    "monitor",
    "add",
    "script",
    "probe",
    "succeeded",
    "PRIVATE",
    ...(task ? ["--task", String(task)] : []),
  ]);
const probeRow = (db: Database, id = 1) =>
  db
    .query<
      {
        status_state: string | null;
        return_state: string | null;
        shown: string | null;
        channel: string | null;
        thread: string | null;
      },
      [number]
    >("SELECT * FROM monitor_deliveries WHERE id=?")
    .get(id);
const finishProbe = (ctx: SlackContext) =>
  monitorFixture(ctx)('console.log(JSON.stringify({state:"succeeded",text:"PRIVATE"}))');

for (const native of [false, true])
  slackTest("Slack monitors C1 private channel answer native=" + native, async (ctx) => {
    monitorFixture(ctx);
    installReview(ctx);
    await ctx.command("slack", "bind", "C11", "alex");
    await ctx.start();
    if (native) ctx.slash("/tomo", "review ok");
    else ctx.emit({});
    await ctx.until(() =>
      native
        ? ctx.ephemeral.some((p) => p["text"]?.includes("Private result"))
        : ctx.posts.some((p) => settled(p, 1)),
    );
    addProbe(ctx, 1);
    using db = monitorDb(ctx);
    await ctx.until(() => probeRow(db)?.return_state === "sent");
    expect(
      ctx.posts
        .filter((p) => p["text"]?.includes("PRIVATE"))
        .map((p) => [p["channel"], p["thread_ts"]]),
    ).toEqual([[dm, undefined]]);
  });

for (const missing of [false, true])
  slackTest(
    "Slack monitors C2 refuse all commands on unverified DM missing=" + missing,
    async (ctx) => {
      monitorFixture(ctx);
      ctx.s.json(["monitor", "add", "script", "probe"]);
      ctx.openGate.missing = missing;
      await ctx.start();
      const channel = missing ? dm : "D22";
      for (const [i, text] of [
        "watch script probe",
        "/tomo stop monitor #m1",
        "/monitors",
        "/watch script probe",
        "monitors",
        "stop monitor 1",
      ].entries()) {
        const ts = "812." + i;
        ctx.emit({ channel, text, ts });
        await ctx.until(() => ctx.slackMessage(ts)?.state === "info");
      }
      expect(ctx.s.json(["monitor", "list"])).toMatchObject([{ state: "watching" }]);
      expect(ctx.ephemeral).toHaveLength(6);
      expect(ctx.posts).toHaveLength(0);
    },
  );
slackTest("Slack monitors C2 status and stop accept the same text forms", async (ctx) => {
  monitorFixture(ctx);
  await ctx.start();
  let n = 0;
  for (const prefix of ["", "/", "/tomo ", "  /tomo  "]) {
    for (const text of ["status   #99", "stop   monitor   #m99", "stop monitor #99"]) {
      const ts = "813." + ++n;
      ctx.emit({ channel: dm, ts, text: prefix + text + "  " });
      await ctx.until(() => ctx.posts.some((p) => p["thread_ts"] === ts));
      await ctx.until(() => ctx.slackMessage(ts)?.state === "info");
      if (text.startsWith("stop")) expect(ctx.posts.at(-1)?.["text"]).toContain("No monitor #m99");
    }
  }
  for (const name of ["status #99", "stop monitor #m99"]) {
    const id = ctx.slash("/tomo", name, { channel_id: dm });
    await ctx.until(() => ctx.slashAcks.has(id));
    expect(ctx.slashAcks.get(id)?.["text"]).toContain("Unknown command");
  }
});
slackTest("Slack monitors C3 held lookup cannot deny native owner prompt", async (ctx) => {
  monitorFixture(ctx);
  installReview(ctx);
  addProbe(ctx);
  const gate = Promise.withResolvers<void>();
  ctx.openGate.wait = gate.promise;
  await ctx.start();
  try {
    await ctx.until(() => ctx.openGate.count === 1);
    const id = ctx.slash("/tomo", "review ok", { channel_id: dm });
    await ctx.until(() => ctx.acks.includes(id));
    expect(ctx.slashAcks.get(id)?.["text"]).toBeUndefined();
    await ctx.until(() => ctx.posts.some((p) => settled(p, 1)));
  } finally {
    gate.resolve();
  }
});
slackTest("Slack monitors C3 C4 missing DM is settled without polling", async (ctx) => {
  monitorFixture(ctx);
  addProbe(ctx);
  ctx.openGate.missing = true;
  await ctx.start();
  using db = monitorDb(ctx);
  await Bun.sleep(3600);
  expect(ctx.openGate.count).toBe(1);
  expect(probeRow(db)?.return_state).toBe("gone");
  ctx.openGate.missing = false;
  ctx.emit({ channel: dm, ts: "809.1", text: "monitors" });
  await ctx.until(() => ctx.posts.some((p) => p["text"]?.includes("not delivered")));
});

slackTest(
  "Slack monitors C4 unrelated queued message cannot delay a terminal task",
  async (ctx) => {
    monitorFixture(ctx);
    await ctx.command("slack", "bind", "C11", "alex");
    ctx.s.json(["ask", "alex", "question"]);
    await ctx.start();
    ctx.setChannelInfo("error");
    ctx.emit({});
    await ctx.until(() => ctx.infoRequests() > 0);
    addProbe(ctx, 1);
    await ctx.until(() =>
      ctx.posts.some((p) => p["channel"] === dm && p["text"]?.includes("PRIVATE")),
    );
    expect(ctx.slackMessage("100.001")?.state).toBe("queued");
  },
);
for (const revoke of ["unbind", "private", "gone", "unverified"] as const)
  slackTest("Slack monitors C4 channel fallback " + revoke, async (ctx) => {
    monitorFixture(ctx);
    await ctx.command("slack", "bind", "C11", "alex", "--share-results");
    await ctx.start();
    ctx.emit({});
    await ctx.until(() => ctx.posts.some((p) => settled(p, 1)));
    ctx.s.json(["monitor", "add", "script", "probe", "--task", "1"]);
    using db = monitorDb(ctx);
    await ctx.until(() => probeRow(db)?.status_state === "sent");
    if (revoke === "unbind") await ctx.command("slack", "unbind", "C11");
    if (revoke === "private") await ctx.command("slack", "bind", "C11", "alex");
    if (revoke === "gone") ctx.setChannelInfo({ is_member: false });
    if (revoke === "unverified") ctx.setChannelInfo("error");
    finishProbe(ctx);
    await ctx.until(() => probeRow(db)?.return_state === "sent");
    expect(
      ctx.posts
        .filter((p) => p["text"]?.includes("PRIVATE"))
        .map((p) => [p["channel"], p["thread_ts"]]),
    ).toEqual([[dm, undefined]]);
  });
for (const uncertain of [false, true])
  slackTest(
    "Slack monitors C4 disconnect keeps only settled outcome uncertain=" + uncertain,
    async (ctx) => {
      monitorFixture(ctx);
      await ctx.start();
      if (!uncertain) ctx.postErrors.push("channel_not_found");
      ctx.emit(watchScript("pending"));
      using db = monitorDb(ctx);
      await ctx.until(() => probeRow(db)?.status_state === (uncertain ? "sent" : "gone"));
      if (uncertain) {
        ctx.ambiguous();
        finishProbe(ctx);
        await ctx.until(() => probeRow(db)?.return_state === "ambiguous");
      } else expect(probeRow(db)?.return_state).toBeNull();
      await ctx.stop();
      await ctx.command("slack", "disconnect");
      await ctx.command("slack", "connect", "--owner", "U1", "--dm", "alex");
      finishProbe(ctx);
      await ctx.start();
      if (uncertain) {
        ctx.emit({ channel: dm, text: "monitors", ts: "803.1" });
        await ctx.until(() => ctx.posts.some((p) => p["thread_ts"] === "803.1"));
        expect(ctx.posts.at(-1)?.["text"]).toContain("unconfirmed");
      } else
        await ctx.until(() =>
          ctx.posts.some((p) => !p["thread_ts"] && p["text"]?.includes("PRIVATE")),
        );
    },
  );
for (const restart of [true, false])
  slackTest(
    "Slack monitors C5 lost edit restores alpha after retry delay restart=" + restart,
    async (ctx) => {
      const mode = (text: string) =>
        monitorFixture(ctx)(`console.log(JSON.stringify({state:"pending",text:"${text}"}))`);
      mode("alpha");
      await ctx.start();
      ctx.emit(watchScript("pending"));
      using db = monitorDb(ctx);
      await ctx.until(() => !!probeRow(db)?.shown?.includes("alpha"));
      const gate = ctx.hold("bravo", { edit: true });
      mode("bravo");
      try {
        await gate.reached;
        mode("alpha");
        await ctx.until(() => ctx.s.json(["monitor", "show", "1"]).lastText === "alpha");
        if (restart) await ctx.stop("SIGKILL");
        else await Bun.sleep(8200);
      } finally {
        gate.release();
      }
      expect(probeRow(db)?.shown).toBeNull();
      if (restart) await ctx.start();
      await Bun.sleep(2600);
      expect(ctx.posts[0]?.["text"]).toContain("bravo");
      await Bun.sleep(27500);
      await ctx.until(() => !!ctx.posts[0]?.["text"]?.includes("alpha"));
      expect(ctx.posts).toHaveLength(1);
    },
    60000,
  );

slackTest("Slack monitors C1 public native answer supplies the actual thread", async (ctx) => {
  monitorFixture(ctx);
  installReview(ctx);
  await ctx.command("slack", "bind", "C11", "alex", "--share-results");
  await ctx.start();
  ctx.slash("/tomo", "review public");
  await ctx.until(() => ctx.posts.some((p) => p["text"]?.includes("Private result")));
  const stamp = "900." + (1 + ctx.posts.findIndex((p) => p["text"]?.includes("Private result")));
  using db = monitorDb(ctx);
  await ctx.until(() => !!db.query("SELECT 1 FROM messages WHERE task=1 AND anchor=?").get(stamp));
  await ctx.stop();
  // Upgrade a v8 store after publishing the native answer but before linking a monitor.
  db.exec(`DROP TABLE monitor_deliveries;
    CREATE TABLE monitor_deliveries(
      id INTEGER PRIMARY KEY, pairing TEXT, channel TEXT, thread TEXT, revision TEXT,
      status_state TEXT, status_stamp TEXT, shown TEXT, return_state TEXT,
      return_stamp TEXT, retry_at INTEGER
    ) STRICT;
    PRAGMA user_version=8`);
  await ctx.start();
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
  addProbe(ctx, 1);
  const replies = () => ctx.posts.filter((p) => p["text"]?.startsWith("#m1 "));
  await ctx.until(() => replies().length === 2);
  expect(replies().map((p) => [p["channel"], p["thread_ts"], p["reply_broadcast"]])).toEqual([
    ["C11", stamp, undefined],
    ["C11", stamp, undefined],
  ]);
});
slackTest("Slack monitors C1 ambiguous public answer leaves the result private", async (ctx) => {
  monitorFixture(ctx);
  installReview(ctx);
  await ctx.command("slack", "bind", "C11", "alex", "--share-results");
  await ctx.start();
  ctx.ambiguous("Private result");
  ctx.slash("/tomo", "review uncertain");
  using db = monitorDb(ctx);
  await ctx.until(() => !!db.query("SELECT 1 FROM chat_turns WHERE final_state='ambiguous'").get());
  await ctx.stop();
  addProbe(ctx, 1);
  await ctx.start();
  await ctx.until(() =>
    ctx.posts.some((p) => p["channel"] === dm && p["text"]?.includes("PRIVATE")),
  );
  expect(ctx.posts.some((p) => p["channel"] === "C11" && p["text"]?.includes("#m1"))).toBeFalse();
});
slackTest("Slack monitors D3 unconfirmed auth errors are never reposted", async (ctx) => {
  monitorFixture(ctx);
  await ctx.start();
  ctx.postErrors.push("not_authed", "token_expired");
  ctx.emit(watchScript("succeeded"));
  using db = monitorDb(ctx);
  await ctx.until(() => probeRow(db)?.return_state === "ambiguous");
  expect(probeRow(db)?.status_state).toBe("ambiguous");
  await ctx.stop();
  await ctx.start();
  await Bun.sleep(1600);
  expect(ctx.writeAttempts).toHaveLength(2);
  ctx.emit({ channel: dm, text: "monitors", ts: "812.1" });
  await ctx.until(() => ctx.posts.some((p) => p["text"]?.includes("return unconfirmed")));
});

slackTest(
  "Slack monitors C4 own pending channel turn defers for at most ten minutes",
  async (ctx) => {
    monitorFixture(ctx);
    ctx.s.setScenario({ faults: { await: "timeout" }, replies: [{ match: "", text: "Answer" }] });
    await ctx.command("slack", "bind", "C11", "alex", "--share-results");
    await ctx.start();
    ctx.emit({});
    await ctx.until(() => ctx.slackMessage("100.001")?.state === "waiting");
    addProbe(ctx, 1);
    using db = monitorDb(ctx);
    await ctx.until(() => ctx.s.json(["monitor", "show", "1"]).state === "succeeded");
    await Bun.sleep(1500);
    expect(probeRow(db)).toBeNull();
    ctx.emit({ channel: dm, ts: "814.1", text: "monitors" });
    await ctx.until(() =>
      ctx.posts.some(
        (p) => p["thread_ts"] === "814.1" && p["text"]?.includes("return unconfirmed"),
      ),
    );
    await ctx.stop();
    // Age the valid fixture instead of sleeping ten minutes. Keep its original lifetime.
    using engine = new Database(join(ctx.s.home, "monitors.db"));
    const m = JSON.parse(
      engine.query<{ body: string }, []>("SELECT body FROM monitors WHERE id=1").get()!.body,
    );
    const age = 610000;
    const earlier = (stamp: string) => new Date(Date.parse(stamp) - age).toISOString();
    const body = JSON.stringify({
      ...m,
      createdAt: earlier(m.createdAt),
      deadline: earlier(m.deadline),
    });
    engine.run("UPDATE monitors SET body=?,digest=? WHERE id=1", [
      body,
      new Bun.CryptoHasher("sha256").update(body).digest("hex"),
    ]);
    await ctx.start();
    await ctx.until(() => probeRow(db)?.return_state === "sent");
    expect(probeRow(db)).toMatchObject({ channel: dm, thread: null });
  },
);

for (const fault of [
  "thread_not_found",
  "no_permission",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "missing_scope",
  "invalid_auth",
  "token_revoked",
  "edit",
  "status",
] as const)
  slackTest("Slack monitors E1 channel refusal " + fault, async (ctx) => {
    monitorFixture(ctx);
    await ctx.command("slack", "bind", "C11", "alex", "--share-results");
    await ctx.start();
    ctx.emit({});
    await ctx.until(() => ctx.posts.some((p) => settled(p, 1)));
    if (fault === "status") ctx.postErrors.push("missing_scope");
    ctx.s.json(["monitor", "add", "script", "probe", "--task", "1"]);
    using db = monitorDb(ctx);
    if (fault === "status") await ctx.until(() => probeRow(db)?.status_state === "gone");
    else {
      await ctx.until(() => !!probeRow(db)?.shown?.includes("checking"));
      if (fault === "edit") {
        ctx.monitorFault.edit = "unknown_refusal";
        monitorFixture(ctx)('console.log(JSON.stringify({state:"pending",text:"changed"}))');
        await ctx.until(() => probeRow(db)?.status_state === "gone");
      } else ctx.postErrors.push(fault);
    }
    const before = ctx.edits.length;
    finishProbe(ctx);
    await ctx.until(() => probeRow(db)?.return_state === "sent");
    await Bun.sleep(1200);
    const channel = ctx.writeAttempts
      .map((a) => a.payload)
      .filter((p) => p["channel"] === "C11" && p["text"]?.startsWith("#m"));
    const refusedReturn = fault !== "edit" && fault !== "status";
    expect(channel.map((p) => !!p["thread_ts"])).toEqual(refusedReturn ? [true, true] : [true]);
    for (const attempt of channel) expect(attempt["reply_broadcast"]).toBeUndefined();
    expect(ctx.edits.slice(before).filter((p) => p["text"]?.startsWith("#m"))).toHaveLength(
      Number(refusedReturn),
    );
    expect(
      ctx.posts
        .filter((p) => p["text"]?.startsWith("#m") && !p["text"].includes("\n"))
        .map((p) => [p["channel"], p["thread_ts"], p["reply_broadcast"]]),
    ).toEqual([[dm, undefined, undefined]]);
  });

slackTest(
  "Slack monitors E2a E2b repeated edit 429 waits once before the return",
  async (ctx) => {
    monitorFixture(ctx);
    await ctx.start();
    ctx.emit(watchScript("pending"));
    using db = monitorDb(ctx);
    await ctx.until(() => !!probeRow(db)?.shown?.includes("checking"));
    ctx.monitorFault.edit = "http429";
    finishProbe(ctx);
    await ctx.until(() => ctx.monitorFault.times.length === 1);
    const first = ctx.monitorFault.times[0]!;
    await Bun.sleep(1400);
    expect(ctx.writeAttempts).toHaveLength(1);
    await Bun.sleep(27300);
    expect(ctx.writeAttempts).toHaveLength(1);
    expect(ctx.monitorFault.times).toHaveLength(1);
    await ctx.until(() => probeRow(db)?.return_state === "sent");
    expect(ctx.postTimes[1]! - first).toBeGreaterThanOrEqual(30000);
    expect(ctx.posts[1]?.["text"]).toContain("PRIVATE");
    await ctx.until(() => ctx.monitorFault.times.length === 2);
    expect(ctx.monitorFault.times[1]! - first).toBeGreaterThanOrEqual(30000);
    expect(ctx.writeAttempts).toHaveLength(2);
  },
  60000,
);

slackTest("Slack monitors E2c owner DM refuses an edit permanently", async (ctx) => {
  monitorFixture(ctx);
  await ctx.start();
  ctx.emit(watchScript("pending"));
  using db = monitorDb(ctx);
  await ctx.until(() => !!probeRow(db)?.shown?.includes("checking"));
  ctx.monitorFault.edit = "no_permission";
  monitorFixture(ctx)('console.log(JSON.stringify({state:"pending",text:"changed"}))');
  await ctx.until(() => probeRow(db)?.status_state === "gone");
  finishProbe(ctx);
  await ctx.until(() => probeRow(db)?.return_state === "sent");
  expect(ctx.monitorFault.times).toHaveLength(1);
  expect(String(ctx.posts[1]?.["reply_broadcast"])).toBe("true");
});

slackTest(
  "Slack monitors E3 marked results first, short previews and omission counts",
  async (ctx) => {
    monitorFixture(ctx)('console.log(JSON.stringify({state:"succeeded",text:"&".repeat(500)}))');
    await ctx.start();
    using db = monitorDb(ctx);
    const add = async (id: number, marked: boolean) => {
      if (marked) ctx.postErrors.push("channel_not_found");
      ctx.s.json(["monitor", "add", "script", "probe", "--title", "&".repeat(120)]);
      await ctx.until(() => probeRow(db, id)?.return_state === (marked ? "gone" : "sent"));
    };
    const lines = async (ts: string) => {
      ctx.emit({ channel: dm, ts, text: "monitors" });
      await ctx.until(() => ctx.posts.some((p) => p["thread_ts"] === ts));
      return ctx.posts.find((p) => p["thread_ts"] === ts)?.["text"]?.split("\n");
    };
    await add(1, true);
    await add(2, false);
    const data = "&amp;".repeat(120);
    const preview = data + " · succeeded · " + data;
    expect(await lines("980.1")).toEqual([
      "#m1 " + preview + " (return not delivered)",
      "#m2 " + preview,
    ]);
    expect(ctx.s.json(["monitor", "show", "1"]).lastText).toBe("&".repeat(500));
    expect(ctx.posts[0]?.["text"]).toContain("&amp;".repeat(500));
    await add(3, false);
    expect(await lines("980.2")).toEqual([
      "#m1 " + preview + " (return not delivered)",
      "#m3 " + preview,
      "1 omitted.",
    ]);
    for (const id of [4, 5, 6]) await add(id, true);
    expect(await lines("980.3")).toEqual([
      "#m6 " + preview + " (return not delivered)",
      "#m5 " + preview + " (return not delivered)",
      "4 omitted, 2 with an undelivered or unconfirmed return.",
    ]);
  },
);

for (const destination of ["C11", dm])
  for (const kind of ["return", "status"] as const)
    for (const reason of ["internal_error", "unlisted_failure", null])
      slackTest(
        `Slack monitors H1 accepted ${destination} ${kind} then ${reason ?? "no reason"}`,
        async (ctx) => {
          monitorFixture(ctx);
          if (destination !== dm)
            await ctx.command("slack", "bind", "C11", "alex", "--share-results");
          await ctx.start();
          if (destination !== dm) {
            ctx.emit({});
            await ctx.until(() => ctx.posts.some((p) => settled(p, 1)));
          }
          using db = monitorDb(ctx);
          if (kind === "status") ctx.ambiguous("#m1", reason);
          if (destination === dm) ctx.emit(watchScript("pending"));
          else ctx.s.json(["monitor", "add", "script", "probe", "--task", "1"]);
          await ctx.until(() => ctx.posts.some((p) => p["text"]?.startsWith("#m1 ")));
          if (kind === "return") ctx.ambiguous("#m1", reason);
          finishProbe(ctx);
          await ctx.until(() =>
            ctx.posts.some(
              (p) =>
                p["text"]?.startsWith("#m1 ") &&
                p["text"].includes("PRIVATE") &&
                !p["text"].includes("\n"),
            ),
          );
          await Bun.sleep(2300);
          const checkPosts = () => {
            const attempts = ctx.writeAttempts
              .map((a) => a.payload)
              .filter((p) => p["text"]?.startsWith("#m1 ") && p["thread_ts"] !== "990.1");
            expect(attempts.map((p) => [p["channel"], !!p["reply_broadcast"]])).toEqual([
              [destination, false],
              [destination, destination === dm],
            ]);
          };
          checkPosts();
          expect(probeRow(db)).toMatchObject({
            channel: destination,
            status_state: kind === "status" ? "ambiguous" : "sent",
            return_state: kind === "return" ? "ambiguous" : "sent",
          });
          await ctx.stop();
          await ctx.start();
          await Bun.sleep(1500);
          checkPosts();
          await ctx.stop();
          await ctx.command("slack", "disconnect");
          await ctx.command("slack", "connect", "--owner", "U1", "--dm", "alex");
          await ctx.start();
          ctx.emit({ channel: dm, text: "monitors", ts: "990.1" });
          await ctx.until(() => ctx.posts.some((p) => p["thread_ts"] === "990.1"));
          const reply = ctx.posts.find((p) => p["thread_ts"] === "990.1")?.["text"];
          expect(reply).toContain("PRIVATE");
          expect(reply?.includes("(return unconfirmed)")).toBe(kind === "return");
          await Bun.sleep(1500);
          checkPosts();
        },
      );

slackTest(
  "v-8 Slack keeps plain monitor outcomes after a long DM and channel answer",
  async ({ s, command, start, emit, posts, until }) => {
    const title = "Deploy <!channel> <@U123> <https://example.com|x> `code` *bold*";
    const recipe = monitorRecipe.script;
    mkdirSync(join(s.home, "monitors"), { recursive: true });
    writeFileSync(
      join(s.home, "monitors/probe"),
      "#!" + process.execPath + "\nconsole.log(JSON.stringify({state:'pending',text:'waiting'}))",
      { mode: 0o700 },
    );
    const text = [
      "x".repeat(12000),
      "```friends-assignments",
      JSON.stringify({
        monitors: [
          { recipe, args: { name: "probe", args: [] }, title },
          { recipe: "unknown", args: {} },
        ],
      }),
      "```",
    ].join("\n");
    s.setScenario({ replies: [{ match: "## Group @engineering", text }] });
    await command("slack", "bind", "C11", "@engineering", "--share-results");
    await start();
    for (const [index, channel] of ["D11", "C11"].entries()) {
      emit({
        channel,
        text: index === 0 ? "@engineering: watch" : "<@UBOT> watch",
        ts: "808." + index,
      });
      const answer = () =>
        posts.find((p) => p["channel"] === channel && p["text"]?.includes("Full output locally"))?.[
          "text"
        ];
      await until(() => !!answer());
      const output = answer()!;
      expect(output.length).toBeLessThanOrEqual(3500);
      expect(output).toContain("#m" + (index + 1) + " Deploy");
      expect(output).toContain("— watching (every 60s)");
      expect(output).toContain("Not started: Unknown monitor recipe");
      expect(output.match(/&lt;!channel&gt;/g)).toHaveLength(2);
      expect(output.match(/— watching/g)).toHaveLength(1);
      expect(output).not.toMatch(/<!channel>|<@U123>|<https?:|`code`|\*bold\*/);
      expect(output).not.toContain("friends-assignments");
    }
  },
  undefined,
  "Unknown monitor recipe <!channel> <@U123> <https://example.com|x> `code` *bold*",
);
for (const installed of [true, false])
  slackTest(
    "A3 Slack Stop omits outcomes and preserves requests, initially installed = " + installed,
    async ({ s, start, emit, posts, edits, until, clickStop, command, stop }) => {
      await command("slack", "bind", "C11", "@engineering", "--share-results");
      mkdirSync(join(s.home, "monitors"), { recursive: true });
      const install = () =>
        writeFileSync(
          join(s.home, "monitors/probe"),
          "#!" +
            process.execPath +
            "\nconsole.log(JSON.stringify({state:'pending',text:'waiting'}))",
          { mode: 0o700 },
        );
      if (installed) install();
      const text = [
        "Watching.",
        "```friends-assignments",
        JSON.stringify({
          monitors: [
            { recipe: monitorRecipe.script, args: { name: "probe", args: [] }, title: "Deploy" },
          ],
          synthesize: true,
          assignments: [{ member: "max", instructions: "check" }],
        }),
        "```",
      ].join("\n");
      s.setScenario({
        replies: [
          { match: "## Group @engineering", text },
          { match: "", text: "Worker." },
        ],
        faults: { awaitWorker: "timeout" },
      });
      await start();
      emit({ ts: "700.1", text: "<@UBOT> review" });
      const card = () =>
        posts.find((p) => p["blocks"]?.includes("friends_stop") && p["text"]?.includes("Max"));
      await until(() => !!card());
      clickStop(card()!);
      const stopped = () => edits.find((e) => e["text"]?.includes("Stopped by owner"));
      await until(() => !!stopped());
      expect(stopped()!["text"]).not.toContain("#m1");
      expect(stopped()!["text"]).not.toContain("Not started:");
      await stop();
      if (!installed) {
        expect(s.json(["monitor", "list"])).toEqual([]);
        install();
      }
      expect(s.json(["resume", "1"]).monitors[0].state).toBe("watching");
      expect(s.json(["monitor", "list"])).toHaveLength(1);
      expect(s.json(["task", "1"]).task.result).toBe(text);
    },
  );

slackTest(
  "F2 custom team commands keep Slack monitor outcomes between the answer and status",
  async ({ s, start, command, emit, slash, posts, until, ephemeral }) => {
    writeFileSync(
      join(s.home, "commands.yaml"),
      "review: {description: Review, target: '@engineering', prompt: 'Check $ARGUMENTS'}\n",
      { mode: 0o600 },
    );
    mkdirSync(join(s.home, "monitors"), { recursive: true });
    writeFileSync(
      join(s.home, "monitors/probe"),
      "#!" + process.execPath + "\nconsole.log(JSON.stringify({state:'pending',text:'waiting'}))",
      { mode: 0o700 },
    );
    const text = [
      "Watching.",
      "```friends-assignments",
      JSON.stringify({
        monitors: [
          {
            recipe: monitorRecipe.script,
            args: { name: "probe", args: [] },
            title: "Deploy <!channel> `x`",
          },
          { recipe: "unknown", args: {} },
        ],
      }),
      "```",
    ].join("\n");
    const scenario = (reply: string) =>
      s.setScenario({ replies: [{ match: "## Group @engineering", text: reply }] });
    scenario(text);
    await command("slack", "bind", "C11", "@engineering", "--share-results");
    await start();
    const answer = (id: number) =>
      posts.find((p) => p["text"]?.includes("[alex] #" + id + " completed"))?.["text"];
    for (const id of [1, 2]) {
      if (id === 1) slash("/tomo", "review deploy");
      else emit({ text: "<@UBOT> /review deploy", ts: "811.2" });
      await until(() => !!answer(id));
      expect(answer(id)).toBe(
        "Watching.\n\n#m" +
          id +
          " Deploy &lt;!channel&gt; ｀x｀ — watching (every 60s)\nNot started: Unknown monitor recipe\n\n[alex] #" +
          id +
          " completed",
      );
    }
    // Slack routes private commands to the owner with details. Exercise the
    // status-only branch on the same CLI report without posting it.
    const report = s.json(["resume", "1"]);
    expect(promptReport(report, false)).toBe("[alex] #1 completed");
    expect(promptReport({ ...report, assignmentProblem: "blocked" }, true)).toBe(
      "[alex] #1 blocked",
    );
    scenario("Looks good.");
    slash("/tomo", "review plain");
    await until(() => !!answer(3));
    expect(answer(3)).toBe("Looks good.\n\n[alex] #3 completed");
    scenario(text);
    await command("slack", "bind", "C11", "@engineering");
    const before = posts.length;
    slash("/tomo", "review private");
    await until(() => ephemeral.some((p) => p["text"]?.includes("[alex] #4 completed")));
    expect(posts.slice(before)).toEqual([]);
  },
);

const monitorLines = "#m1 Deploy — watching (every 60s)\nNot started: Unknown monitor recipe";
const completion = "[alex] #1 completed";
for (const [name, answer, watch, expected] of [
  ["plan only", "", true, monitorLines + "\n\n" + completion],
  ["assignments only", "", false, completion],
  ["visible answer", "Watching.", true, "Watching.\n\n" + monitorLines],
] as const) {
  slackTest(
    "Slack shared team answer order — " + name,
    async ({ s, command, start, emit, posts, until }) => {
      mkdirSync(join(s.home, "monitors"), { recursive: true });
      writeFileSync(
        join(s.home, "monitors/probe"),
        "#!" + process.execPath + "\nconsole.log(JSON.stringify({state:'pending',text:'waiting'}))",
        { mode: 0o700 },
      );
      const monitors = watch
        ? [
            { recipe: monitorRecipe.script, args: { name: "probe", args: [] }, title: "Deploy" },
            { recipe: "unknown", args: {} },
          ]
        : undefined;
      const text = [
        answer,
        "```friends-assignments",
        JSON.stringify({ assignments: [], monitors }),
        "```",
      ]
        .filter(Boolean)
        .join("\n");
      s.setScenario({ replies: [{ match: "## Group @engineering", text }] });
      await command("slack", "bind", "C11", "@engineering", "--share-results");
      await start();
      emit({ text: "<@UBOT> watch", ts: "816.1" });
      const replies = () =>
        posts
          .filter((p) => p["thread_ts"] === "816.1" && !p["text"]?.startsWith("Team @engineering"))
          .map((p) => p["text"]);
      await until(() => replies().length > 0);
      expect(replies()).toEqual([expected]);
    },
  );
}

for (const state of [monitorState.succeeded, monitorState.failed]) {
  slackTest(
    `journey: a team leader's monitor returns to the owner's DM thread (${state})`,
    async (ctx) => {
      const { s, start, stop, emit, until, posts, initialPosts, edits } = ctx;
      const checks = join(s.dir, "checks");
      const install = monitorFixture(ctx, 2000);
      install(`import { appendFileSync, readFileSync } from "node:fs";
        const file = ${JSON.stringify(checks)};
        appendFileSync(file, "1");
        const pending = readFileSync(file).length <= 2;
        const state = pending ? "${checkState.pending}" : "${state}";
        console.log(JSON.stringify({state, text: pending ? "still pending" : "done"}));`);

      const request = {
        recipe: monitorRecipe.script,
        args: { name: "probe", args: [] },
        title: "Deploy PR 12",
      };
      const text = [
        "I'll watch PR 12.",
        "```friends-assignments",
        JSON.stringify({ monitors: [request] }),
        "```",
      ].join("\n");
      const other = "new requirement: export orders as CSV";
      s.setScenario({
        replies: [
          { match: "## Group @engineering", text },
          { match: other, text: "CSV export noted." },
        ],
      });
      await start();
      const first = "940.1";
      emit({
        channel: dm,
        ts: first,
        text: "@engineering: deploy PR 12 and tell me when it is green",
      });
      const answer = (thread: string, task: number) =>
        posts.find((p) => p["channel"] === dm && p["thread_ts"] === thread && settled(p, task))?.[
          "text"
        ];
      await until(() => !!answer(first, 1));
      expect(answer(first, 1)).toContain("I'll watch PR 12.");
      expect(answer(first, 1)).toContain("#m1 Deploy PR 12 — watching (every 60s)");

      const prefix = "#m1 Deploy PR 12 · ";
      const messages = () => initialPosts.filter((p) => p["text"]?.startsWith(prefix));
      const terminal = (p: Record<string, string>) => p["text"]?.startsWith(prefix + state);
      await until(() => messages().length > 0);
      expect(messages()).toHaveLength(1);
      const status = messages()[0]!;
      expect(status).toMatchObject({ channel: dm, thread_ts: first });
      expect(status["reply_broadcast"]).toBeUndefined();
      expect(status["text"]).toStartWith(prefix + monitorState.watching);
      const index = initialPosts.indexOf(status);

      emit({ channel: dm, ts: "940.2", text: other });
      await until(() => !!answer("940.2", 2));
      expect(answer("940.2", 2)).toContain("CSV export noted.");
      expect(s.json(["monitor", "list"])).toMatchObject([
        { id: 1, state: monitorState.watching, lastText: "still pending" },
      ]);
      expect(messages()).toHaveLength(1);
      expect(edits.filter(terminal)).toHaveLength(0);

      await until(() => messages().length >= 2 && edits.some(terminal));
      expect(messages()).toHaveLength(2);
      const result = messages()[1]!;
      expect(result).toMatchObject({ channel: dm, thread_ts: first });
      expect(String(result["reply_broadcast"])).toBe("true");
      expect(result["text"]).toStartWith(prefix + state);
      expect(posts[index]?.["text"]).toStartWith(prefix + state);
      expect(edits.filter(terminal)).toHaveLength(1);
      expect(readFileSync(checks, "utf8")).toBe("111");
      expect(s.json(["monitor", "list"])).toMatchObject([
        { id: 1, creator: monitorCreator.leader, task: 1, state },
      ]);
      expect(s.json(["task", "1"]).task.result).toBe(text);

      await stop();
      await start();
      await Bun.sleep(2600); // Allow several delivery passes, as in s-1.
      expect(messages()).toEqual([status, result]);
      emit({ channel: dm, ts: "940.3", text: "monitors" });
      const listing = () => posts.find((p) => p["channel"] === dm && p["thread_ts"] === "940.3");
      await until(() => !!listing());
      expect(listing()?.["text"]).toContain(prefix + state);
      expect(listing()?.["text"]).not.toMatch(/return unconfirmed|return not delivered/);
      expect(messages().filter((p) => p["thread_ts"] !== "940.3")).toEqual([status, result]);
      expect(edits.filter(terminal)).toHaveLength(1);
    },
  );
}

slackTest(
  "Slack monitors keep legacy receipts and deliver reused IDs after store resets",
  async (ctx) => {
    const { s, start, stop, posts, until, emit } = ctx;
    monitorFixture(ctx);
    const path = join(s.home, "monitors.db");
    const returns = () => posts.filter((p) => !p["thread_ts"] && p["text"]?.startsWith("#m1 "));
    expect(addProbe(ctx).id).toBe(1);
    await start();
    using db = monitorDb(ctx);
    await until(() => probeRow(db)?.return_state === "sent");
    await stop();
    expect(returns()).toHaveLength(1);

    // Reproduce a version 1 monitor store with an early version 8 Slack receipt.
    {
      using engine = new Database(path);
      engine.exec("DROP TABLE monitor_generation; PRAGMA user_version=1");
    }
    db.exec(`CREATE TABLE old_receipts AS SELECT id,pairing,channel,thread,revision,
    status_state,status_stamp,shown,return_state,return_stamp FROM monitor_deliveries;
    DROP TABLE monitor_deliveries;
    ALTER TABLE old_receipts RENAME TO monitor_deliveries;
    PRAGMA user_version=8`);
    expect(addProbe(ctx).id).toBe(2);
    await start();
    await until(() => probeRow(db, 2)?.return_state === "sent");
    await stop();
    expect(returns()).toHaveLength(1);

    unlinkSync(path);
    expect(addProbe(ctx).id).toBe(1);
    await start();
    await until(() => returns().length === 2);
    await stop();

    unlinkSync(path);
    expect(addProbe(ctx).id).toBe(1);
    ctx.openGate.missing = true;
    await start();
    await until(
      () => !!db.query("SELECT 1 FROM monitor_deliveries WHERE id=1 AND return_state='gone'").get(),
    );
    ctx.openGate.missing = false;
    emit({ channel: dm, ts: "995.1", text: "monitors" });
    await until(() => posts.some((p) => p["text"]?.includes("return not delivered")));
    expect(returns()).toHaveLength(2);
  },
);

const monitorClose = { stop: "stop", timeout: "timeout", failure: "tick failure" } as const;
for (const path of Object.values(monitorClose)) {
  slackTest("Slack monitor drain on " + path, async (ctx) => {
    monitorFixture(ctx);
    ctx.s.json(["monitor", "add", monitorRecipe.script, "probe", monitorState.succeeded]);
    const held = ctx.hold("#m1 probe");
    using db = monitorDb(ctx);
    await ctx.start();
    await held.reached;
    expect(probeRow(db)?.return_state).toBe("posting");
    const timeout = path === monitorClose.timeout;
    try {
      if (path === monitorClose.failure) {
        // Fail both the tick heartbeat and its attempt to record the error.
        db.exec(`UPDATE pairing SET heartbeat=0;
          CREATE TRIGGER fail_tick BEFORE UPDATE ON pairing BEGIN SELECT RAISE(ABORT,'tick'); END`);
        await ctx.until(ctx.disconnected);
        db.exec("DROP TRIGGER fail_tick");
      } else {
        const started = Date.now();
        const stopping = ctx.stop();
        await ctx.until(ctx.disconnected);
        if (!timeout) held.release();
        await stopping;
        if (timeout) {
          expect(Date.now() - started).toBeLessThan(9000);
          expect(probeRow(db)?.return_state).toBe("posting");
        }
      }
    } finally {
      held.release();
    }
    if (path === monitorClose.failure) {
      await ctx.until(() => probeRow(db)?.return_state === "sent");
      await ctx.stop();
    }
    await ctx.start();
    await Bun.sleep(2600);
    ctx.emit({ channel: dm, ts: "941.1", text: "monitors" });
    const listing = () => ctx.posts.find((p) => p["thread_ts"] === "941.1")?.["text"];
    await ctx.until(() => !!listing());
    expect(listing()).toContain("#m1 probe");
    expect(listing()?.includes("(return unconfirmed)")).toBe(timeout);
    expect(probeRow(db)?.return_state).toBe(timeout ? "ambiguous" : "sent");
    expect(
      ctx.posts.filter((p) => !p["thread_ts"] && p["text"]?.includes("#m1 probe")),
    ).toHaveLength(1);
  });
}

// Observe the worker stop directly. The daemon handles SIGTERM only once and
// has its own cleanup after the Slack worker resolves.
function observeSlackStop({ s }: SlackContext, calls: 1 | 2) {
  const executable = join(s.dir, "gettomo.js");
  const bundle = readFileSync(executable, "utf8");
  const start = "startSlack(home, execute, blockers, cachedBlockers, plugins)";
  expect(bundle).toContain(start + ",");
  const wrapper = `((stop) => async () => {
    const started = performance.now();
    const results = await Promise.allSettled(Array.from({length: ${calls}}, () => stop()));
    await Bun.write("slack-stop.json", JSON.stringify({
      elapsed: performance.now() - started, results
    }));
  })(${start})`;
  writeFileSync(executable, bundle.replace(start + ",", wrapper + ","));
  return () => JSON.parse(readFileSync(join(s.dir, "slack-stop.json"), "utf8"));
}

slackTest("Slack monitor drain with overlapping stops", async (ctx) => {
  monitorFixture(ctx);
  addProbe(ctx);
  const report = observeSlackStop(ctx, 2);
  const held = ctx.hold("#m1 probe");
  using db = monitorDb(ctx);
  await ctx.start();
  await held.reached;
  const stopping = ctx.stop();
  try {
    await ctx.until(ctx.disconnected);
  } finally {
    held.release();
  }
  await stopping;
  expect(report().results).toEqual([{ status: "fulfilled" }, { status: "fulfilled" }]);
  expect(probeRow(db)?.return_state).toBe("sent");
  expect(ctx.initialPosts.filter((p) => p["text"]?.includes("#m1 probe"))).toHaveLength(1);
});

slackTest("Slack monitor drain during a busy tick", async (ctx) => {
  monitorFixture(ctx);
  addProbe(ctx);
  const report = observeSlackStop(ctx, 1);
  ctx.monitorFault.partialReturn = true;
  const held = ctx.hold("#m1 probe");
  using db = monitorDb(ctx);
  await ctx.start();
  await held.reached;
  const command = ctx.hold("Cannot use this task");
  try {
    ctx.emit({ channel: dm, ts: "942.1", text: "status #999" });
    await command.reached;
    const stopping = ctx.stop();
    await ctx.until(ctx.disconnected);
    await Bun.sleep(3000);
    command.release();
    await stopping;
    const { elapsed, results } = report();
    expect(results).toEqual([{ status: "fulfilled" }]);
    expect(elapsed).toBeGreaterThanOrEqual(6500);
    expect(elapsed).toBeLessThan(9000);
    expect(probeRow(db)?.return_state).toBe("posting");
  } finally {
    command.release();
    held.release();
  }
});
