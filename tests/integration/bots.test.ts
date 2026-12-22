import { expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const repo = join(import.meta.dir, "../..");
const bin = join(repo, "apps/cli/dist/gettomo.js");
beforeAll(async () => {
  const build = Bun.spawn(["bun", "run", "build"], { cwd: join(repo, "apps/cli") });
  expect(await build.exited).toBe(0);
});
type Data = Record<string, any>;
for (const network of ["telegram", "discord"] as const) {
  test(network + " owner DMs, reply recovery, duplicate delivery and group privacy", async () => {
    const tg = network === "telegram";
    const dir = mkdtempSync(join(tmpdir(), "friends-bot-"));
    const scenario = join(dir, "scenario.json");
    const longAnswer = "Agent result @everyone " + "work ".repeat(800) + "🚀 end";
    await Bun.write(
      scenario,
      JSON.stringify({
        replies: [
          { match: "long response test", text: longAnswer },
          { match: "", text: "Private answer @everyone" },
        ],
      }),
    );
    const env = {
      PATH: process.env["PATH"],
      HOME: dir,
      GETTOMO_HOME: join(dir, "home"),
      GETTOMO_RUNTIME: "scripted",
      GETTOMO_SCRIPTED_SCENARIO: scenario,
      TELEGRAM_BOT_TOKEN: "123456:fake-test-token",
      DISCORD_BOT_TOKEN: "fake.discord.token",
    };
    const posts: Data[] = [];
    let beforeAck: ((content: string) => Promise<void>) | undefined;
    const updates: Data[] = [];
    let seq = 1;
    let send: ((x: string) => void) | undefined;
    let connected = false;
    let offset = 0;
    let webhook = true;
    let resumed = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, listener) {
        if (listener.upgrade(req)) return;
        const url = new URL(req.url);
        const method = url.pathname.split("/").at(-1);
        if (!tg && req.headers.get("Authorization") !== "Bot " + env.DISCORD_BOT_TOKEN)
          return new Response(null, { status: 401 });
        if (tg && !url.pathname.includes(env.TELEGRAM_BOT_TOKEN))
          return new Response(null, { status: 401 });
        const body = req.method === "GET" ? {} : ((await req.json()) as Data);
        const json = (result: unknown) => Response.json(tg ? { ok: true, result } : result);
        if (method === "getMe") return json({ id: 123456, username: "FriendsBot", is_bot: true });
        if (method === "getWebhookInfo")
          return json({ url: webhook ? "https://example.invalid/in-use" : "" });
        if (method === "channels" && body["recipient_id"] === "777") return json({ id: "777" });
        if (method === "@me") return json({ id: "123456", bot: true });
        if (method === "getUpdates") {
          offset = body["offset"] ?? 0;
          connected = true;
          await Bun.sleep(50);
          return json(updates.filter((u) => u["update_id"] >= offset));
        }
        if (method === "sendMessage" || method === "messages") {
          const id = 500 + posts.length;
          posts.push({
            id,
            channel: String(body["chat_id"] ?? url.pathname.split("/").at(-2)),
            text: body["text"] ?? body["content"],
            mentions: body["allowed_mentions"],
          });
          if (beforeAck) await beforeAck(body["content"]);
          return json(tg ? { message_id: id } : { id: String(id) });
        }
        return new Response(null, { status: 404 });
      },
      websocket: {
        open(ws) {
          send = (x) => ws.send(x);
          send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }));
        },
        message(ws, x) {
          const pkt = JSON.parse(String(x));
          if (pkt.op === 1) ws.send(JSON.stringify({ op: 11 }));
          if (pkt.op === 6) {
            resumed = pkt.d.session_id === "a" && pkt.d.seq === seq - 1;
            ws.send(JSON.stringify({ op: 0, s: seq++, t: "RESUMED", d: {} }));
          }
          if (pkt.op === 2) {
            ws.send(
              JSON.stringify({
                op: 0,
                s: seq++,
                t: "READY",
                d: { session_id: "a", user: { id: "123456" } },
              }),
            );
            connected = true;
          }
        },
        close() {
          send = undefined;
        },
      },
    });
    const local = join(dir, "cli.js");
    const bundle = await Bun.file(bin).text();
    await Bun.write(
      local,
      bundle
        .replaceAll("https://api.telegram.org", server.url.origin)
        .replaceAll("https://discord.com/api/v10", server.url.origin)
        .replaceAll("wss://gateway.discord.gg", "ws://127.0.0.1:" + server.port),
    );
    const spawn = (args: string[]) =>
      Bun.spawn([process.execPath, local, ...args], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
    const run = async (...args: string[]) => {
      const p = spawn([...args, "--json"]);
      const out = await new Response(p.stdout).text(),
        err = await new Response(p.stderr).text();
      expect(out + err).not.toContain("fake-test-token");
      expect(out + err).not.toContain("fake.discord.token");
      expect(await p.exited, err + out).toBe(0);
      return JSON.parse(out);
    };
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        if (fn()) return;
        await Bun.sleep(60);
      }
      throw new Error(
        "Timed out " +
          JSON.stringify({
            network,
            connected,
            offset,
            posts,
            status: await run(network, "status"),
          }),
      );
    };
    let worker: ReturnType<typeof spawn> | undefined;
    const start = async () => {
      connected = false;
      worker = spawn(["daemon", "run", "--interval", "1"]);
      await until(() => connected);
    };
    const stop = async () => {
      if (worker) {
        worker.kill();
        await worker.exited;
        worker = undefined;
      }
    };
    const emit = (
      id: number,
      text: string,
      reply?: number,
      owner = 777,
      group = false,
      groupId = "222",
    ) => {
      const n = seq++;
      if (tg)
        updates.push({
          update_id: n,
          message: {
            message_id: id,
            from: { id: owner, is_bot: false },
            chat: { id: group ? -222 : 777, type: group ? "supergroup" : "private" },
            date: Math.floor(Date.now() / 1000),
            text,
            ...(reply ? { reply_to_message: { message_id: reply } } : {}),
          },
        });
      else
        send!(
          JSON.stringify({
            op: 0,
            s: n,
            t: "MESSAGE_CREATE",
            d: {
              id: String(id),
              channel_id: group ? groupId : "777",
              author: { id: String(owner) },
              type: reply ? 19 : 0,
              content: text,
              ...(group ? { guild_id: "555" } : {}),
              ...(reply
                ? {
                    message_reference: {
                      message_id: String(reply),
                      channel_id: group ? groupId : "777",
                    },
                  }
                : {}),
            },
          }),
        );
    };
    try {
      await run("init");
      await run("create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol");
      const { task } = await run("ask", "max", "private login redirect");
      if (tg) {
        const refused = spawn(["telegram", "connect", "--owner", "777"]);
        expect(await refused.exited).not.toBe(0);
        expect((await run(network, "status")).configured).toBe(false);
        webhook = false;
      }
      await run(network, "connect", "--owner", "777", "--dm", "max");
      await run(network, "bind", tg ? "-222" : "222", "max");
      await start();
      emit(10, "other", undefined, 999);
      emit(11, "unrelated", 99);
      emit(12, "link #1");
      emit(12, "link #1");
      await until(() => posts.some((p) => p["text"].includes("Linked #1")));
      expect(posts).toHaveLength(1);
      expect((await run("tasks")).length).toBe(1);
      await stop();
      await start();
      emit(13, "continue", 500);
      emit(13, "continue", 500);
      await until(() => posts.some((p) => p["text"].includes("#2 completed")));
      expect((await run("task", "2")).task.agentId).toBe(task.agentId);
      if (!tg) {
        send!(JSON.stringify({ op: 7, d: null }));
        await until(() => resumed);
        send!(
          JSON.stringify({
            op: 0,
            t: "MESSAGE_CREATE",
            s: seq++,
            d: {
              id: "1001",
              channel_id: "777",
              type: 0,
              author: { id: "777" },
              webhook_id: "2",
              content: "ignore",
            },
          }),
        );
      } else {
        updates.push({
          update_id: seq++,
          message: {
            message_id: 1111,
            chat: { type: "private", id: 777 },
            from: { id: 777, is_bot: true },
            text: "ignore",
            date: Math.floor(Date.now() / 1000),
          },
        });
      }
      emit(14, "briefing");
      emit(15, "suggest login redirect");
      emit(16, "random", undefined, 777, true);
      emit(17, (tg ? "@FriendsBot" : "<@123456>") + " investigate", undefined, 777, true);
      await until(() => posts.some((p) => p["text"].includes("#3 completed")));
      expect(posts.some((p) => p["text"].includes("Completed"))).toBe(true);
      expect(posts.some((p) => p["text"].includes("resume #2"))).toBe(true);
      expect(
        posts
          .filter((p) => p["channel"].endsWith("222"))
          .every((p) => !p["text"].includes("Private answer")),
      ).toBe(true);
      expect(posts.some((p) => p["text"].includes("Private answer"))).toBe(true);
      if (!tg) expect(posts.every((p) => p["mentions"]?.parse?.length === 0)).toBe(true);
      else expect(offset).toBeGreaterThan(3);
      expect(await run("tasks")).toHaveLength(3);
      const briefings = () => posts.filter((p) => p["text"].includes("GetTomo daily briefing"));
      expect(briefings()).toHaveLength(1);
      await run(network, "briefing", "00:00");
      await until(() => briefings().length === 2);
      expect(briefings()[1]?.["channel"]).toBe("777");
      // Group run controls are Slack-only: here "runs" is an ordinary prompt for the DM Friend.
      emit(18, "runs");
      await until(() => posts.some((p) => p["text"].includes("#4 completed")));
      expect(posts.some((p) => p["text"].startsWith("Runs ("))).toBe(false);
      expect((await run("task", "4")).task.prompt).toBe("runs");
      if (tg) {
        const unsupported = spawn([network, "bind", "-222", "max", "--share-results"]);
        expect(await unsupported.exited).not.toBe(0);
        expect((await run(network, "status")).bindings[0].share).toBe(0);
      } else {
        const textIn = (channel: string) =>
          posts
            .filter((p) => p["channel"] === channel)
            .map((p) => p["text"])
            .join("");
        await run(network, "bind", "333", "max");
        const status = await run(network, "bind", "222", "max", "--share-results");
        expect(status.bindings).toContainEqual({ channel: "C222", target: "max", share: 1 });
        expect(status.bindings).toContainEqual({ channel: "C333", target: "max", share: 0 });
        // Simulate a slow API response while the worker is still draining a long answer.
        let healthyDuringSend = false;
        beforeAck = async (content) => {
          if (content.includes("Agent result")) {
            const db = new Database(join(env.GETTOMO_HOME, "discord.db"), { readwrite: true });
            try {
              db.run("UPDATE pairing SET heartbeat=0");
            } finally {
              db.close();
            }
          } else if (content.includes("🚀 end")) {
            healthyDuringSend = (await run(network, "status")).active;
            beforeAck = undefined;
          }
        };
        emit(19, "<@123456> ignore non-owner", undefined, 999, true);
        emit(20, "<@123456> long response test", undefined, 777, true);
        await until(() => !beforeAck && textIn("222").includes("🚀 end"));
        expect(healthyDuringSend).toBe(true);
        expect(textIn("222")).toContain(longAnswer);
        const sharedReply = posts.filter((p) => p["channel"] === "222").at(-1)!["id"];
        emit(21, "<@123456> independent", undefined, 777, true, "333");
        await until(() => textIn("333").includes("#6 completed"));
        expect(textIn("333")).not.toContain("Private answer");
        // Revoke before acknowledging the first fragment. Nothing more should be shared.
        let revoked = false;
        beforeAck = async (content) => {
          if (!content.includes("Agent result")) return;
          const restored = await run(network, "bind", "222", "max");
          revoked = restored.bindings.some(
            (b: Data) => b["channel"] === "C222" && b["share"] === 0,
          );
          beforeAck = undefined;
        };
        emit(24, "<@123456> long response test", undefined, 777, true);
        await until(() => revoked);
        const afterRevoke = textIn("222");
        emit(22, "<@123456> stale follow-up", sharedReply, 777, true);
        emit(23, "<@123456> new request", undefined, 777, true);
        await until(() => textIn("222").includes("#8 completed"));
        expect((await run("task", "8")).task.prompt).toBe("new request");
        expect(textIn("222").slice(afterRevoke.length)).not.toContain("work ");
        expect(textIn("222")).not.toContain("Private answer");
        expect(
          posts.every(
            (p) => p["mentions"]?.parse?.length === 0 && p["mentions"]?.replied_user === false,
          ),
        ).toBe(true);
      }
      await run(network, "disconnect");
      expect((await run(network, "status")).configured).toBe(false);
    } finally {
      await stop();
      server.stop(true);
    }
  }, 60000);
}
