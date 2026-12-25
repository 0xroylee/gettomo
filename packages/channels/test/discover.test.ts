import { expect, spyOn, test } from "bun:test";
import {
  createSlackAppFromManifest,
  DISCORD_PRIMARY_PERMISSIONS,
  generatePairingCode,
  inspectTelegramUpdates,
  isPairingCodeDmText,
  listDiscordChannels,
  listSlackChannels,
  matchesPairingCode,
  sendWelcomeDm,
  SLACK_APP_MANIFEST_JSON,
  verifyDiscordCredentials,
  verifySlackCredentials,
  verifyTelegramCredentials,
  WELCOME_DM,
  waitForDiscordOwnerDm,
  waitForSlackOwnerDm,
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
    expect(BigInt(DISCORD_PRIMARY_PERMISSIONS) & 64n).toBe(64n);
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

const pairingCode = "A2B3C4";
const slackPairing = {
  appToken: "xapp-fixture",
  botToken: "xoxb-fixture",
  team: "T1",
  bot: "UBOT",
  code: pairingCode,
};
const discordPairing = { botToken: "fixture.bot", botId: "123", code: pairingCode };

test("pairing codes use a 32-character alphabet and match only a complete pair command", () => {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  expect(new Set(alphabet).size).toBe(32);
  for (let i = 0; i < 64; i++) {
    const code = generatePairingCode();
    expect(code).toHaveLength(6);
    expect([...code].every((char) => alphabet.includes(char))).toBe(true);
    expect(code).toMatch(/[2-9]/);
    expect(code).toMatch(/[A-HJ-NP-Z]/);
    expect(matchesPairingCode("  PaIr\t" + code.toLowerCase() + "  ", code)).toBe(true);
    expect(isPairingCodeDmText("  PaIr\t" + code.toLowerCase() + "  ")).toBe(true);
  }
  for (const text of [
    "pair A2B3C5",
    "pair A2B3C",
    "pair A2B3C4 more",
    "re: pair A2B3C4",
    "pair-A2B3C4",
  ])
    expect(matchesPairingCode(text, pairingCode)).toBe(false);
  expect(matchesPairingCode("pair A2B3C4", "")).toBe(false);
  expect(matchesPairingCode("pair A2B3C4", " a2b3c4 ")).toBe(true);
});

test.each([
  "pair A0B3C4",
  "pair A1B3C4",
  "pair AOB3C4",
  "pair values",
  "pair 234567",
  "pair ABCDEF",
  "pair AIB3C4",
  "pair A2B3C4 extra",
  "alex: pair A2B3C4",
])("only a standalone command from the pairing alphabet is reserved: %s", (text) =>
  expect(isPairingCodeDmText(text)).toBe(false),
);

test("Slack acknowledges only the pairing message from a human in the verified workspace", async () => {
  const closed = Promise.withResolvers<void>();
  const acknowledgements: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, listener) {
      if (listener.upgrade(req)) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "hello" }));
        const payload = {
          team_id: "T1",
          authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
          event: { type: "message", channel: "D1", user: "UOWNER", text: "pair " + pairingCode },
        };
        const invalid = [
          { ...payload, team_id: "T2" },
          { ...payload, authorizations: undefined },
          { ...payload, authorizations: [{ team_id: "T1", user_id: "UBOT" }] },
          { ...payload, authorizations: [{ team_id: "T2", user_id: "UBOT", is_bot: true }] },
          { ...payload, is_ext_shared_channel: true },
          { ...payload, authorizations: [{ user_id: "UOTHER", is_bot: true }] },
          { ...payload, authorizations: [{ user_id: "UBOT", is_bot: false }] },
          ...[
            { user: "UCOWORKER", text: "pair ZZZZZZ" },
            { user: "UBOT" },
            { bot_id: "B1" },
            { app_id: "A1" },
            { subtype: "message_changed" },
            { channel: "C1" },
            { thread_ts: "100.001" },
          ].map((event) => ({ ...payload, event: { ...payload.event, ...event } })),
        ];
        for (const [i, value] of invalid.entries())
          ws.send(JSON.stringify({ type: "events_api", envelope_id: String(i), payload: value }));
        for (const envelope_id of [undefined, "", "  "])
          ws.send(JSON.stringify({ type: "events_api", envelope_id, payload }));
        ws.send(JSON.stringify({ type: "events_api", envelope_id: "matched", payload }));
      },
      message(_ws, text) {
        acknowledgements.push(JSON.parse(String(text)));
      },
      close() {
        closed.resolve();
      },
    },
  });
  try {
    const result = await waitForSlackOwnerDm(
      { ...slackPairing, timeoutMs: 1000 },
      async (token) => {
        expect(token).toBe(slackPairing.appToken);
        return "ws://127.0.0.1:" + server.port;
      },
    );
    expect(result).toEqual({ ownerId: "UOWNER" });
    await closed.promise;
    expect(acknowledgements).toEqual([{ envelope_id: "matched" }]);
  } finally {
    server.stop(true);
  }
});

test.each([
  "ws://example.invalid",
  "wss://evil.example",
  "wss://user:pass@gateway.discord.gg",
  "ws://127.0.0.1",
  "wss://gateway.discord.gg/?token=fixture-secret",
  "wss://gateway.discord.gg/#fragment",
  "wss://gateway.discord.gg:8443",
])("Discord rejects untrusted Gateway URL %s before opening a socket", async (gatewayUrl) => {
  const socket = spyOn(globalThis, "WebSocket");
  try {
    await expect(
      waitForDiscordOwnerDm({ ...discordPairing, gatewayUrl, timeoutMs: 50 }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "Expected Discord Gateway URL.",
    });
    expect(socket).not.toHaveBeenCalled();
  } finally {
    socket.mockRestore();
  }
});

test("Discord verifies READY, ignores non-owner candidates, and handles heartbeat requests", async () => {
  const closed = Promise.withResolvers<void>();
  const outgoing: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, listener) {
      if (listener.upgrade(req)) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 100 } }));
      },
      message(ws, text) {
        const packet = JSON.parse(String(text));
        outgoing.push(packet);
        const valid = { content: "pair " + pairingCode, author: { id: "234", username: "Owner" } };
        const dispatch = (t: string, d: unknown, s = 1) =>
          ws.send(JSON.stringify({ op: 0, t, s, d }));
        if (packet.op === 2) {
          dispatch("MESSAGE_CREATE", valid);
          dispatch("READY", { user: { id: "123" } }, 2);
          dispatch("MESSAGE_CREATE", { ...valid, guild_id: "456" });
          dispatch("MESSAGE_CREATE", {
            ...valid,
            type: 19,
            message_reference: { message_id: "456" },
          });
          dispatch("MESSAGE_CREATE", {
            ...valid,
            type: 0,
            message_reference: { message_id: "456" },
          });
          dispatch("MESSAGE_CREATE", { ...valid, type: 0, referenced_message: { id: "456" } });
          dispatch("MESSAGE_CREATE", { ...valid, application_id: "456" });
          dispatch("MESSAGE_CREATE", { ...valid, webhook_id: "456" });
          dispatch("MESSAGE_CREATE", { ...valid, author: { id: "123" } });
          dispatch("MESSAGE_CREATE", { ...valid, author: { id: "456", bot: true } });
          dispatch("MESSAGE_CREATE", { ...valid, author: { id: "456", system: true } });
          dispatch(
            "MESSAGE_CREATE",
            { ...valid, author: { id: "456" }, content: "pair ZZZZZZ" },
            9,
          );
          ws.send(JSON.stringify({ op: 1 }));
        } else if (packet.op === 1) {
          ws.send(JSON.stringify({ op: 11 }));
          dispatch(
            "MESSAGE_CREATE",
            { ...valid, type: 0, message_reference: null, referenced_message: null },
            10,
          );
        }
      },
      close() {
        closed.resolve();
      },
    },
  });
  try {
    expect(
      await waitForDiscordOwnerDm({
        ...discordPairing,
        timeoutMs: 1000,
        gatewayUrl: "ws://127.0.0.1:" + server.port,
      }),
    ).toEqual({ ownerId: "234", username: "Owner" });
    await closed.promise;
    expect(outgoing).toEqual([
      {
        op: 2,
        d: {
          token: "fixture.bot",
          intents: 4096,
          properties: { os: process.platform, browser: "gettomo", device: "gettomo" },
        },
      },
      { op: 1, d: 9 },
    ]);
  } finally {
    server.stop(true);
  }
});

test.each(["abort", "timeout", "fatal close", "invalid session"])(
  "Discord pairing closes and stops heartbeats on %s",
  async (why) => {
    const abort = new AbortController();
    const closed = Promise.withResolvers<void>();
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, listener) {
        if (listener.upgrade(req)) return;
        return new Response(null, { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 200 } }));
        },
        message(ws, text) {
          requests++;
          if (JSON.parse(String(text)).op !== 2) return;
          if (why === "abort") abort.abort();
          if (why === "fatal close") ws.close(4014);
          if (why === "invalid session") ws.send(JSON.stringify({ op: 9 }));
        },
        close() {
          closed.resolve();
        },
      },
    });
    try {
      expect(
        await waitForDiscordOwnerDm({
          ...discordPairing,
          timeoutMs: why === "timeout" ? 100 : 1000,
          gatewayUrl: "ws://127.0.0.1:" + server.port,
          signal: abort.signal,
        }),
      ).toBeNull();
      await closed.promise;
      await Bun.sleep(210);
      expect(requests).toBe(1);
    } finally {
      server.stop(true);
    }
  },
);

test("Slack cancellation also aborts URL acquisition and prevents a late connection", async () => {
  const abort = new AbortController();
  const acquiring = Promise.withResolvers<AbortSignal>();
  const wait = waitForSlackOwnerDm(
    { ...slackPairing, signal: abort.signal },
    async (_token, signal) => {
      const stopped = Promise.withResolvers<string>();
      signal.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
      acquiring.resolve(signal);
      return stopped.promise;
    },
  );
  const signal = await acquiring.promise;
  abort.abort();
  expect(await wait).toBeNull();
  expect(signal.aborted).toBe(true);
});
