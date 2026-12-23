import { record, type Data } from "../src/bot-api.ts";
import {
  isEnabled,
  openLiveWebSocket,
  SmokeError,
  smokeSession,
  socketFrames,
  type OpenWebSocket,
  type SmokeEnv,
  type SmokeFetch,
} from "./live-smoke-common.ts";

const nonEmpty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*\.\d{6}$/.test(value);

export async function slackLiveSmoke(
  env: SmokeEnv,
  deps: {
    fetch?: SmokeFetch;
    openWebSocket?: OpenWebSocket;
    socketSignal?: () => AbortSignal;
  } = {},
) {
  if (!isEnabled(env["GETTOMO_SLACK_LIVE_TEST"]))
    throw new SmokeError("Set GETTOMO_SLACK_LIVE_TEST=1 to enable the Slack live smoke.");
  const botToken = env["SLACK_BOT_TOKEN"];
  const appToken = env["SLACK_APP_TOKEN"];
  const channel = env["GETTOMO_SLACK_LIVE_CHANNEL_ID"];
  if (!botToken || !/^xoxb-[A-Za-z0-9-]+$/.test(botToken))
    throw new SmokeError("Set SLACK_BOT_TOKEN to a dedicated Slack bot token.");
  if (!appToken || !/^xapp-[A-Za-z0-9-]+$/.test(appToken))
    throw new SmokeError("Set SLACK_APP_TOKEN to a dedicated Slack app token.");
  if (!channel || !/^[CG][A-Z0-9]+$/.test(channel))
    throw new SmokeError("Set GETTOMO_SLACK_LIVE_CHANNEL_ID to a valid Slack channel ID.");

  const { marker, timing, fail, request, finish } = smokeSession(
    "Slack",
    [botToken, appToken],
    deps.fetch ?? fetch,
  );
  const api = async (
    path: string,
    method: string,
    body?: Data,
    write = false,
    token = botToken,
  ) => {
    const data = await request(path.split("?")[0]!, method, "https://slack.com/api/" + path, {
      authorization: "Bearer " + token,
      ...(body ? { body } : {}),
      write,
    });
    if (data["ok"] !== true)
      fail(path.split("?")[0]!, "Slack refused the request. Check permissions and destination.");
    return data;
  };

  return finish(async () => {
    const auth = await api("auth.test", "POST");
    const { team_id: team, user_id: user, bot_id: bot } = auth;
    if (!nonEmpty(team) || !nonEmpty(user) || !nonEmpty(bot))
      fail("auth.test", "Slack returned incomplete bot identity evidence.");
    const connection = await api("apps.connections.open", "POST", undefined, false, appToken);
    const url = typeof connection["url"] === "string" ? URL.parse(connection["url"]) : null;
    if (
      !url ||
      url.protocol !== "wss:" ||
      !url.hostname.endsWith(".slack.com") ||
      url.hostname === ".slack.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash
    )
      return fail("apps.connections.open", "Slack returned an untrusted Socket Mode URL.");

    // The connection URL itself is a credential. Trace only its origin.
    await timing.time("Socket Mode hello", "WS", url.origin, async () => {
      const socket = socketFrames(
        deps.openWebSocket ?? openLiveWebSocket,
        url.href,
        deps.socketSignal?.() ?? AbortSignal.timeout(10000),
      );
      try {
        if ((await socket.next())["type"] !== "hello")
          fail("Socket Mode hello", "Slack returned an unexpected frame.");
      } finally {
        socket.close();
      }
    });

    const info = record((await api("conversations.info?channel=" + channel, "GET"))["channel"]);
    if (
      info["id"] !== channel ||
      (info["is_channel"] !== true && info["is_group"] !== true) ||
      info["is_im"] !== false ||
      info["is_mpim"] !== false ||
      info["is_member"] !== true ||
      info["is_archived"] !== false ||
      info["is_shared"] !== false ||
      info["is_ext_shared"] !== false
    )
      fail("conversations.info", "Use an active, unshared channel that the bot has joined.");
    const authored = (data: Data) => data["user"] === user || data["bot_id"] === bot;
    const quiet = {
      channel,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    };
    const post = async (text: string, thread_ts?: string) => {
      const data = await api(
        "chat.postMessage",
        "POST",
        {
          ...quiet,
          text,
          ...(thread_ts ? { thread_ts } : {}),
        },
        true,
      );
      const message = record(data["message"]);
      if (
        data["channel"] !== channel ||
        !timestamp(data["ts"]) ||
        data["ts"] === thread_ts ||
        !authored(message) ||
        message["text"] !== text
      )
        return fail("chat.postMessage", "Slack returned unexpected message evidence.");
      return data["ts"];
    };
    const starter = await post(marker);
    const reply = await post(marker + " delivery check", starter);
    const updated = marker + " updated check";
    const edit = await api("chat.update", "POST", { ...quiet, ts: reply, text: updated }, true);
    if (edit["ts"] !== reply || edit["channel"] !== channel || edit["text"] !== updated)
      fail("chat.update", "Slack returned unexpected update evidence.");
    const { messages } = await api(
      "conversations.replies?channel=" + channel + "&ts=" + starter + "&limit=20",
      "GET",
    );
    const readback = Array.isArray(messages) ? messages.map(record) : [];
    if (
      !readback.some((data) => data["ts"] === starter && data["text"] === marker) ||
      !readback.some(
        (data) =>
          data["ts"] === reply &&
          data["thread_ts"] === starter &&
          data["text"] === updated &&
          authored(data),
      )
    )
      fail("conversations.replies", "Slack returned unexpected thread delivery evidence.");

    if (isEnabled(env["GETTOMO_SLACK_LIVE_CLEANUP"])) {
      for (const ts of [reply, starter]) {
        try {
          await api("chat.delete", "POST", { channel, ts }, true);
        } catch {
          console.warn("Slack cleanup failed. Inspect the destination for " + marker + ".");
        }
      }
    }
  });
}

if (import.meta.main) {
  try {
    console.log(
      "Slack live smoke verified Socket Mode and thread delivery. " +
        (await slackLiveSmoke(process.env)),
    );
  } catch (error) {
    console.error(
      error instanceof SmokeError ? error.message : "Unexpected Slack live smoke error.",
    );
    process.exitCode = 1;
  }
}
