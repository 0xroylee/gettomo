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
        if (network === "slack") {
          socketUrl = "wss://unused.invalid/socket";
          expect((await invoke("--owner", owner)).status).toBe(6);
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
    async select(label, options) {
      process.stdout.write("SELECT:" + label + "\\n");
      if (label.includes("Runtime")) return options.find((row) => row.value === "rex").value;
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
    const runInteractive = async (...args: string[]) => {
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
    expect(slackOut.stdout).toContain("Detected Slack owner · U09AUTO");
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
