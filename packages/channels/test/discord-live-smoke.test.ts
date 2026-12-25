import { afterAll, beforeEach, expect, spyOn, test as bunTest } from "bun:test";
import {
  gatewayRefusal,
  httpRefusal,
  liveChecks,
  liveScenarios,
  trackScenario,
} from "./channel-test-plan.ts";
import { FakeSocket } from "./live-smoke-fixture.ts";
import { discordLiveSmoke } from "./discord-live-smoke.ts";

const coverage = trackScenario(liveScenarios.discord);
const test = coverage.tests(bunTest);
beforeEach(coverage.executed);
afterAll(() => expect(coverage.problems(coverage.scope())).toEqual([]));

const env = {
  GETTOMO_DISCORD_LIVE_TEST: "1",
  DISCORD_BOT_TOKEN: "fake.discord.token",
  GETTOMO_DISCORD_LIVE_GUILD_ID: "101",
  GETTOMO_DISCORD_LIVE_CHANNEL_ID: "102",
};
const steps = [
  ["GET", "users/@me"],
  ["GET", "channels/102"],
  ["POST", "channels/102/messages"],
  ["PUT", "channels/102/messages/104/reactions/%F0%9F%91%80/@me"],
  ["DELETE", "channels/102/messages/104/reactions/%F0%9F%91%80/@me"],
  ["POST", "channels/102/messages/104/threads"],
  ["POST", "channels/104/messages"],
  ["PATCH", "channels/104/messages/105"],
  ["GET", "channels/104/messages/105"],
];
const stopCardComponents = [
  {
    type: 1,
    components: [{ type: 2, style: 4, label: "Stop", custom_id: "friends_stop:1" }],
  },
];

function gateway(
  options: {
    resume?: string;
    code?: number;
    friendId?: string;
    badHello?: boolean;
    heartbeatRequests?: boolean;
    acknowledgeHeartbeat?: (seq: unknown) => boolean;
    resumeFrames?: readonly object[];
  } = {},
) {
  const connections: { url: string; socket: FakeSocket }[] = [];
  return {
    connections,
    open: (url: string) => {
      const index = connections.length;
      const ready = {
        op: 0,
        t: "READY",
        s: 4,
        d: {
          user: { id: index === 2 ? options.friendId : "103" },
          session_id: "session",
          resume_gateway_url: options.resume ?? "wss://gateway-us.discord.gg",
        },
      };
      const socket = new FakeSocket((frame) => {
        if (frame["op"] === 2) socket.frame(options.heartbeatRequests ? { op: 1 } : ready);
        if (frame["op"] === 1) {
          if (frame["d"] === null && options.heartbeatRequests) socket.frame(ready);
          if (options.acknowledgeHeartbeat?.(frame["d"]) ?? true) socket.frame({ op: 11 });
        }
        if (frame["op"] === 6) {
          for (const replay of options.resumeFrames ?? [{ op: 0, t: "RESUMED", s: 5 }])
            socket.frame(replay);
        }
      });
      connections.push({ url, socket });
      queueMicrotask(() => {
        if (options.code) socket.peerClose(options.code);
        else socket.frame({ op: 10, d: { heartbeat_interval: options.badHello ? 99 : 45000 } });
      });
      return socket;
    },
  };
}

function fixture(
  alter: (step: number, evidence: object, effects: number[]) => Response | undefined = () =>
    undefined,
) {
  const requests: { url: string; init: BunFetchRequestInit }[] = [];
  const effects: number[] = [];
  const ws = gateway();
  let marker = "";
  return {
    requests,
    effects,
    open: ws.open,
    fetch: async (url: string, init: BunFetchRequestInit) => {
      const step = requests.length;
      requests.push({ url, init });
      const author = { id: "103", bot: true };
      if (step === 2) marker = JSON.parse(String(init.body)).content;
      const reply = {
        id: "105",
        channel_id: "104",
        author,
        content: marker + " delivery check",
        components: stopCardComponents,
      };
      const edited = {
        id: "105",
        channel_id: "104",
        author,
        content: marker + " updated check",
        components: [],
      };
      const evidence = [
        author,
        { id: "102", type: 0, guild_id: "101" },
        { id: "104", channel_id: "102", author, content: marker },
        {},
        {},
        { id: "104", type: 11, guild_id: "101", parent_id: "102", owner_id: "103" },
        reply,
        edited,
        edited,
      ][step];
      if (!evidence) throw new Error("Unexpected request");
      const override = alter(step, evidence, effects);
      if (override) return override;
      if (init.method !== "GET") effects.push(step);
      if (step === 3 || step === 4) return new Response(null, { status: 204 });
      return Response.json(evidence);
    },
  };
}

test("live smoke requires a dedicated opt-in and valid inputs before any fetch", async () => {
  const api = fixture();
  for (const config of [
    { ...env, GETTOMO_DISCORD_LIVE_TEST: undefined },
    { ...env, GETTOMO_DISCORD_LIVE_TEST: "true" },
    { ...env, DISCORD_BOT_TOKEN: undefined },
    { ...env, GETTOMO_DISCORD_LIVE_FRIEND_BOT_TOKEN: "invalid" },
    { ...env, DISCORD_BOT_TOKEN: "Bot " + env.DISCORD_BOT_TOKEN },
    { ...env, GETTOMO_DISCORD_LIVE_GUILD_ID: undefined },
    { ...env, GETTOMO_DISCORD_LIVE_CHANNEL_ID: "102/threads" },
    { ...env, GETTOMO_DISCORD_LIVE_CHANNEL_ID: "99999999999999999999" },
  ]) {
    await expect(discordLiveSmoke(config, api.fetch, api.open)).rejects.toThrow(
      /Set (GETTOMO|DISCORD)_/,
    );
  }
  expect(api.requests).toHaveLength(0);
});

test("live smoke pins its origin and verifies one silent native thread delivery", async () => {
  const api = fixture();
  const marker = await discordLiveSmoke(
    { ...env, DISCORD_API_URL: "https://example.invalid" },
    api.fetch,
    api.open,
  );
  expect(marker).toMatch(/^GetTomo smoke [0-9a-f-]{36}$/);
  expect(api.effects).toEqual([2, 3, 4, 5, 6, 7]);
  expect(api.requests.map(({ url, init }) => [init.method, url])).toEqual(
    steps.map(([method, path]) => [method, "https://discord.com/api/v10/" + path]),
  );
  for (const { init } of api.requests) {
    expect(new Headers(init.headers).get("Authorization")).toBe("Bot " + env.DISCORD_BOT_TOKEN);
    expect(init.redirect).toBe("error");
    expect(init.proxy).toBe(false);
    expect(init.verbose).toBe(false);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
  const quiet = { allowed_mentions: { parse: [], replied_user: false }, flags: 4100 };
  expect(
    api.requests
      .filter(({ init }) => init.method === "POST" || init.method === "PATCH")
      .map(({ init }) => JSON.parse(String(init.body))),
  ).toEqual([
    { ...quiet, content: marker },
    { name: marker },
    { ...quiet, content: marker + " delivery check", components: stopCardComponents },
    {
      allowed_mentions: { parse: [], replied_user: false },
      flags: 4,
      content: marker + " updated check",
      components: [],
    },
  ]);
  coverage.checked(liveChecks.rest, liveChecks.delivery, liveChecks.turnUx);
});

test("live smoke degrades gracefully when Add Reactions returns 403 and fails on 401/429", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    let calls = 0;
    const base = fixture();
    const marker = await discordLiveSmoke(
      env,
      (url, init) => {
        calls++;
        if (url.includes("/reactions/") && init.method === "PUT") {
          base.requests.push({ url, init }, { url, init });
          return Promise.resolve(new Response("Missing Permissions", { status: 403 }));
        }
        return base.fetch(url, init);
      },
      base.open,
    );
    expect(marker).toMatch(/^GetTomo smoke /);
    expect(calls).toBe(8);
    expect(warn).toHaveBeenCalledWith(
      "Discord reaction skipped (HTTP 403: grant Add Reactions to enable phase reactions).",
    );
  } finally {
    warn.mockRestore();
  }

  for (const status of [401, 429]) {
    const failing = fixture((step) =>
      step === 3 ? new Response(env.DISCORD_BOT_TOKEN, { status }) : undefined,
    );
    const error = String(
      await discordLiveSmoke(env, failing.fetch, failing.open).catch((e: unknown) => e),
    );
    expect(error).toContain("Add phase reaction failed. Discord returned HTTP " + status);
    expect(error).not.toContain(env.DISCORD_BOT_TOKEN);
    expect(failing.requests).toHaveLength(4);
  }
});

test.each([
  { step: 0, field: "bot", value: false, error: "Verify bot" },
  { step: 1, field: "id", value: "113", error: "Verify destination" },
  { step: 1, field: "type", value: 1, error: "Verify destination" },
  { step: 1, field: "guild_id", value: "113", error: "Verify destination" },
  { step: 2, field: "id", value: "102", error: "Verify starter" },
  { step: 2, field: "author", value: { id: "113", bot: true }, error: "Verify starter" },
  { step: 5, field: "type", value: 12, error: "Verify public thread" },
  { step: 5, field: "parent_id", value: "113", error: "Verify public thread" },
  { step: 5, field: "guild_id", value: "113", error: "Verify public thread" },
  { step: 5, field: "owner_id", value: "113", error: "Verify public thread" },
  { step: 6, field: "channel_id", value: "113", error: "Verify thread card" },
  { step: 6, field: "components", value: [], error: "Verify thread card" },
  {
    step: 6,
    field: "components",
    value: [{ type: 1, components: [{ type: 2, style: 4, label: "Stop", custom_id: "wrong" }] }],
    error: "Verify thread card",
  },
  { step: 7, field: "components", value: stopCardComponents, error: "Verify card edit" },
  { step: 8, field: "id", value: "113", error: "Verify readback" },
  { step: 8, field: "content", value: "private response body", error: "Verify readback" },
  { step: 8, field: "components", value: stopCardComponents, error: "Verify readback" },
])(
  "live smoke refuses contradictory evidence for $error ($field)",
  async ({ step, field, value, error }) => {
    const api = fixture((index, evidence) =>
      index === step ? Response.json({ ...evidence, [field]: value }) : undefined,
    );
    await expect(discordLiveSmoke(env, api.fetch, api.open)).rejects.toThrow(error);
    expect(api.requests).toHaveLength(step + 1);
  },
);

test.each([401, httpRefusal.error, 429, 503])(
  "live smoke sanitizes HTTP %i and never retries",
  async (status) => {
    const api = fixture((step) =>
      step === 2
        ? new Response(env.DISCORD_BOT_TOKEN + " private response body", { status })
        : undefined,
    );
    const error: unknown = await discordLiveSmoke(env, api.fetch, api.open).catch(
      (failure: unknown) => failure,
    );
    expect(String(error)).toContain(String(status));
    expect(String(error)).not.toContain(env.DISCORD_BOT_TOKEN);
    expect(String(error)).not.toContain("private response body");
    expect(api.requests).toHaveLength(3);
    if (status === httpRefusal.error) coverage.checked(httpRefusal);
  },
);

test("live smoke sanitizes malformed readback after all writes", async () => {
  const api = fixture((step) => (step === 8 ? new Response("private response body") : undefined));
  const error: unknown = await discordLiveSmoke(env, api.fetch, api.open).catch(
    (failure: unknown) => failure,
  );
  expect(String(error)).toContain(
    "Read thread message failed. Discord returned unreadable evidence.",
  );
  expect(String(error)).not.toContain("private response body");
  expect(api.requests).toHaveLength(9);
  expect(api.effects).toEqual([2, 3, 4, 5, 6, 7]);
});

test.each([false, true])(
  "live smoke stops after lost thread acknowledgement (committed=%s)",
  async (committed) => {
    const api = fixture((step, _, effects) => {
      if (step !== 5) return undefined;
      if (committed) effects.push(step);
      throw new DOMException(env.DISCORD_BOT_TOKEN, "TimeoutError");
    });
    const error: unknown = await discordLiveSmoke(env, api.fetch, api.open).catch(
      (failure: unknown) => failure,
    );
    expect(String(error)).toContain("Create public thread failed");
    expect(String(error)).toContain("Inspect the destination for GetTomo smoke");
    expect(String(error)).not.toContain(env.DISCORD_BOT_TOKEN);
    expect(api.requests).toHaveLength(6);
    expect(api.effects).toEqual(committed ? [2, 3, 4, 5] : [2, 3, 4]);
  },
);

test("Gateway identifies, acknowledges heartbeat and resumes before the first Discord write", async () => {
  const api = fixture();
  const ws = gateway();
  await discordLiveSmoke(
    env,
    (url, init) => {
      if (init.method === "POST")
        expect(ws.connections.map(({ socket }) => socket.closes)).toEqual([[4000], [undefined]]);
      return api.fetch(url, init);
    },
    ws.open,
  );
  expect(ws.connections.map(({ url }) => url)).toEqual([
    "wss://gateway.discord.gg/?v=10&encoding=json",
    "wss://gateway-us.discord.gg/?v=10&encoding=json",
  ]);
  expect(ws.connections.map(({ socket }) => socket.sent)).toEqual([
    [
      {
        op: 2,
        d: {
          token: env.DISCORD_BOT_TOKEN,
          intents: 4608,
          properties: { os: process.platform, browser: "gettomo-smoke", device: "gettomo-smoke" },
        },
      },
      { op: 1, d: 4 },
    ],
    [{ op: 6, d: { token: env.DISCORD_BOT_TOKEN, session_id: "session", seq: 4 } }],
  ]);
  coverage.checked(liveChecks.gatewayResume);
});

test.each([
  [{ code: 4004 }, "4004"],
  [{ code: gatewayRefusal.error }, String(gatewayRefusal.error)],
  [{ badHello: true }, "HELLO"],
  [{ resume: "wss://example.invalid/private?token=" + env.DISCORD_BOT_TOKEN }, "untrusted"],
  [{ resume: "wss://gateway.discord.gg:443" }, "untrusted"],
] as const)(
  "Gateway refuses unsafe evidence before Discord writes (%j)",
  async (options, message) => {
    const api = fixture();
    const ws = gateway(options);
    const error = String(
      await discordLiveSmoke(env, api.fetch, ws.open).catch((failure: unknown) => failure),
    );
    expect(error).toContain(message);
    expect(error).toContain("Timing trace");
    expect(error).toContain("WS wss://gateway.discord.gg/");
    expect(error).not.toContain(env.DISCORD_BOT_TOKEN);
    expect(error).not.toContain("private");
    expect(error).not.toContain("Inspect the destination");
    expect(api.requests).toHaveLength(2);
    expect(ws.connections).toHaveLength(1);
    if (message === String(gatewayRefusal.error)) coverage.checked(gatewayRefusal);
  },
);

test.each(["109", "103"])(
  "the optional Friend Gateway uses a distinct identity (%s)",
  async (id) => {
    const api = fixture();
    const ws = gateway({ friendId: id });
    const friendToken = "other.fake.token";
    const run = discordLiveSmoke(
      { ...env, GETTOMO_DISCORD_LIVE_FRIEND_BOT_TOKEN: friendToken },
      (url, init) => {
        if (new Headers(init.headers).get("Authorization") === "Bot " + friendToken) {
          expect(url).toBe("https://discord.com/api/v10/users/@me");
          expect(api.effects).toEqual([]);
          return Promise.resolve(Response.json({ id, bot: true }));
        }
        return api.fetch(url, init);
      },
      ws.open,
    );
    if (id === "103") {
      await expect(run).rejects.toThrow("Use a separate Discord bot");
      expect(api.effects).toEqual([]);
      expect(ws.connections).toHaveLength(2);
    } else {
      await expect(run).resolves.toMatch(/^GetTomo smoke /);
      expect(ws.connections[2]?.socket.sent).toMatchObject([{ op: 2, d: { token: friendToken } }]);
      expect(ws.connections[2]?.socket.closes).toEqual([undefined]);
      expect(api.effects).toEqual([2, 3, 4, 5, 6, 7]);
      coverage.checked(liveChecks.friendGateway);
    }
  },
);

test("Discord opt-in cleanup deletes reply, thread and starter once after readback", async () => {
  const api = fixture();
  const deletes: string[] = [];
  await discordLiveSmoke(
    { ...env, GETTOMO_DISCORD_LIVE_CLEANUP: "1" },
    (url, init) => {
      if (init.method !== "DELETE" || url.includes("/reactions/")) return api.fetch(url, init);
      expect(api.requests).toHaveLength(9);
      deletes.push(url.split("/api/v10/")[1]!);
      return Promise.resolve(new Response(null, { status: 204 }));
    },
    api.open,
  );
  expect(deletes).toEqual([
    "channels/104/messages/105",
    "channels/104",
    "channels/102/messages/104",
  ]);
  coverage.checked(liveChecks.cleanup);
});

test("legacy Discord callers with only a fake fetch never construct a WebSocket", async () => {
  const api = fixture();
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  let constructions = 0;
  Object.defineProperty(globalThis, "WebSocket", {
    value: function UnexpectedWebSocket() {
      constructions++;
      throw new Error("Unexpected WebSocket");
    },
  });
  try {
    await expect(discordLiveSmoke(env, api.fetch)).resolves.toMatch(/^GetTomo smoke /);
    expect(constructions).toBe(0);
    expect(api.effects).toEqual([2, 3, 4, 5, 6, 7]);
  } finally {
    Object.defineProperty(globalThis, "WebSocket", original);
  }
});

test.each([
  { name: "missing RESUMED sequence", frames: [{ op: 0, t: "RESUMED" }] },
  {
    name: "regressing RESUMED sequence",
    frames: [
      { op: 0, t: "MESSAGE_CREATE", s: 6 },
      { op: 0, t: "RESUMED", s: 5 },
    ],
  },
  { name: "non-integer RESUMED sequence", frames: [{ op: 0, t: "RESUMED", s: 4.5 }] },
])("Discord rejects $name before writes", async ({ frames }) => {
  const api = fixture();
  const ws = gateway({ resumeFrames: frames });
  await expect(discordLiveSmoke(env, api.fetch, ws.open)).rejects.toThrow("resume sequence");
  expect(api.requests).toHaveLength(2);
  expect(api.effects).toEqual([]);
});

test("Discord answers requested heartbeats before READY and RESUMED", async () => {
  const api = fixture();
  const ws = gateway({
    heartbeatRequests: true,
    resumeFrames: [
      { op: 0, t: "MESSAGE_CREATE", s: 6 },
      { op: 0, t: "MESSAGE_CREATE", s: 6 },
      { op: 0, t: "MESSAGE_CREATE", s: 3 },
      { op: 0, t: "MESSAGE_CREATE", s: 6.5 },
      { op: 1 },
      { op: 0, t: "RESUMED", s: 6 },
    ],
  });
  await expect(discordLiveSmoke(env, api.fetch, ws.open)).resolves.toMatch(/^GetTomo smoke /);
  expect(
    ws.connections.map(({ socket }) =>
      socket.sent.filter((frame) => (frame as { op: number }).op === 1),
    ),
  ).toEqual([
    [
      { op: 1, d: null },
      { op: 1, d: 4 },
    ],
    [{ op: 1, d: 6 }],
  ]);
});

test("a delayed pre-READY ACK cannot satisfy the post-READY heartbeat", async () => {
  const api = fixture();
  const deadline = new AbortController();
  const ws = gateway({
    heartbeatRequests: true,
    acknowledgeHeartbeat: (seq) => {
      if (seq === null) return false;
      // Send only the delayed ACK and let the pending post-READY heartbeat expire.
      setTimeout(() => deadline.abort(), 0);
      return true;
    },
  });
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    await expect(discordLiveSmoke(env, api.fetch, ws.open)).rejects.toThrow("WebSocket timed out");
    expect(ws.connections).toHaveLength(1);
    expect(ws.connections[0]?.socket.sent).toMatchObject([
      { op: 2 },
      { op: 1, d: null },
      { op: 1, d: 4 },
    ]);
    expect(api.requests).toHaveLength(2);
    expect(api.effects).toEqual([]);
  } finally {
    timeout.mockRestore();
  }
});
