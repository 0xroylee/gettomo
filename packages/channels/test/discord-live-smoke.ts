import { record, type Data } from "../src/bot-api.ts";
import { discordId } from "../src/state.ts";

class SmokeError extends Error {}

const validId = (value: unknown): value is string =>
  discordId(value) && BigInt(value) <= 18446744073709551615n;

const quietMessage = (content: string) => ({
  content,
  allowed_mentions: { parse: [], replied_user: false },
  flags: (1 << 2) | (1 << 12), // SUPPRESS_EMBEDS and SUPPRESS_NOTIFICATIONS
});

export async function discordLiveSmoke(
  env: Readonly<Record<string, string | undefined>>,
  fetchDiscord: (url: string, init: BunFetchRequestInit) => Promise<Response> = fetch,
): Promise<string> {
  if (env["GETTOMO_DISCORD_LIVE_TEST"] !== "1") {
    throw new SmokeError("Set GETTOMO_DISCORD_LIVE_TEST=1 to enable the Discord live smoke.");
  }
  const token = env["DISCORD_BOT_TOKEN"];
  const guildId = env["GETTOMO_DISCORD_LIVE_GUILD_ID"];
  const channelId = env["GETTOMO_DISCORD_LIVE_CHANNEL_ID"];
  if (!token || token.length > 256 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new SmokeError("Set DISCORD_BOT_TOKEN to the raw token of a dedicated Discord bot.");
  }
  if (!validId(guildId) || !validId(channelId)) {
    throw new SmokeError(
      "Set GETTOMO_DISCORD_LIVE_GUILD_ID and GETTOMO_DISCORD_LIVE_CHANNEL_ID to valid Discord IDs.",
    );
  }

  const marker = "GetTomo smoke " + crypto.randomUUID();
  const inspect = " Inspect the destination for " + marker + " before running again.";
  const channel = "channels/" + channelId;
  let writeAttempted = false;
  const fail = (step: string, reason: string): never => {
    throw new SmokeError(step + " failed. " + reason + (writeAttempted ? inspect : ""));
  };
  const request = async (step: string, path: string, body?: Data): Promise<Data> => {
    let response: Response;
    if (body) writeAttempted = true;
    try {
      response = await fetchDiscord("https://discord.com/api/v10/" + path, {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        proxy: false,
        tls: { rejectUnauthorized: true },
        verbose: false,
        keepalive: false,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      return fail(step, "No Discord API response. Check HTTPS connectivity and timeouts.");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      switch (response.status) {
        case 401:
          return fail(step, "Discord rejected the bot token (401). Check DISCORD_BOT_TOKEN.");
        case 403:
          return fail(step, "Discord denied access (403). Check bot and channel permissions.");
        case 404:
          return fail(step, "Discord could not find the resource (404). Check IDs and bot access.");
        case 429:
          return fail(step, "Discord rate limited the request (429). Wait before running again.");
        default:
          return fail(step, `Discord returned HTTP ${response.status}. Check Discord API status.`);
      }
    }
    try {
      return record(await response.json());
    } catch {
      return fail(step, "Discord returned unreadable evidence.");
    }
  };

  const bot = await request("Verify bot", "users/@me");
  const botId = bot["id"];
  if (!validId(botId) || bot["bot"] !== true) {
    return fail("Verify bot", "The authenticated identity is not a Discord bot.");
  }
  const destination = await request("Verify destination", channel);
  if (
    destination["id"] !== channelId ||
    destination["guild_id"] !== guildId ||
    destination["type"] !== 0
  ) {
    return fail(
      "Verify destination",
      "Use a dedicated server text channel in the specified guild.",
    );
  }

  const matchesMessage = (data: Data, expectedChannel: string, content: string) =>
    data["channel_id"] === expectedChannel &&
    (data["guild_id"] === undefined || data["guild_id"] === guildId) &&
    record(data["author"])["id"] === botId &&
    record(data["author"])["bot"] === true &&
    data["content"] === content;

  const starter = await request("Post starter", channel + "/messages", quietMessage(marker));
  const starterId = starter["id"];
  if (
    !validId(starterId) ||
    starterId === channelId ||
    !matchesMessage(starter, channelId, marker)
  ) {
    return fail("Verify starter", "Discord returned unexpected message evidence.");
  }
  const thread = await request(
    "Create public thread",
    channel + "/messages/" + starterId + "/threads",
    {
      name: marker,
    },
  );
  if (
    thread["id"] !== starterId ||
    thread["parent_id"] !== channelId ||
    thread["guild_id"] !== guildId ||
    thread["owner_id"] !== botId ||
    thread["type"] !== 11
  ) {
    return fail("Verify public thread", "Discord returned unexpected thread evidence.");
  }
  const threadMessages = "channels/" + starterId + "/messages";
  const content = marker + " delivery check";
  const reply = await request("Post thread message", threadMessages, quietMessage(content));
  const replyId = reply["id"];
  if (!validId(replyId) || replyId === starterId || !matchesMessage(reply, starterId, content)) {
    return fail("Verify thread message", "Discord returned unexpected message evidence.");
  }
  const readback = await request("Read thread message", threadMessages + "/" + replyId);
  if (readback["id"] !== replyId || !matchesMessage(readback, starterId, content)) {
    return fail("Verify readback", "Discord returned unexpected delivery evidence.");
  }
  return marker;
}

if (import.meta.main) {
  try {
    const marker = await discordLiveSmoke(process.env);
    console.log(
      "Discord live smoke verified bot, destination, public thread and delivery. " + marker,
    );
  } catch (error) {
    console.error(
      error instanceof SmokeError ? error.message : "Unexpected Discord live smoke error.",
    );
    process.exitCode = 1;
  }
}
