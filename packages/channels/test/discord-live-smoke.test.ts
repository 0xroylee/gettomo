import { expect, test } from "bun:test";
import { discordLiveSmoke } from "./discord-live-smoke.ts";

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
  ["POST", "channels/102/messages/104/threads"],
  ["POST", "channels/104/messages"],
  ["GET", "channels/104/messages/105"],
];

function fixture(
  alter: (step: number, evidence: object, effects: number[]) => Response | undefined = () =>
    undefined,
) {
  const requests: { url: string; init: BunFetchRequestInit }[] = [];
  const effects: number[] = [];
  let marker = "";
  return {
    requests,
    effects,
    fetch: async (url: string, init: BunFetchRequestInit) => {
      const step = requests.length;
      requests.push({ url, init });
      const author = { id: "103", bot: true };
      if (step === 2) marker = JSON.parse(String(init.body)).content;
      const reply = { id: "105", channel_id: "104", author, content: marker + " delivery check" };
      const evidence = [
        author,
        { id: "102", type: 0, guild_id: "101" },
        { id: "104", channel_id: "102", author, content: marker },
        { id: "104", type: 11, guild_id: "101", parent_id: "102", owner_id: "103" },
        reply,
        reply,
      ][step];
      if (!evidence) throw new Error("Unexpected request");
      const override = alter(step, evidence, effects);
      if (override) return override;
      if (init.method === "POST") effects.push(step);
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
    { ...env, DISCORD_BOT_TOKEN: "Bot " + env.DISCORD_BOT_TOKEN },
    { ...env, GETTOMO_DISCORD_LIVE_GUILD_ID: undefined },
    { ...env, GETTOMO_DISCORD_LIVE_CHANNEL_ID: "102/threads" },
    { ...env, GETTOMO_DISCORD_LIVE_CHANNEL_ID: "99999999999999999999" },
  ]) {
    await expect(discordLiveSmoke(config, api.fetch)).rejects.toThrow(/Set (GETTOMO|DISCORD)_/);
  }
  expect(api.requests).toHaveLength(0);
});

test("live smoke pins its origin and verifies one silent native thread delivery", async () => {
  const api = fixture();
  const marker = await discordLiveSmoke(
    { ...env, DISCORD_API_URL: "https://example.invalid" },
    api.fetch,
  );
  expect(marker).toMatch(/^GetTomo smoke [0-9a-f-]{36}$/);
  expect(api.effects).toEqual([2, 3, 4]);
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
      .filter(({ init }) => init.method === "POST")
      .map(({ init }) => JSON.parse(String(init.body))),
  ).toEqual([
    { ...quiet, content: marker },
    { name: marker },
    { ...quiet, content: marker + " delivery check" },
  ]);
});

test.each([
  { step: 0, field: "bot", value: false, error: "Verify bot" },
  { step: 1, field: "id", value: "113", error: "Verify destination" },
  { step: 1, field: "type", value: 1, error: "Verify destination" },
  { step: 1, field: "guild_id", value: "113", error: "Verify destination" },
  { step: 2, field: "id", value: "102", error: "Verify starter" },
  { step: 2, field: "author", value: { id: "113", bot: true }, error: "Verify starter" },
  { step: 3, field: "type", value: 12, error: "Verify public thread" },
  { step: 3, field: "parent_id", value: "113", error: "Verify public thread" },
  { step: 3, field: "guild_id", value: "113", error: "Verify public thread" },
  { step: 3, field: "owner_id", value: "113", error: "Verify public thread" },
  { step: 4, field: "channel_id", value: "113", error: "Verify thread message" },
  { step: 5, field: "id", value: "113", error: "Verify readback" },
  { step: 5, field: "content", value: "private response body", error: "Verify readback" },
])(
  "live smoke refuses contradictory evidence for $error ($field)",
  async ({ step, field, value, error }) => {
    const api = fixture((index, evidence) =>
      index === step ? Response.json({ ...evidence, [field]: value }) : undefined,
    );
    await expect(discordLiveSmoke(env, api.fetch)).rejects.toThrow(error);
    expect(api.requests).toHaveLength(step + 1);
  },
);

test.each([401, 403, 429, 503])(
  "live smoke sanitizes HTTP %i and never retries",
  async (status) => {
    const api = fixture((step) =>
      step === 2
        ? new Response(env.DISCORD_BOT_TOKEN + " private response body", { status })
        : undefined,
    );
    const error: unknown = await discordLiveSmoke(env, api.fetch).catch(
      (failure: unknown) => failure,
    );
    expect(String(error)).toContain(String(status));
    expect(String(error)).not.toContain(env.DISCORD_BOT_TOKEN);
    expect(String(error)).not.toContain("private response body");
    expect(api.requests).toHaveLength(3);
  },
);

test("live smoke sanitizes malformed readback after all writes", async () => {
  const api = fixture((step) => (step === 5 ? new Response("private response body") : undefined));
  const error: unknown = await discordLiveSmoke(env, api.fetch).catch(
    (failure: unknown) => failure,
  );
  expect(String(error)).toContain(
    "Read thread message failed. Discord returned unreadable evidence.",
  );
  expect(String(error)).not.toContain("private response body");
  expect(api.requests).toHaveLength(6);
  expect(api.effects).toEqual([2, 3, 4]);
});

test.each([false, true])(
  "live smoke stops after lost thread acknowledgement (committed=%s)",
  async (committed) => {
    const api = fixture((step, _, effects) => {
      if (step !== 3) return undefined;
      if (committed) effects.push(step);
      throw new DOMException(env.DISCORD_BOT_TOKEN, "TimeoutError");
    });
    const error: unknown = await discordLiveSmoke(env, api.fetch).catch(
      (failure: unknown) => failure,
    );
    expect(String(error)).toContain("Create public thread failed");
    expect(String(error)).toContain("Inspect the destination for GetTomo smoke");
    expect(String(error)).not.toContain(env.DISCORD_BOT_TOKEN);
    expect(api.requests).toHaveLength(4);
    expect(api.effects).toEqual(committed ? [2, 3] : [2]);
  },
);
