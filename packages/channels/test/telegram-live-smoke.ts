import { record, type Data } from "../src/bot-api.ts";
import {
  isEnabled,
  SmokeError,
  smokeSession,
  type SmokeEnv,
  type SmokeFetch,
} from "./live-smoke-common.ts";

const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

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
  const { marker, fail, request, finish } = smokeSession("Telegram", [token], fetchTelegram);
  const api = async (step: string, body?: Data, write = false) => {
    const data = await request(step, body ? "POST" : "GET", base + step, {
      ...(body ? { body } : {}),
      write,
    });
    if (data["ok"] !== true)
      fail(step, "Telegram refused the request. Check permissions and destination.");
    return data["result"];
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

    const send = async (text: string, starter?: number) => {
      const message = record(
        await api(
          "sendMessage",
          {
            chat_id: chatId,
            text,
            disable_notification: true,
            link_preview_options: { is_disabled: true },
            ...(starter ? { reply_parameters: { message_id: starter } } : {}),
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
        (starter !== undefined && record(message["reply_to_message"])["message_id"] !== starter)
      )
        return fail("sendMessage", "Telegram returned unexpected message or reply evidence.");
      return id;
    };
    const starter = await send(marker);
    const reply = await send(marker + " delivery check", starter);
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
