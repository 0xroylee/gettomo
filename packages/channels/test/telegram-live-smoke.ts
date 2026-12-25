import { record, type Data } from "../src/bot-api.ts";
import { resolvePhaseReaction, stopCustomId } from "../src/turn-ux.ts";
import {
  hardenedFetchOptions,
  isEnabled,
  SmokeError,
  smokeSession,
  type SmokeEnv,
  type SmokeFetch,
} from "./live-smoke-common.ts";

const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function hasTelegramStopButton(markup: unknown, callbackData: string): boolean {
  const keyboard = record(markup)["inline_keyboard"];
  if (!Array.isArray(keyboard) || keyboard.length !== 1) return false;
  const row = keyboard[0];
  if (!Array.isArray(row) || row.length !== 1) return false;
  const button = record(row[0]);
  return button["text"] === "Stop" && button["callback_data"] === callbackData;
}

function hasNoTelegramButtons(markup: unknown): boolean {
  if (markup === undefined) return true;
  if (!markup || typeof markup !== "object" || Array.isArray(markup)) return false;
  const keyboard = record(markup)["inline_keyboard"];
  return Array.isArray(keyboard) && keyboard.length === 0;
}

export async function telegramLiveSmoke(env: SmokeEnv, fetchTelegram: SmokeFetch = fetch) {
  if (!isEnabled(env["GETTOMO_TELEGRAM_LIVE_TEST"]))
    throw new SmokeError("Set GETTOMO_TELEGRAM_LIVE_TEST=1 to enable the Telegram live smoke.");
  const token = env["TELEGRAM_BOT_TOKEN"];
  const chatId = env["GETTOMO_TELEGRAM_LIVE_CHAT_ID"];
  if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token))
    throw new SmokeError("Set TELEGRAM_BOT_TOKEN to a dedicated Telegram bot token.");
  if (!chatId || !/^-?[1-9]\d{0,18}$/.test(chatId) || !Number.isSafeInteger(Number(chatId)))
    throw new SmokeError("Set GETTOMO_TELEGRAM_LIVE_CHAT_ID to a valid non-zero Telegram chat ID.");

  const base =
    "https://api.telegram.org/bot" +
    token +
    "/" +
    (isEnabled(env["GETTOMO_TELEGRAM_LIVE_TEST_ENV"]) ? "test/" : "");
  const { marker, timing, fail, request, finish } = smokeSession(
    "Telegram",
    [token],
    fetchTelegram,
  );
  const api = async (step: string, body?: Data, write = false) => {
    const data = await request(step, body ? "POST" : "GET", base + step, {
      ...(body ? { body } : {}),
      write,
    });
    if (data["ok"] !== true)
      fail(step, "Telegram refused the request. Check permissions and destination.");
    return data["result"];
  };
  const checkReactions = async (messageId: number) => {
    const url = base + "setMessageReaction";
    const emoji = resolvePhaseReaction("running", "telegram");
    const added = await timing.time("setMessageReaction", "POST", url, async (entry) => {
      const response = await fetchTelegram(url, {
        ...hardenedFetchOptions(),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          reaction: [{ type: "emoji", emoji }],
        }),
      }).catch(() =>
        fail(
          "setMessageReaction",
          "No Telegram API response. Check HTTPS connectivity and timeouts.",
        ),
      );
      entry.status = response.status;
      const requestId = response.headers.get("x-request-id");
      if (requestId && /^[\w-]{1,80}$/.test(requestId)) entry.requestId = requestId;
      if (response.status === 400 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        entry.note = "skipped";
        console.warn("Telegram reaction skipped (check chat reaction settings).");
        return false;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const advice: Record<number, string> = {
          401: "Check the bot or app token.",
          404: "Check IDs and bot access.",
          429: "Wait before running again.",
        };
        return fail(
          "setMessageReaction",
          "Telegram returned HTTP " +
            response.status +
            ". " +
            (advice[response.status] ?? "Check API status."),
        );
      }
      const data = record(
        await response
          .json()
          .catch(() => fail("setMessageReaction", "Telegram returned unreadable evidence.")),
      );
      if (data["ok"] !== true || data["result"] !== true)
        return fail("setMessageReaction", "Telegram returned unexpected reaction evidence.");
      return true;
    });
    if (!added) return;
    if (
      (await api(
        "setMessageReaction",
        { chat_id: chatId, message_id: messageId, reaction: [] },
        true,
      )) !== true
    ) {
      fail("setMessageReaction", "Telegram returned unexpected reaction clear evidence.");
    }
  };
  return finish(async () => {
    const bot = record(await api("getMe"));
    if (
      bot["is_bot"] !== true ||
      !positiveId(bot["id"]) ||
      typeof bot["username"] !== "string" ||
      !/^[A-Za-z0-9_]{5,32}$/.test(bot["username"])
    )
      fail("getMe", "Telegram returned unexpected bot identity evidence.");
    if (record(await api("getWebhookInfo"))["url"] !== "")
      fail("getWebhookInfo", "Use a polling-ready bot with an empty webhook URL.");
    const matchesChat = (chat: Data) =>
      typeof chat["id"] === "number" && String(chat["id"]) === chatId;
    const chat = record(await api("getChat", { chat_id: chatId }));
    if (
      !matchesChat(chat) ||
      !["private", "group", "supergroup"].some((type) => type === chat["type"])
    )
      fail(
        "getChat",
        "Telegram returned an unexpected chat. Use a private chat or dedicated group.",
      );

    const stopId = stopCustomId(1);
    const send = async (text: string, starter?: number) => {
      const message = record(
        await api(
          "sendMessage",
          {
            chat_id: chatId,
            text,
            disable_notification: true,
            link_preview_options: { is_disabled: true },
            ...(starter
              ? {
                  reply_parameters: { message_id: starter },
                  reply_markup: {
                    inline_keyboard: [[{ text: "Stop", callback_data: stopId, style: "danger" }]],
                  },
                }
              : {}),
          },
          true,
        ),
      );
      const id = message["message_id"];
      const from = record(message["from"]);
      if (
        !positiveId(id) ||
        id === starter ||
        !matchesChat(record(message["chat"])) ||
        from["id"] !== bot["id"] ||
        from["is_bot"] !== true ||
        message["text"] !== text ||
        (starter !== undefined &&
          (record(message["reply_to_message"])["message_id"] !== starter ||
            !hasTelegramStopButton(message["reply_markup"], stopId)))
      )
        return fail("sendMessage", "Telegram returned unexpected message or Stop card evidence.");
      return id;
    };
    const starter = await send(marker);
    await checkReactions(starter);
    const reply = await send(marker + " delivery check", starter);
    const updated = marker + " updated check";
    const edited = record(
      await api(
        "editMessageText",
        {
          chat_id: chatId,
          message_id: reply,
          text: updated,
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [] },
        },
        true,
      ),
    );
    const editedFrom = record(edited["from"]);
    if (
      edited["message_id"] !== reply ||
      !matchesChat(record(edited["chat"])) ||
      editedFrom["id"] !== bot["id"] ||
      editedFrom["is_bot"] !== true ||
      edited["text"] !== updated ||
      !hasNoTelegramButtons(edited["reply_markup"])
    ) {
      fail("editMessageText", "Telegram returned unexpected Stop card edit evidence.");
    }
    if (isEnabled(env["GETTOMO_TELEGRAM_LIVE_CLEANUP"])) {
      for (const message_id of [reply, starter]) {
        try {
          if ((await api("deleteMessage", { chat_id: chatId, message_id }, true)) !== true)
            fail("deleteMessage", "Telegram returned unexpected deletion evidence.");
        } catch {
          console.warn("Telegram cleanup failed. Inspect the destination for " + marker + ".");
        }
      }
    }
  });
}

if (import.meta.main) {
  try {
    console.log(
      "Telegram live smoke verified bot, chat and native reply delivery. " +
        (await telegramLiveSmoke(process.env)),
    );
  } catch (error) {
    console.error(
      error instanceof SmokeError ? error.message : "Unexpected Telegram live smoke error.",
    );
    process.exitCode = 1;
  }
}
