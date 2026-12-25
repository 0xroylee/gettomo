import { afterAll, beforeEach, expect, spyOn, test as bunTest } from "bun:test";
import {
  activeWebhook,
  httpRefusal,
  liveChecks,
  liveScenarios,
  trackScenario,
} from "./channel-test-plan.ts";
import { telegramLiveSmoke } from "./telegram-live-smoke.ts";

const token = "123:ABCDEFGHIJKLMNOPQRSTUVWXYZ_1234";
const coverage = trackScenario(liveScenarios.telegram);
const test = coverage.tests(bunTest);
beforeEach(coverage.executed);
afterAll(() => expect(coverage.problems(coverage.scope())).toEqual([]));

const env = {
  GETTOMO_TELEGRAM_LIVE_TEST: "1",
  TELEGRAM_BOT_TOKEN: token,
  GETTOMO_TELEGRAM_LIVE_CHAT_ID: "-222",
};
const from = { id: 123, is_bot: true, username: "FixtureBot" };
const chat = { id: -222, type: "supergroup" };
const steps = [
  "getMe",
  "getWebhookInfo",
  "getChat",
  "sendMessage",
  "setMessageReaction",
  "setMessageReaction",
  "sendMessage",
  "editMessageText",
  "deleteMessage",
  "deleteMessage",
];
const stopMarkup = {
  inline_keyboard: [[{ text: "Stop", callback_data: "friends_stop:1", style: "danger" }]],
};

function fixture(override?: (step: number, result: unknown) => Response | undefined) {
  const calls: { url: string; init: BunFetchRequestInit }[] = [];
  return {
    calls,
    fetch: async (url: string, init: BunFetchRequestInit) => {
      const index = calls.length;
      calls.push({ url, init });
      const text = init.body ? JSON.parse(String(init.body)).text : undefined;
      const results: unknown[] = [
        from,
        { url: "" },
        chat,
        { message_id: 61, from, chat, text },
        true,
        true,
        {
          message_id: 62,
          from,
          chat,
          text,
          reply_to_message: { message_id: 61 },
          reply_markup: { inline_keyboard: [[{ text: "Stop", callback_data: "friends_stop:1" }]] },
        },
        { message_id: 62, from, chat, text },
      ];
      return (
        override?.(index, results[index] ?? {}) ??
        Response.json({ ok: true, result: results[index] ?? true })
      );
    },
  };
}

test("Telegram validates all inputs before fetching", async () => {
  const api = fixture();
  for (const override of [
    { GETTOMO_TELEGRAM_LIVE_TEST: undefined },
    { GETTOMO_TELEGRAM_LIVE_TEST: "true" },
    { TELEGRAM_BOT_TOKEN: "123:invalid/token" },
    { GETTOMO_TELEGRAM_LIVE_CHAT_ID: "0" },
    { GETTOMO_TELEGRAM_LIVE_CHAT_ID: "9007199254740992" },
    { GETTOMO_TELEGRAM_LIVE_CHAT_ID: "-01" },
  ])
    await expect(telegramLiveSmoke({ ...env, ...override }, api.fetch)).rejects.toThrow(/^Set /);
  expect(api.calls).toEqual([]);
});

test.each(["0", "1"])(
  "Telegram pins its API, posts a quiet native reply and keeps tracing off (test env=%s)",
  async (flag) => {
    const api = fixture();
    const marker = await telegramLiveSmoke(
      {
        ...env,
        GETTOMO_TELEGRAM_LIVE_TEST_ENV: flag,
        TELEGRAM_API_URL: "https://example.invalid",
      },
      api.fetch,
    );
    const base = "https://api.telegram.org/bot" + token + (flag === "1" ? "/test/" : "/");
    expect(marker).toMatch(/^GetTomo smoke [0-9a-f-]{36}$/);
    expect(api.calls.map(({ url, init }) => [init.method, url])).toEqual(
      steps.slice(0, 8).map((step, i) => [i < 2 ? "GET" : "POST", base + step]),
    );
    const quiet = {
      chat_id: "-222",
      disable_notification: true,
      link_preview_options: { is_disabled: true },
    };
    expect(api.calls.slice(2).map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      { chat_id: "-222" },
      { ...quiet, text: marker },
      { chat_id: "-222", message_id: 61, reaction: [{ type: "emoji", emoji: "👀" }] },
      { chat_id: "-222", message_id: 61, reaction: [] },
      {
        ...quiet,
        text: marker + " delivery check",
        reply_parameters: { message_id: 61 },
        reply_markup: stopMarkup,
      },
      {
        chat_id: "-222",
        message_id: 62,
        text: marker + " updated check",
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [] },
      },
    ]);
    for (const { init } of api.calls)
      expect(init).toMatchObject({
        redirect: "error",
        proxy: false,
        tls: { rejectUnauthorized: true },
        verbose: false,
        keepalive: false,
        signal: expect.any(AbortSignal),
      });
    coverage.checked(liveChecks.rest, liveChecks.delivery, liveChecks.turnUx);
    if (flag === "1") coverage.checked(liveChecks.testBotApi);
  },
);

test.each([400, 403])(
  "Telegram degrades gracefully when setMessageReaction returns HTTP %i",
  async (status) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const base = fixture();
      const methods: string[] = [];
      const marker = await telegramLiveSmoke(env, (url, init) => {
        const method = url.split("/").at(-1)!;
        methods.push(method);
        if (method === "setMessageReaction") {
          base.calls.push({ url, init }, { url, init });
          return Promise.resolve(
            Response.json({ ok: false, description: "REACTION_INVALID" }, { status }),
          );
        }
        return base.fetch(url, init);
      });
      expect(marker).toMatch(/^GetTomo smoke /);
      expect(methods).toEqual([
        "getMe",
        "getWebhookInfo",
        "getChat",
        "sendMessage",
        "setMessageReaction",
        "sendMessage",
        "editMessageText",
      ]);
      expect(warn).toHaveBeenCalledWith(
        "Telegram reaction skipped (check chat reaction settings).",
      );
    } finally {
      warn.mockRestore();
    }
  },
);

test.each([
  [0, { is_bot: false }, "getMe"],
  [0, { id: 0 }, "getMe"],
  [0, { username: "bad username" }, "getMe"],
  [1, { url: "https://private.example/" + token }, activeWebhook.error],
  [2, { id: "-222" }, "getChat"],
  [2, { type: "channel" }, "getChat"],
  [3, { message_id: 0 }, "sendMessage"],
  [3, { chat: { id: -333 } }, "sendMessage"],
  [3, { from: { id: 123, is_bot: false } }, "sendMessage"],
  [3, { from: { id: 124, is_bot: true } }, "sendMessage"],
  [3, { text: "private response body" }, "sendMessage"],
  [6, { message_id: 61 }, "sendMessage"],
  [6, { reply_to_message: { message_id: 60 } }, "sendMessage"],
  [6, { reply_markup: { inline_keyboard: [] } }, "sendMessage"],
  [7, { text: "private response body" }, "editMessageText"],
  [
    7,
    { reply_markup: { inline_keyboard: [[{ text: "Stop", callback_data: "friends_stop:1" }]] } },
    "editMessageText",
  ],
] as const)(
  "Telegram rejects contradictory evidence at step %i (%j)",
  async (step, patch, message) => {
    const api = fixture((i, result) =>
      i === step && result && typeof result === "object"
        ? Response.json({ ok: true, result: { ...result, ...patch } })
        : undefined,
    );
    const error = String(
      await telegramLiveSmoke(env, api.fetch).catch((failure: unknown) => failure),
    );
    expect(error).toContain(message);
    expect(error).toContain("https://api.telegram.org/bot[REDACTED]/");
    expect(error.includes("Inspect the destination for GetTomo smoke")).toBe(step >= 3);
    expect(error).not.toContain(token);
    expect(error).not.toContain("private response body");
    expect(error).not.toContain("private.example");
    expect(api.calls).toHaveLength(step + 1);
    if (message === activeWebhook.error) coverage.checked(activeWebhook);
  },
);

test.each([401, httpRefusal.error, 429, 200, 0])(
  "Telegram redacts HTTP %i or transport errors and never retries a write",
  async (status) => {
    const api = fixture((step) => {
      if (step !== 3) return;
      const secret = "private response body https://api.telegram.org/bot" + token + "/sendMessage";
      if (!status) throw new Error(secret);
      return Response.json({ ok: false, description: secret }, { status });
    });
    const error = String(
      await telegramLiveSmoke(env, api.fetch).catch((failure: unknown) => failure),
    );
    expect(error).toContain(
      status >= 400 ? "HTTP " + status : status ? "refused" : "No Telegram API response",
    );
    expect(error).toMatch(
      /Timing trace\n1 getMe GET https:\/\/api.telegram.org\/bot\[REDACTED\]\/getMe \d+ms 200/,
    );
    expect(error).not.toContain(token);
    expect(error).not.toContain("private response body");
    expect(api.calls).toHaveLength(4);
    if (status === httpRefusal.error) coverage.checked(httpRefusal);
  },
);

test("Telegram cleanup is opt-in, reply first, and best effort", async () => {
  const api = fixture((index) =>
    index === 8 ? Response.json({ ok: false, description: token }) : undefined,
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const marker = await telegramLiveSmoke(
      { ...env, GETTOMO_TELEGRAM_LIVE_CLEANUP: "1" },
      api.fetch,
    );
    expect(api.calls.map(({ url }) => url.split("/").at(-1))).toEqual(steps);
    expect(api.calls.slice(8).map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      { chat_id: "-222", message_id: 62 },
      { chat_id: "-222", message_id: 61 },
    ]);
    expect(warn.mock.calls).toEqual([
      ["Telegram cleanup failed. Inspect the destination for " + marker + "."],
    ]);
  } finally {
    warn.mockRestore();
  }
  coverage.checked(liveChecks.cleanup);
});
