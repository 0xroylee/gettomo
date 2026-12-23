import { expect, spyOn, test } from "bun:test";
import {
  createSlackAppFromManifest,
  DISCORD_PRIMARY_PERMISSIONS,
  inspectTelegramUpdates,
  listDiscordChannels,
  listSlackChannels,
  sendWelcomeDm,
  SLACK_APP_MANIFEST_JSON,
  verifyDiscordCredentials,
  verifySlackCredentials,
  verifyTelegramCredentials,
  WELCOME_DM,
} from "../src/index.ts";

const mockFetch = (handler: (...args: Parameters<typeof fetch>) => Promise<Response>) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: fetch.preconnect }),
  );

test("Slack verification and discovery use only the stateless transport methods", async () => {
  const tokens = { appToken: "xapp-fixture", botToken: "xoxb-fixture" };
  const calls: string[] = [];
  const identity = await verifySlackCredentials(tokens, (credentials) => {
    expect(credentials).toEqual(tokens);
    return {
      identity: async () => {
        calls.push("identity");
        return { team: "T1", bot: "U1" };
      },
      verifyApp: async (token) => {
        expect(token).toBe(tokens.appToken);
        calls.push("verifyApp");
      },
    };
  });
  expect(identity).toEqual({ team: "T1", bot: "U1" });
  expect(calls).toEqual(["identity", "verifyApp"]);
  const channels = [{ id: "C1", name: "engineering", isPrivate: true }];
  expect(await listSlackChannels(tokens, () => ({ listChannels: async () => channels }))).toEqual(
    channels,
  );
  await expect(verifySlackCredentials({ ...tokens, appToken: "invalid" })).rejects.toMatchObject({
    code: "usage",
  });
});

test("Discord discovers only guild text channels and falls back to bot ID for the invite", async () => {
  const requests = mockFetch(async (req, options) => {
    const method = String(req).replace("https://discord.com/api/v10/", "");
    expect(options?.method).toBe("GET");
    switch (method) {
      case "users/@me":
        return Response.json({ id: "101", bot: true, username: "GetTomo" });
      case "oauth2/applications/@me":
        return new Response(null, { status: 403 });
      case "users/@me/guilds":
        return Response.json([{ id: "202", name: "Work" }]);
      case "guilds/202/channels":
        return Response.json([
          { id: "303", name: "text", type: 0 },
          { id: "304", name: "forum", type: 15 },
          { id: "305", name: "thread", type: 11 },
        ]);
      default:
        throw new Error("Unexpected request");
    }
  });
  try {
    const bot = await verifyDiscordCredentials("fixture.bot");
    expect(bot).toMatchObject({ botId: "101", applicationId: "101", username: "GetTomo" });
    expect(new URL(bot.inviteUrl).searchParams.get("permissions")).toBe(
      DISCORD_PRIMARY_PERMISSIONS,
    );
    expect(BigInt(DISCORD_PRIMARY_PERMISSIONS) & 16n).toBe(0n);
    expect(await listDiscordChannels("fixture.bot")).toEqual([
      { id: "303", name: "text", guildId: "202", guildName: "Work" },
    ]);
  } finally {
    requests.mockRestore();
  }
});

test("Telegram discovery does not advance offsets and distinguishes private owners, groups and conflicts", async () => {
  let responseStatus = 200;
  let webhook = "";
  const human = { id: 78, first_name: "Alex", last_name: "Example" };
  const group = { id: -1001234567890, type: "supergroup", title: "Engineering" };
  const updates = [
    {
      message: {
        from: human,
        chat: { id: 78, type: "private" },
        text: " /START@fixture_bot payload ",
      },
    },
    {
      message: {
        from: human,
        chat: { id: 78, type: "private" },
        text: " /START@fixture_bot payload ",
      },
    },
    { message: { from: { id: 90, is_bot: true }, chat: { id: 90, type: "private" } } },
    { message: { from: human, chat: { id: 91, type: "private" } } },
    { message: { from: { id: 79 }, chat: { id: 79, type: "private" }, text: "hello" } },
    { message: { from: { id: 80 }, chat: { id: 80, type: "private" } } },
    { message: { from: { id: 81 }, chat: { id: 81, type: "private" }, text: "/starter" } },
    { message: { from: human, chat: group } },
    { my_chat_member: { chat: group } },
    { my_chat_member: { chat: { id: -92, type: "channel", title: "Broadcast" } } },
  ];
  const requests = mockFetch(async (req, options) => {
    const method = String(req).split("/").at(-1);
    switch (method) {
      case "getMe":
        return Response.json({
          ok: true,
          result: { id: 123, is_bot: true, username: "gettomo_bot" },
        });
      case "getWebhookInfo":
        return Response.json({ ok: true, result: { url: webhook } });
      case "getUpdates":
        expect(JSON.parse(String(options?.body))).toEqual({
          timeout: 0,
          allowed_updates: ["message", "my_chat_member"],
        });
        if (responseStatus === 0) throw new TypeError("offline");
        return Response.json({ ok: true, result: updates }, { status: responseStatus });
      default:
        throw new Error("Unexpected request");
    }
  });
  try {
    expect(await verifyTelegramCredentials("123:fixture")).toEqual({
      botId: "123",
      username: "gettomo_bot",
      botUrl: "https://t.me/gettomo_bot",
    });
    webhook = "https://example.test";
    await expect(verifyTelegramCredentials("123:fixture")).rejects.toMatchObject({
      code: "usage",
      message: expect.stringContaining("active webhook"),
    });
    expect(await inspectTelegramUpdates("123:fixture")).toEqual({
      owners: [{ id: "78", label: "Alex Example" }],
      chats: [{ id: "-1001234567890", title: "Engineering" }],
      conflict: false,
    });
    for (const status of [409, 0]) {
      responseStatus = status;
      expect(await inspectTelegramUpdates("123:fixture")).toEqual({
        owners: [],
        chats: [],
        conflict: true,
      });
    }
  } finally {
    requests.mockRestore();
  }
});

test("Discord welcome DM disables embeds and mentions and sanitizes failures", async () => {
  const requests = mockFetch(async (req, options) => {
    const path = String(req);
    const body = JSON.parse(String(options?.body));
    if (path.endsWith("users/@me/channels")) {
      expect(body).toEqual({ recipient_id: "123" });
      return Response.json({ id: "456" });
    }
    expect(path).toEndWith("/channels/456/messages");
    expect(body).toEqual({
      content: WELCOME_DM,
      flags: 4,
      allowed_mentions: { parse: [], replied_user: false },
    });
    return Response.json({ id: "789" });
  });
  try {
    expect(await sendWelcomeDm("discord", { botToken: "fixture.bot" }, "123", WELCOME_DM)).toEqual({
      sent: true,
    });
    requests.mockRejectedValue(new Error("fixture.bot"));
    const failure = await sendWelcomeDm("discord", { botToken: "fixture.bot" }, "123", WELCOME_DM);
    expect(failure.sent).toBe(false);
    expect(JSON.stringify(failure)).not.toContain("fixture.bot");
  } finally {
    requests.mockRestore();
  }
});

test("Slack manifest app creation mints Socket Mode app tokens, discovers owner ID, and redacts secrets", async () => {
  await expect(createSlackAppFromManifest("xoxb-wrong-token-kind")).rejects.toMatchObject({
    code: "usage",
  });
  const configToken = "xoxe.xoxp-1-secret-config-token";
  let failCreate: string | null = null;
  let omitOwner = false;
  const requests = mockFetch(async (req, options) => {
    const url = String(req);
    expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer " + configToken);
    if (url.endsWith("/auth.test")) {
      return omitOwner
        ? Response.json({ ok: false, error: "not_allowed_token_type" })
        : Response.json({ ok: true, user_id: "U09OWNER1", team_id: "T01TEAM" });
    }
    expect(url).toBe("https://slack.com/api/apps.manifest.create");
    expect(JSON.parse(String(options?.body))).toEqual({
      manifest: SLACK_APP_MANIFEST_JSON,
      generate_app_token: true,
    });
    if (failCreate) {
      return Response.json({ ok: false, error: failCreate, secret: configToken });
    }
    return Response.json({
      ok: true,
      app_id: "A09NEWAPP",
      app_token: "xapp-1-A09NEWAPP-generated",
      credentials: {
        client_id: "client-id",
        client_secret: "private-client-secret",
        signing_secret: "private-signing-secret",
      },
    });
  });
  try {
    const created = await createSlackAppFromManifest(configToken);
    expect(created).toEqual({
      appId: "A09NEWAPP",
      appToken: "xapp-1-A09NEWAPP-generated",
      ownerId: "U09OWNER1",
      oauthSettingsUrl: "https://api.slack.com/apps/A09NEWAPP/oauth",
    });
    expect(JSON.stringify(created)).not.toContain("private-");

    omitOwner = true;
    expect((await createSlackAppFromManifest(configToken)).ownerId).toBeNull();

    failCreate = "token_expired";
    const expired = await createSlackAppFromManifest(configToken).catch((err: unknown) => err);
    expect(expired).toMatchObject({ code: "usage" });
    expect(String(expired)).not.toContain(configToken);
  } finally {
    requests.mockRestore();
  }
});
