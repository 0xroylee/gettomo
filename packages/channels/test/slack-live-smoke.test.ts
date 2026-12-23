import { afterAll, beforeEach, expect, spyOn, test as bunTest } from "bun:test";
import {
  foreignSocketUrl,
  httpRefusal,
  liveChecks,
  liveScenarios,
  trackScenario,
} from "./channel-test-plan.ts";
import { FakeSocket } from "./live-smoke-fixture.ts";
import { slackLiveSmoke } from "./slack-live-smoke.ts";

const coverage = trackScenario(liveScenarios.slack);
const test = coverage.tests(bunTest);
beforeEach(coverage.executed);
afterAll(() => expect(coverage.problems(coverage.scope())).toEqual([]));

const env = {
  GETTOMO_SLACK_LIVE_TEST: "1",
  SLACK_BOT_TOKEN: "xoxb-fixture-bot",
  SLACK_APP_TOKEN: "xapp-fixture-app",
  GETTOMO_SLACK_LIVE_CHANNEL_ID: "C123",
};
const foreignUrl = "wss://slack.com.evil.invalid/private-ticket";
const socketUrl = "wss://wss-primary.slack.com/link?ticket=private-ticket";
const starter = "100.000001";
const reply = "100.000002";
const channel = "C123";
const destination = {
  id: channel,
  is_channel: true,
  is_im: false,
  is_mpim: false,
  is_member: true,
  is_archived: false,
  is_shared: false,
  is_ext_shared: false,
};
const steps = [
  "auth.test",
  "apps.connections.open",
  "conversations.info?channel=C123",
  "chat.postMessage",
  "chat.postMessage",
  "chat.update",
  "conversations.replies?channel=C123&ts=" + starter + "&limit=20",
  "chat.delete",
  "chat.delete",
];
function fixture(
  override?: (index: number, data: object) => Response | undefined,
  frame: unknown = { type: "hello" },
) {
  const calls: { url: string; init: BunFetchRequestInit }[] = [];
  const opened: string[] = [];
  const socket = new FakeSocket();
  let marker = "";
  return {
    calls,
    opened,
    socket,
    openWebSocket: (url: string) => {
      opened.push(url);
      if (frame !== null) queueMicrotask(() => socket.frame(frame));
      return socket;
    },
    fetch: async (url: string, init: BunFetchRequestInit) => {
      const index = calls.length;
      calls.push({ url, init });
      const text = init.body ? JSON.parse(String(init.body)).text : undefined;
      if (index === 3) marker = text;
      const data =
        [
          { team_id: "T1", user_id: "UBOT", bot_id: "B1" },
          { url: socketUrl },
          { channel: destination },
          { channel, ts: starter, message: { user: "UBOT", text } },
          { channel, ts: reply, message: { bot_id: "B1", text } },
          { channel, ts: reply, text },
          {
            messages: [
              { ts: starter, text: marker },
              {
                ts: reply,
                thread_ts: starter,
                text: marker + " updated check",
                bot_id: "B1",
              },
            ],
          },
        ][index] ?? {};
      return override?.(index, data) ?? Response.json({ ok: true, ...data });
    },
  };
}

test("Slack live smoke requires opt-in, bot/app tokens and channel before any network steps", async () => {
  const api = fixture();
  for (const override of [
    { GETTOMO_SLACK_LIVE_TEST: undefined },
    { GETTOMO_SLACK_LIVE_TEST: "true" },
    { SLACK_APP_TOKEN: "xoxb-wrong" },
    { SLACK_BOT_TOKEN: "xapp-wrong" },
    { SLACK_APP_TOKEN: undefined },
    { SLACK_BOT_TOKEN: "xoxb-invalid/token" },
    { GETTOMO_SLACK_LIVE_CHANNEL_ID: "D123" },
  ])
    await expect(slackLiveSmoke({ ...env, ...override }, api)).rejects.toThrow(/^Set /);
  expect(api.calls).toEqual([]);
  expect(api.opened).toEqual([]);
});

test("Slack pins origins, isolates the app token and verifies a quiet thread and edit", async () => {
  const api = fixture();
  const marker = await slackLiveSmoke({ ...env, SLACK_API_URL: "https://example.invalid" }, api);
  expect(marker).toMatch(/^GetTomo smoke [0-9a-f-]{36}$/);
  expect(api.opened).toEqual([socketUrl]);
  expect(api.socket.closes).toEqual([undefined]);
  expect(api.calls.map(({ url, init }) => [url, init.method])).toEqual(
    steps
      .slice(0, 7)
      .map((step, i) => ["https://slack.com/api/" + step, i === 2 || i === 6 ? "GET" : "POST"]),
  );
  for (const [index, { init }] of api.calls.entries()) {
    expect(init).toMatchObject({
      redirect: "error",
      proxy: false,
      tls: { rejectUnauthorized: true },
      verbose: false,
      keepalive: false,
      signal: expect.any(AbortSignal),
    });
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer " + (index === 1 ? env.SLACK_APP_TOKEN : env.SLACK_BOT_TOKEN),
    );
  }
  expect(api.calls[1]?.init.body).toBeUndefined();
  const quiet = { channel, mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false };
  expect(api.calls.slice(3, 6).map(({ init }) => JSON.parse(String(init.body)))).toEqual([
    { ...quiet, text: marker },
    { ...quiet, text: marker + " delivery check", thread_ts: starter },
    { ...quiet, text: marker + " updated check", ts: reply },
  ]);
  coverage.checked(liveChecks.rest, liveChecks.delivery, liveChecks.socketMode);
});

test.each([
  [null, "timed out"],
  [{ type: "disconnect", reason: "private-ticket" }, "unexpected frame"],
] as const)("Slack closes a Socket Mode connection without hello (%j)", async (frame, error) => {
  const api = fixture(undefined, frame);
  const message = String(
    await slackLiveSmoke(env, { ...api, socketSignal: () => AbortSignal.timeout(20) }).catch(
      (failure: unknown) => failure,
    ),
  );
  expect(message).toContain(error);
  expect(message).toContain("WS wss://wss-primary.slack.com");
  expect(message).not.toContain("private-ticket");
  expect(api.calls).toHaveLength(2);
  expect(api.socket.closes).toEqual([undefined]);
});

test.each([
  [0, { team_id: "" }, "auth.test"],
  [0, { user_id: undefined }, "auth.test"],
  [0, { bot_id: "" }, "auth.test"],
  [1, { url: foreignUrl }, foreignSocketUrl.error],
  [1, { url: "wss://primary.slack.com:444" }, "untrusted"],
  [1, { url: "ws://primary.slack.com" }, "untrusted"],
  [2, { channel: { ...destination, id: "C999" } }, "conversations.info"],
  [2, { channel: { ...destination, is_member: false } }, "conversations.info"],
  [2, { channel: { ...destination, is_archived: true } }, "conversations.info"],
  [2, { channel: { ...destination, is_shared: true } }, "conversations.info"],
  [2, { channel: { ...destination, is_ext_shared: true } }, "conversations.info"],
  [3, { channel: "C999" }, "chat.postMessage"],
  [3, { ts: "invalid" }, "chat.postMessage"],
  [3, { message: { user: "OTHER" } }, "chat.postMessage"],
  [3, { message: { user: "UBOT", text: "private response body" } }, "chat.postMessage"],
  [4, { ts: starter }, "chat.postMessage"],
  [5, { ts: starter }, "chat.update"],
  [5, { text: "private response body" }, "chat.update"],
  [6, { messages: [] }, "conversations.replies"],
] as const)(
  "Slack rejects contradictory evidence at step %i (%j)",
  async (index, patch, message) => {
    const api = fixture((step, data) =>
      step === index ? Response.json({ ok: true, ...data, ...patch }) : undefined,
    );
    const error = String(await slackLiveSmoke(env, api).catch((failure: unknown) => failure));
    expect(error).toContain(message);
    expect(error).not.toContain("private");
    expect(error.includes("Inspect the destination for GetTomo smoke")).toBe(index >= 3);
    expect(api.calls).toHaveLength(index + 1);
    if (index <= 1) expect(api.opened).toEqual([]);
    if ("url" in patch && patch.url === foreignUrl) coverage.checked(foreignSocketUrl);
  },
);

test.each([
  { ...destination, is_channel: false, is_group: false, is_mpim: true },
  { ...destination, is_im: true },
  { ...destination, is_channel: false, is_group: false },
  { id: channel, is_member: true },
  { ...destination, is_im: undefined },
  { ...destination, is_mpim: undefined },
  { ...destination, is_im: "false" },
  { ...destination, is_mpim: 0 },
])("Slack refuses unsafe or incomplete destination evidence before writes (%j)", async (info) => {
  const api = fixture((step) =>
    step === 2 ? Response.json({ ok: true, channel: info }) : undefined,
  );
  await expect(slackLiveSmoke(env, api)).rejects.toThrow("conversations.info failed");
  expect(api.calls.map(({ url }) => url.split("/api/")[1])).toEqual(steps.slice(0, 3));
  expect(api.calls.filter(({ url }) => url.endsWith("/chat.postMessage"))).toEqual([]);
});

test.each([401, httpRefusal.error, 429, 200, 0])(
  "Slack redacts response and transport errors and never retries (%i)",
  async (status) => {
    const api = fixture((step) => {
      if (step !== 3) return;
      const secret = "private response body " + env.SLACK_BOT_TOKEN + " " + env.SLACK_APP_TOKEN;
      if (!status) throw new Error(secret);
      return Response.json(
        { ok: false, error: secret },
        { status, headers: { "x-slack-req-id": "req-123" } },
      );
    });
    const error = String(await slackLiveSmoke(env, api).catch((failure: unknown) => failure));
    expect(error).toContain(
      status >= 400 ? "HTTP " + status : status ? "refused" : "No Slack API response",
    );
    expect(error).toMatch(
      /Timing trace\n1 auth.test POST https:\/\/slack.com\/api\/auth.test \d+ms 200/,
    );
    if (status) expect(error).toContain("req-123");
    expect(error).not.toContain(env.SLACK_BOT_TOKEN);
    expect(error).not.toContain(env.SLACK_APP_TOKEN);
    expect(error).not.toContain("private response body");
    expect(api.calls).toHaveLength(4);
    if (status === httpRefusal.error) coverage.checked(httpRefusal);
  },
);

test("Slack opt-in cleanup is best effort, reply then starter", async () => {
  const api = fixture((step) =>
    step === 7 ? Response.json({ ok: false, error: env.SLACK_BOT_TOKEN }) : undefined,
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const marker = await slackLiveSmoke({ ...env, GETTOMO_SLACK_LIVE_CLEANUP: "1" }, api);
    expect(api.calls.map(({ url }) => url.split("/api/")[1])).toEqual(steps);
    expect(api.calls.slice(7).map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      { channel, ts: reply },
      { channel, ts: starter },
    ]);
    expect(warn.mock.calls).toEqual([
      ["Slack cleanup failed. Inspect the destination for " + marker + "."],
    ]);
  } finally {
    warn.mockRestore();
  }
  coverage.checked(liveChecks.cleanup);
});
