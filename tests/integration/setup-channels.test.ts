import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bin, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);
const telegramResponse = (result: unknown) => Response.json({ ok: true, result });

for (const network of ["slack", "discord", "telegram"] as const) {
  test(
    network + " setup verifies credentials before replacement and sends a welcome DM",
    async () => {
      const s = sandbox();
      s.setup();
      let reject = false;
      let webhook = false;
      let socketUrl = "wss://wss-primary.slack.com/link/?ticket=1";
      let otherCredentials = false;
      let failDm = false;
      let sent = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          const method = path.split("/").at(-1);
          if (reject && ["auth.test", "@me", "getMe"].includes(method ?? ""))
            return new Response(null, { status: 401 });
          if (path.endsWith("users/@me"))
            return Response.json({ id: "123", bot: true, username: "gettomo" });
          if (path.endsWith("applications/@me")) return Response.json({ id: "456" });
          if (path.endsWith("users/@me/channels")) return Response.json({ id: "789" });
          switch (method) {
            case "auth.test":
              return Response.json({ ok: true, team_id: "T1", user_id: "UBOT", bot_id: "B1" });
            case "apps.connections.open":
              return Response.json({ ok: true, url: socketUrl });
            case "conversations.list":
              return Response.json({
                ok: true,
                channels: [{ id: "C11", name: "engineering", is_member: true }],
              });
            case "getMe":
              return telegramResponse({ id: 123, username: "gettomo_bot", is_bot: true });
            case "getWebhookInfo":
              return telegramResponse({ url: webhook ? "https://unused.invalid/hook" : "" });
            case "chat.postMessage":
            case "messages":
            case "sendMessage":
              if (failDm) return new Response(null, { status: 403 });
              sent++;
              return telegramResponse({ id: "25" });
            default:
              return new Response(null, { status: 404 });
          }
        },
      });
      const fixture = join(s.dir, "channel-setup.js");
      writeFileSync(
        fixture,
        readFileSync(bin, "utf8")
          .replaceAll("https://slack.com/api/", server.url.href + "api/")
          .replaceAll("https://api.telegram.org", server.url.origin)
          .replaceAll("https://discord.com/api/v10", server.url.origin),
      );
      const invoke = async (...args: string[]) => {
        const child = Bun.spawn(["bun", fixture, network, "setup", "--yes", "--json", ...args], {
          cwd: s.dir,
          env: s.env({
            SLACK_APP_TOKEN: "xapp-fixture",
            SLACK_BOT_TOKEN: otherCredentials ? "xoxb-other" : "xoxb-fixture",
            DISCORD_BOT_TOKEN: otherCredentials ? "other.bot" : "fixture.bot",
            TELEGRAM_BOT_TOKEN: otherCredentials ? "124:other" : "123:fixture",
          }),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [status, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { status, data: JSON.parse(stdout), stderr };
      };
      const owner = network === "slack" ? "UOWNER" : "234";
      const nextOwner = network === "slack" ? "UNEW" : "345";
      const binding =
        network === "slack" ? "#engineering" : network === "discord" ? "567" : "-1001234567890";
      try {
        if (network === "discord") {
          const missing = s.run(["discord", "connect", "--owner", "234", "--dm", "off"], {
            DISCORD_BOT_TOKEN: "fixture.bot",
          });
          expect(missing.status).toBe(3);
          expect(missing.stderr).toContain("Choose an existing Friend or @group for --dm.");
          expect(missing.stderr).not.toContain("or off");
        }
        if (network === "slack") {
          for (const invalid of ["wss://unused.invalid/socket", "wss://slack.com/socket"]) {
            socketUrl = invalid;
            expect((await invoke("--owner", owner)).status).toBe(6);
          }
          expect(sent).toBe(0);
          socketUrl = "wss://wss-primary.slack.com/link/?ticket=1";
        }
        if (network === "telegram") {
          webhook = true;
          const refused = await invoke("--owner", owner);
          expect(refused.status).toBe(2);
          expect(refused.data.error.message).toContain("active webhook");
          webhook = false;
        }
        const paired = await invoke(
          "--owner",
          owner,
          "--dm",
          "@engineering",
          "--bind",
          binding + "=@engineering",
        );
        expect(paired.status).toBe(0);
        expect(paired.data).toMatchObject({
          action: "connected",
          welcomeDmSent: true,
          status: { owner, dm: "@engineering" },
        });
        expect(sent).toBe(1);
        if (network === "discord")
          expect(paired.data.inviteUrl).toContain(
            "client_id=456&scope=bot%20applications.commands&permissions=309237713920",
          );

        const path = join(s.home, network + ".db");
        const intact = readFileSync(path);
        const updateDb = (sql: string) => {
          const db = new Database(path);
          try {
            db.exec(sql);
          } finally {
            db.close();
          }
        };
        const homeSetup = ["setup", "--yes", "--runtime", "rex"];
        const refuseDamaged = async (sql: string, bindId?: string) => {
          updateDb(sql);
          const bytes = readFileSync(path);
          const stopped = await invoke("--dm", "off");
          expect(stopped.status).toBe(4);
          expect(readFileSync(path)).toEqual(bytes);
          if (bindId) {
            const direct = s.json([network, "bind", bindId, "@engineering"], 4);
            expect(direct.error.code).toBe("blocked");
            expect(readFileSync(path)).toEqual(bytes);
          }
          expect(s.json(homeSetup, 4).error.code).toBe("blocked");
          expect(readFileSync(path)).toEqual(bytes);
          writeFileSync(path, intact);
        };

        await refuseDamaged("UPDATE pairing SET dm='@@invalid'");
        if (network === "slack") {
          await refuseDamaged("UPDATE pairing SET bot=''");
          await refuseDamaged("UPDATE pairing SET team=' '");
        }
        if (network === "telegram") {
          await refuseDamaged("UPDATE pairing SET bot=''");
          await refuseDamaged("UPDATE pairing SET team='124'");
          await refuseDamaged("UPDATE bindings SET share=1", binding);
        }
        if (network === "discord") {
          updateDb(`INSERT INTO discord_threads
            SELECT '12',p.id,b.channel,'13',b.revision,b.activity,'blocked'
            FROM pairing p CROSS JOIN bindings b`);
          const status = s.json(["discord", "status"]);
          expect(status.threads).toEqual(["12"]);
          expect(status.damagedThreads).toBe(0);
          expect((await invoke()).status).toBe(0);
          expect(s.json(homeSetup).action).toBe("kept");
          writeFileSync(path, intact);

          await refuseDamaged("UPDATE pairing SET botToken=' '");
          await refuseDamaged("UPDATE bindings SET share=2", binding);
          await refuseDamaged("UPDATE pairing SET briefing='99:99'");
          await refuseDamaged("INSERT INTO replies VALUES ('unknown','C567','12','13')");
          await refuseDamaged(`INSERT INTO discord_threads
            SELECT '12',p.id,b.channel,'13',b.revision,'invalid','blocked'
            FROM pairing p CROSS JOIN bindings b`);
          await refuseDamaged(`INSERT INTO identities(bot,friend,id,pairing,botToken)
            SELECT '987','max','00000001-0002-0003-0004-000000000005',id,' ' FROM pairing;
            INSERT INTO discord_identity_origins
            SELECT i.id,i.bot,p.owner,p.id,i.friend FROM identities i JOIN pairing p ON i.pairing=p.id`);
          await refuseDamaged(`INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt)
            VALUES ('unknown','C567','12','12','@engineering','bad','fixture')`);
          await refuseDamaged(`INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,state)
            VALUES ('unknown','C567','12','12','@engineering','bad','fixture','damaged')`);
        }

        const conflict = await invoke("--owner", nextOwner);
        expect(conflict.status).toBe(5);
        otherCredentials = true;
        expect((await invoke("--dm", "off")).status).toBe(5);
        otherCredentials = false;
        reject = true;
        expect((await invoke("--replace", "--owner", nextOwner)).status).toBe(6);
        const updated = await invoke("--dm", "off");
        expect(updated.data).toMatchObject({
          action: "updated",
          welcomeDmSent: false,
          status: { owner, dm: null },
        });
        expect(updated.data.status.bindings).toEqual(paired.data.status.bindings);
        expect(sent).toBe(1);

        reject = false;
        failDm = true;
        const replaced = await invoke("--replace", "--owner", nextOwner);
        expect(replaced.status).toBe(0);
        expect(replaced.data).toMatchObject({
          action: "replaced",
          welcomeDmSent: false,
          status: { owner: nextOwner, bindings: [] },
        });
        expect(replaced.data.warning).toContain("Welcome DM could not be sent");
        const failedBind = await invoke(
          "--replace",
          "--owner",
          owner,
          "--bind",
          binding + "=@missing",
        );
        expect(failedBind.status).toBe(3);
        expect(failedBind.stderr).toContain("Welcome DM could not be sent");
        expect(failedBind.stderr.indexOf("Welcome DM")).toBeLessThan(
          failedBind.stderr.indexOf("gettomo:"),
        );
      } finally {
        server.stop(true);
        rmSync(s.dir, { recursive: true, force: true });
      }
    },
  );
}

test("interactive 2-prompt setup creates the starter team, and channel setup auto-creates Slack and binds Discord and Telegram", async () => {
  const s = sandbox();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const authHeader = req.headers.get("Authorization") ?? "";
      switch (path) {
        case "/users/@me":
          return Response.json({ id: "111", bot: true, username: "discord-bot" });
        case "/oauth2/applications/@me":
          return Response.json({ id: "222" });
        case "/users/@me/channels":
          return Response.json({ id: "333" });
        case "/channels/333/messages":
          return Response.json({ id: "444" });
        case "/users/@me/guilds":
          return Response.json([{ id: "555", name: "Fixture Guild" }]);
        case "/guilds/555/channels":
          return Response.json([
            { id: "666", name: "engineering", type: 0 },
            { id: "777", name: "testing", type: 0 },
            { id: "888", name: "forum", type: 15 },
          ]);
        default: {
          switch (path.split("/").at(-1)) {
            case "auth.test":
              return authHeader.includes("xoxe.xoxp-")
                ? Response.json({ ok: true, team_id: "T1", user_id: "U09AUTO" })
                : Response.json({ ok: true, team_id: "T1", user_id: "UBOT", bot_id: "B1" });
            case "apps.manifest.create":
              return Response.json({
                ok: true,
                app_id: "A09CREATED",
                app_token: "xapp-1-A09CREATED-auto",
              });
            case "apps.connections.open":
              return Response.json({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" });
            case "conversations.list":
              return Response.json({ ok: true, channels: [] });
            case "chat.postMessage":
              return Response.json({ ok: true, channel: "D1", ts: "1.0" });
            case "getMe":
              return telegramResponse({ id: 901, username: "fixture_bot", is_bot: true });
            case "getWebhookInfo":
              return telegramResponse({ url: "" });
            case "getUpdates":
              return telegramResponse([
                {
                  message: { from: { id: 905 }, chat: { id: 905, type: "private" }, text: "hello" },
                },
                { message: { from: { id: 906 }, chat: { id: 906, type: "private" } } },
                {
                  message: {
                    from: { id: 902, first_name: "Fixture Owner" },
                    chat: { id: 902, type: "private" },
                    text: "/start",
                  },
                },
                {
                  my_chat_member: {
                    chat: { id: -1001234567890, type: "supergroup", title: "Fixture Group" },
                  },
                },
              ]);
            case "sendMessage":
              return telegramResponse({ message_id: 1 });
            default:
              return new Response(null, { status: 404 });
          }
        }
      }
    },
  });
  try {
    const fixture = join(s.dir, "interactive-setup.js");
    const bundle = readFileSync(bin, "utf8");
    const marker = "  entry: import.meta.path,";
    expect(bundle).toContain(marker);
    writeFileSync(
      fixture,
      bundle
        .replaceAll("https://slack.com/api/", server.url.href + "api/")
        .replaceAll("https://api.telegram.org", server.url.origin)
        .replaceAll("https://discord.com/api/v10", server.url.origin)
        .replace(
          marker,
          marker +
            `
  prompts: {
    async select(label, options, prompt) {
      if (label.includes("DM default")) {
        const fallback = options.find(({ label }) => label === "Automatic fallback");
        if (prompt.description !== "Who handles plain 1-on-1 DMs without a name: prefix. Change via --dm." || !fallback.description.includes("your sole team or teammate"))
          throw new Error("Missing DM routing guidance");
      }
      process.stdout.write("SELECT:" + label + "\\n");
      if (label.includes("Runtime")) return options.find((row) => row.value === "rex").value;
      if (options.some(({ value }) => value === "dm")) throw new Error("A driver without wait must go straight to manual entry");
      if (label.includes("Existing bot pairing") && process.env.FIXTURE_DECLINE_REPLACE && !this.declined) {
        this.declined = true;
        return true;
      }
      if (label.includes("DM default") && process.env.FIXTURE_DM_FRIEND)
        return options.find(({ label }) => label === process.env.FIXTURE_DM_FRIEND).value;
      return options[0].value;
    },
    async multiSelect(label, options) {
      const selected = options.filter(({ value }) => value !== "manual");
      process.stdout.write(label + " => " + selected.map(({ label }) => label).join(", ") + "\\n");
      return selected.map(({ value }) => value);
    },
    async text(label) {
      if (label !== "Owner ID") throw new Error("Unexpected text prompt: " + label);
      return "999";
    },
    async secret(name) { return process.env[name]; },
    async confirm() { return false; },
  },`,
        ),
    );
    const runInteractive = (...args: string[]) => runWithFixtureEnv({}, args);
    const runWithFixtureEnv = async (extra: Record<string, string>, args: string[]) => {
      const child = Bun.spawn(["bun", fixture, ...args], {
        cwd: s.dir,
        stdout: "pipe",
        stderr: "pipe",
        env: s.env({
          GETTOMO_RUNTIME: "paseo",
          GETTOMO_PASEO_URL: "ws://127.0.0.1:9/ws",
          GETTOMO_REX_BIN: "/bin/sh",
          GETTOMO_CODEX_BIN: "/bin/sh",
          GETTOMO_CODEX_MODELS: "fixture-model",
          GETTOMO_CLAUDE_BIN: "/bin/sh",
          GETTOMO_CLAUDE_MODELS: "fixture-sonnet",
          SLACK_CONFIG_TOKEN: "xoxe.xoxp-1-fixture-config",
          SLACK_BOT_TOKEN: "xoxb-fixture-bot",
          DISCORD_BOT_TOKEN: "fixture.bot",
          TELEGRAM_BOT_TOKEN: "901:fixture",
          ...extra,
        }),
      });
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { status, stdout, stderr };
    };

    // 1. Minimal home setup asks only Runtime (when Paseo 127.0.0.1:9 is down) + Provider + Model.
    const homeOut = await runInteractive("setup");
    expect(homeOut.stderr).toBe("");
    expect(homeOut.status).toBe(0);
    const selectPrompts = homeOut.stdout.split("\n").filter((line) => line.startsWith("SELECT:"));
    expect(selectPrompts).toHaveLength(3);
    expect(selectPrompts[0]).toContain("Runtime");
    expect(selectPrompts[1]).toContain("Starter team model · provider");
    expect(selectPrompts[2]).toContain("Starter team model");
    expect(readFileSync(join(s.home, "config.yaml"), "utf8")).toContain("runtime: rex");

    // 2. Slack setup auto-creates the app via SLACK_CONFIG_TOKEN, auto-detects U09AUTO, defaults DM to @engineering, and skips empty channel bindings.
    const slackOut = await runInteractive("slack", "setup");
    expect(slackOut.stderr).toBe("");
    expect(slackOut.status).toBe(0);
    expect(slackOut.stdout).toContain("Created Slack app A09CREATED");
    expect(slackOut.stdout).toContain("Step 2/4 · Verify owner · U09AUTO");
    expect(slackOut.stdout).toContain("Tip: invite the app to a channel later");
    expect(slackOut.stdout).not.toContain("Channel bindings (status only) =>");
    expect(s.json(["slack", "status"])).toMatchObject({
      owner: "U09AUTO",
      dm: "@engineering",
      bindings: [],
    });

    // 3. Discord and Telegram setup bind discovered channels and default DM to @engineering on Enter.
    const discordOut = await runInteractive("discord", "setup");
    expect(discordOut.stderr).toBe("");
    expect(discordOut.status).toBe(0);
    expect(discordOut.stdout).toContain("Fixture Guild / #engineering, Fixture Guild / #testing");
    expect(discordOut.stdout).not.toContain("#forum");

    expect(discordOut.stdout).not.toContain("SELECT:Step 2/4");
    const discordStatus = () => s.json(["discord", "status"]);
    const before = discordStatus();
    const declined = await runInteractive(
      "discord",
      "setup",
      "--replace",
      "--owner",
      "888",
      "--dm",
      "off",
    );
    expect(declined.status).toBe(1);
    expect(declined.stderr).toContain("Setup cancelled.");
    expect(discordStatus()).toEqual(before);

    const invalidDm = await runInteractive(
      "discord",
      "setup",
      "--dm",
      "https://example.invalid/?token=fixture-secret",
    );
    expect(invalidDm.status).toBe(2);
    expect(invalidDm.stdout + invalidDm.stderr).not.toContain("fixture-secret");
    expect(invalidDm.stdout).not.toContain("✓  Step 3/4");
    expect(invalidDm.stderr).toContain("Choose an existing Friend, @group, or off for --dm.");
    expect(discordStatus()).toEqual(before);

    const back = await runWithFixtureEnv({ FIXTURE_DECLINE_REPLACE: "1" }, ["discord", "setup"]);
    expect(back.status).toBe(0);
    expect(back.stdout.match(/SELECT:Step 1\/4 · Existing bot pairing/g)).toHaveLength(2);
    expect(discordStatus().dm).toBe(before.dm);

    expect(
      s.run(["create", "off", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]).status,
    ).toBe(0);
    const friend = await runWithFixtureEnv({ FIXTURE_DM_FRIEND: "off" }, ["discord", "setup"]);
    expect(friend.status).toBe(0);
    expect(discordStatus().dm).toBe("off");
    const fallback = await runWithFixtureEnv({ FIXTURE_DM_FRIEND: "Automatic fallback" }, [
      "discord",
      "setup",
    ]);
    expect(fallback.status).toBe(0);
    expect(discordStatus().dm).toBeNull();
    expect(
      (await runWithFixtureEnv({ FIXTURE_DM_FRIEND: "off" }, ["discord", "setup"])).status,
    ).toBe(0);
    expect((await runInteractive("discord", "setup", "--dm", "off")).status).toBe(0);
    expect(discordStatus().dm).toBeNull();

    const telegramOut = await runInteractive("telegram", "setup");
    expect(telegramOut.stderr).toBe("");
    expect(telegramOut.status).toBe(0);
    expect(telegramOut.stdout).toContain("Channel bindings (status only) => Fixture Group");

    expect(
      s.json(["discord", "status"]).bindings.map((entry: { channel: string }) => entry.channel),
    ).toEqual(["C666", "C777"]);
    expect(s.json(["telegram", "status"])).toMatchObject({
      owner: "902",
      dm: "@engineering",
      bindings: [{ channel: "C-1001234567890", target: "@engineering", share: 0 }],
    });
  } finally {
    server.stop(true);
    rmSync(s.dir, { recursive: true, force: true });
  }
});

for (const [network, manual] of [
  ["slack", false],
  ["discord", false],
  ["slack", true],
] as const) {
  test(network +
    (manual
      ? " carries manual ID input across the live pairing prompt"
      : " replaces a running pairing without acknowledging or queuing the code in its worker"), async () => {
    const s = sandbox();
    const owner = manual ? "UMANUAL" : network === "slack" ? "UOWNER" : "234";
    const wideBotName = "界".repeat(32);
    const outbound: unknown[] = [];
    const acknowledgements: { envelope_id: string; role: string }[] = [];
    let readyListener: (() => void) | undefined;
    let sendDm: ((text: string, owner: boolean) => void) | undefined;
    let disconnect: (() => void) | undefined;
    let deliverToWorker: ((text: string) => void) | undefined;
    let captureWorker = false;
    let workerHeartbeat: number | null = null;
    let workerSequence = 1;
    let closed = 0;
    const slackEvent = (text: string, envelopeId: string, user = owner, stamp = "100.001") => ({
      type: "events_api",
      envelope_id: envelopeId,
      payload: {
        type: "event_callback",
        team_id: "T1",
        authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
        event: { type: "message", channel: "D1", user, text, ts: stamp },
      },
    });
    const discordEvent = (content: string, user: string, seq: number) => ({
      op: 0,
      t: "MESSAGE_CREATE",
      s: seq,
      d: {
        id: "1001",
        channel_id: "789",
        type: 0,
        content,
        author: { id: user, username: user === owner ? "Owner" : "Coworker" },
      },
    });
    const server = Bun.serve<{ role: "worker" | "pairing" }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, listener) {
        const path = new URL(req.url).pathname;
        if (path === "/gateway/" || path === "/socket") {
          if (listener.upgrade(req, { data: { role: captureWorker ? "worker" : "pairing" } }))
            return;
          return new Response(null, { status: 400 });
        }
        if (path.endsWith("/auth.test"))
          return Response.json({ ok: true, team_id: "T1", user_id: "UBOT", bot_id: "B1" });
        if (path.endsWith("/apps.connections.open"))
          return Response.json({ ok: true, url: "ws://127.0.0.1:" + listener.port + "/socket" });
        if (path.endsWith("/conversations.list")) return Response.json({ ok: true, channels: [] });
        if (path.endsWith("/users/@me"))
          return Response.json({ id: "123", username: wideBotName, bot: true });
        if (path.endsWith("/applications/@me")) return Response.json({ id: "456" });
        if (path.endsWith("/users/@me/guilds") || path.endsWith("/456/commands"))
          return Response.json([]);
        if (path.endsWith("/users/@me/channels")) return Response.json({ id: "789" });
        if (path.endsWith("/chat.postMessage") || path.endsWith("/messages")) {
          return req.text().then((body) => {
            outbound.push(
              path.endsWith("/chat.postMessage")
                ? new URLSearchParams(body).get("channel")
                : JSON.parse(body).content,
            );
            return Response.json({ ok: true, channel: "D1", ts: "1.0" });
          });
        }
        return new Response(null, { status: 404 });
      },
      websocket: {
        open(ws) {
          if (network === "discord") {
            ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 200 } }));
          } else if (ws.data.role === "worker") {
            ws.send(JSON.stringify({ type: "hello" }));
            deliverToWorker = (text) => {
              ws.send(JSON.stringify(slackEvent(text, "owner")));
              ws.send(JSON.stringify(slackEvent("ignored", "barrier", "UCOWORKER", "100.002")));
            };
          } else {
            readyListener = () => ws.send(JSON.stringify({ type: "hello" }));
            disconnect = () => ws.send(JSON.stringify({ type: "disconnect" }));
            sendDm = (text, matched) =>
              ws.send(
                JSON.stringify(
                  slackEvent(text, matched ? "owner" : "coworker", matched ? owner : "UCOWORKER"),
                ),
              );
          }
        },
        message(ws, text) {
          const message = JSON.parse(String(text));
          if (network === "slack") {
            const { envelope_id } = message;
            acknowledgements.push({ envelope_id, role: ws.data.role });
          } else if (message.op === 2 && message.d.token === "fixture.bot") {
            const ready = () =>
              ws.send(
                JSON.stringify({
                  op: 0,
                  t: "READY",
                  s: 1,
                  d: { user: { id: "123" }, session_id: "fixture-session" },
                }),
              );
            if (ws.data.role === "worker") {
              if (message.d.intents !== 4608) return;
              ready();
              deliverToWorker = (content) => {
                ws.send(JSON.stringify(discordEvent(content, owner, ++workerSequence)));
                ws.send(JSON.stringify({ op: 1 }));
              };
            } else {
              if (message.d.intents !== 4096) return;
              readyListener = ready;
              sendDm = (content, matched) =>
                ws.send(
                  JSON.stringify(discordEvent(content, matched ? owner : "345", matched ? 3 : 2)),
                );
            }
          } else if (message.op === 1) {
            if (ws.data.role === "worker") workerHeartbeat = message.d;
            ws.send(JSON.stringify({ op: 11 }));
          }
        },
        close(ws) {
          if (ws.data.role === "pairing") closed++;
        },
      },
    });
    const fixture = join(s.dir, "live-owner.js");
    writeFileSync(
      fixture,
      readFileSync(bin, "utf8")
        .replaceAll("https://slack.com/api/", server.url.href + "api/")
        .replaceAll("https://discord.com/api/v10", server.url.origin)
        .replaceAll("wss://gateway.discord.gg", "ws://127.0.0.1:" + server.port + "/gateway"),
    );
    const env = s.env({
      SLACK_APP_TOKEN: "xapp-fixture",
      SLACK_BOT_TOKEN: "xoxb-fixture",
      DISCORD_BOT_TOKEN: "fixture.bot",
    });
    const command = (...args: string[]) =>
      Bun.spawn(["bun", fixture, ...args], {
        cwd: s.dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
    let screen = "";
    const decoder = new TextDecoder();
    await using terminal = new Bun.Terminal({
      cols: 80,
      data(_terminal, data) {
        screen += decoder.decode(data, { stream: true });
      },
    });
    let worker: ReturnType<typeof command> | undefined;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const waitFor = async (ready: () => boolean) => {
      const deadline = Date.now() + 5000;
      while (!ready()) {
        if ((child && child.exitCode !== null) || Date.now() >= deadline)
          throw new Error("Pairing did not reach expected state:\n" + screen);
        await Bun.sleep(10);
      }
    };
    const database = (sql: string) => {
      const db = new Database(join(s.home, network + ".db"), { readonly: true });
      try {
        return db.query(sql).all();
      } finally {
        db.close();
      }
    };
    let offset = 0;
    const answer = async (label: string, input: string) => {
      await waitFor(() => {
        const start = screen.indexOf("◆  " + label, offset);
        if (start < 0) return false;
        const raw = screen.indexOf("\x1b[?2004h", start);
        if (raw < 0) return false;
        offset = raw + "\x1b[?2004h".length;
        return true;
      });
      terminal.write(input);
    };
    try {
      let previous: unknown[] | undefined;
      if (!manual) {
        s.setup();
        const seed = command(network, "connect", "--owner", owner, "--dm", "max");
        expect(await seed.exited, await new Response(seed.stderr).text()).toBe(0);
        previous = database("SELECT id FROM pairing");
        captureWorker = true;
        worker = command("daemon", "run", "--interval", "1");
        await waitFor(() => Boolean(deliverToWorker));
        captureWorker = false;
      }
      child = Bun.spawn(
        ["bun", fixture, network, "setup", "--dm", "off", ...(manual ? [] : ["--replace"])],
        {
          cwd: s.dir,
          terminal,
          env,
        },
      );
      if (!manual) await answer("Step 1/4 · Existing bot pairing", "y");
      if (network === "slack") {
        await answer("Step 1/4 · Bot credentials", "\r");
        await answer("Step 1/4 · Bot credentials", "\r");
        await answer("Step 1/4 · Bot credentials", "\r");
      } else {
        await answer("Step 1/4 · Bot credentials", "\r");
        await answer("Open Discord bot invite link in browser?", "n\r");
      }
      await answer("Step 2/4 · Verify owner", "\r");
      const codes = () => [...screen.matchAll(/Send "pair ([A-Z0-9]{6})"/g)];
      await waitFor(() => Boolean(readyListener && screen.includes("Connecting to ")));
      expect(codes()).toHaveLength(0);
      if (network === "discord") {
        deliverToWorker!("pair A2B3C4");
        await waitFor(() => workerHeartbeat === 2);
        expect(database("SELECT stamp FROM messages WHERE stamp = '1001'")).toEqual([]);
        expect(s.json(["tasks"])).toEqual([]);
      }
      readyListener!();
      await waitFor(() => codes().length === 1);
      if (manual) {
        await answer("Step 2/4 · Verify owner", "\rUMANUAL\r");
      } else {
        if (network === "slack") {
          readyListener = undefined;
          disconnect!();
          await answer("No pairing DM received yet", "\r");
          await waitFor(() => Boolean(readyListener));
          expect(codes()).toHaveLength(1);
          readyListener!();
          await waitFor(() => codes().length === 2);
        } else {
          const description = screen.match(/Send "pair .+? now\./)?.[0];
          expect(description).toContain("界".repeat(8) + "...");
          expect(
            Array.from(description ?? "").reduce(
              (width, char) => width + (char === "界" ? 2 : 1),
              0,
            ),
          ).toBeLessThanOrEqual(72);
        }
        const currentCode = codes().at(-1)![1]!;
        const pair = "pair " + currentCode.toLowerCase();
        if (network === "slack") {
          deliverToWorker!(pair);
          await waitFor(() =>
            acknowledgements.some(({ envelope_id }) => envelope_id === "barrier"),
          );
          expect(database("SELECT stamp FROM messages WHERE stamp = '100.001'")).toEqual([]);
          expect(s.json(["tasks"])).toEqual([]);
          expect(acknowledgements).not.toContainEqual({ envelope_id: "owner", role: "worker" });
        }
        // Simulate Slack redelivery or Discord broadcasting to both listeners.
        if (network === "discord") deliverToWorker!(pair);
        sendDm!("pair " + (currentCode === "A2B3C4" ? "D5E6F7" : "A2B3C4"), false);
        sendDm!(pair, true);
      }
      if (manual) {
        await answer("Step 4/4 · Background daemon", "n");
        expect(screen).not.toContain("No pairing DM received yet");
      } else {
        await waitFor(() => screen.includes("Step 4/4 · Background daemon · running (PID "));
      }
      expect(await child.exited).toBe(0);
      await waitFor(() => closed === (network === "slack" && !manual ? 2 : 1));
      expect(s.json([network, "status"])).toMatchObject({ owner, dm: null });
      expect(screen).toContain(
        "Step 2/4 · Verify owner · " + (network === "discord" ? "Owner (234)" : owner),
      );
      expect(acknowledgements).toEqual(
        network === "slack" && !manual
          ? [
              { envelope_id: "barrier", role: "worker" },
              { envelope_id: "owner", role: "pairing" },
            ]
          : [],
      );
      if (previous) expect(database("SELECT id FROM pairing")).not.toEqual(previous);
      expect(outbound).toHaveLength(1);
      if (network === "slack") expect(outbound).toEqual([owner]);
      expect(s.json(["tasks"])).toEqual([]);
    } finally {
      if (child && child.exitCode === null) child.kill();
      if (worker && worker.exitCode === null) worker.kill();
      await Promise.all([child?.exited, worker?.exited]);
      server.stop(true);
      rmSync(s.dir, { recursive: true, force: true });
    }
  }, 20000);
}
