import { FriendsError } from "@gettomo/core";
import { api, BotRequestError, numeric, record, snowflake } from "./bot-api.ts";
import { SLACK_APP_MANIFEST_JSON, slackAppOauthUrl } from "./slack-manifest.ts";
import { SlackSocket, type Tokens } from "./socket.ts";
import type { Network } from "./state.ts";

const slackApiBase = "https://slack.com/api/";

export const isSlackConfigToken = (token: string): boolean =>
  /^xox(?:e\.xoxp|p)-[A-Za-z0-9-]+$/.test(token);

function usage(message: string): never {
  throw new FriendsError({ code: "usage", message });
}

async function remote<T>(label: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FriendsError) throw error;
    throw new FriendsError({
      code: "unavailable",
      message: label + " request failed. Check the token, permissions and connectivity.",
    });
  }
}

export async function verifySlackCredentials(
  tokens: Tokens,
  createTransport: (
    tokens: Tokens,
  ) =>
    | Pick<SlackSocket, "identity" | "verifyApp">
    | Promise<Pick<SlackSocket, "identity" | "verifyApp">> = (credentials) =>
    new SlackSocket(credentials),
) {
  if (!tokens.botToken.startsWith("xoxb-") || !tokens.appToken.startsWith("xapp-"))
    usage("Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN before pairing.");
  return remote("Slack", async () => {
    const client = await createTransport(tokens);
    const identity = await client.identity();
    await client.verifyApp(tokens.appToken);
    return identity;
  });
}

export async function listSlackChannels(
  tokens: Tokens,
  createTransport: (
    tokens: Tokens,
  ) => Pick<SlackSocket, "listChannels"> | Promise<Pick<SlackSocket, "listChannels">> = (
    credentials,
  ) => new SlackSocket(credentials),
) {
  return remote("Slack", async () => (await createTransport(tokens)).listChannels());
}

export async function createSlackAppFromManifest(configToken: string, apiUrl = slackApiBase) {
  if (!isSlackConfigToken(configToken))
    usage(
      "Enter a Slack app configuration token (xoxe.xoxp-... or xoxp-...) from https://api.slack.com/apps.",
    );
  const post = async (method: string, body?: Record<string, unknown>) => {
    const response = await fetch(apiUrl + method, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + configToken,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new BotRequestError(response.status);
    return record(await response.json());
  };

  return remote("Slack", async () => {
    let ownerId: string | null = null;
    try {
      const auth = await post("auth.test");
      if (
        auth["ok"] === true &&
        typeof auth["user_id"] === "string" &&
        /^U[A-Z0-9]+$/.test(auth["user_id"])
      ) {
        ownerId = auth["user_id"];
      }
    } catch {
      ownerId = null;
    }

    const created = await post("apps.manifest.create", {
      manifest: SLACK_APP_MANIFEST_JSON,
      generate_app_token: true,
    });
    if (created["ok"] !== true) {
      const code = typeof created["error"] === "string" ? created["error"] : "";
      if (
        [
          "invalid_auth",
          "token_expired",
          "token_revoked",
          "not_authed",
          "account_inactive",
        ].includes(code)
      ) {
        usage(
          "Slack configuration token was rejected or expired. Generate a fresh token under Your App Configuration Tokens at https://api.slack.com/apps.",
        );
      }
      if (code === "ratelimited") {
        throw new FriendsError({
          code: "unavailable",
          message: "Slack rate-limited app creation. Wait a minute and try again.",
        });
      }
      throw new FriendsError({
        code: "unavailable",
        message:
          "Slack app creation failed. Check workspace app-creation permissions or create the app manually in your browser.",
      });
    }
    const appId =
      typeof created["app_id"] === "string" && /^A[A-Z0-9]+$/.test(created["app_id"])
        ? created["app_id"]
        : "";
    if (!appId) {
      throw new FriendsError({
        code: "unavailable",
        message: "Slack did not return a valid app ID.",
      });
    }
    const appToken =
      typeof created["app_token"] === "string" && created["app_token"].startsWith("xapp-")
        ? created["app_token"]
        : null;
    return {
      appId,
      appToken,
      ownerId,
      oauthSettingsUrl: slackAppOauthUrl(appId),
    };
  });
}

export const DISCORD_PRIMARY_PERMISSIONS = "309237713920";
export const discordInviteUrl = (applicationId: string): string =>
  "https://discord.com/oauth2/authorize?client_id=" +
  applicationId +
  "&scope=bot%20applications.commands&permissions=" +
  DISCORD_PRIMARY_PERMISSIONS;

const list = (data: unknown): unknown[] => (Array.isArray(data) ? data : []);

export async function verifyDiscordCredentials(token: string) {
  if (!/^[A-Za-z0-9_.-]+$/.test(token)) usage("Set DISCORD_BOT_TOKEN before pairing.");
  return remote("Discord", async () => {
    const send = api("discord", token);
    const me = record(await send("users/@me"));
    const botId = snowflake(me["id"]);
    if (!botId || me["bot"] !== true) usage("Choose a Discord bot token.");
    const application = record(await send("oauth2/applications/@me").catch(() => null));
    const applicationId = snowflake(application["id"]) || botId;
    return {
      botId,
      username: typeof me["username"] === "string" ? me["username"] : botId,
      applicationId,
      inviteUrl: discordInviteUrl(applicationId),
    };
  });
}

export async function listDiscordChannels(token: string) {
  return remote("Discord", async () => {
    const send = api("discord", token);
    const guilds = list(await send("users/@me/guilds"));
    const channels = [];
    for (const row of guilds) {
      const { id: rawGuildId, name: guildName } = record(row);
      const guildId = snowflake(rawGuildId);
      if (!guildId || typeof guildName !== "string") continue;
      for (const item of list(await send("guilds/" + guildId + "/channels"))) {
        const channel = record(item);
        const id = snowflake(channel["id"]);
        const name = channel["name"];
        if (channel["type"] === 0 && id && typeof name === "string")
          channels.push({ id, name, guildId, guildName });
      }
    }
    return channels;
  });
}

export async function verifyTelegramCredentials(token: string) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) usage("Set TELEGRAM_BOT_TOKEN before pairing.");
  return remote("Telegram", async () => {
    const send = api("telegram", token);
    const me = record(await send("getMe"));
    const botId = numeric(me["id"]);
    const username = me["username"];
    if (!botId || me["is_bot"] !== true || typeof username !== "string" || !/^\w+$/.test(username))
      return usage("Choose a Telegram bot token.");
    if (record(await send("getWebhookInfo"))["url"] !== "")
      usage(
        "Telegram bot @" +
          username +
          " has an active webhook configured. Use a dedicated polling bot or clear its webhook first.",
      );
    return { botId, username, botUrl: "https://t.me/" + username };
  });
}

export async function inspectTelegramUpdates(token: string) {
  const owners = new Map<string, { id: string; label: string }>();
  const chats = new Map<string, { id: string; title: string }>();
  try {
    const updates = await api("telegram", token)("getUpdates", {
      timeout: 0,
      allowed_updates: ["message", "my_chat_member"],
    });
    for (const raw of list(updates)) {
      const update = record(raw);
      const message = record(update["message"]);
      const chat = record(message["chat"]);
      const from = record(message["from"]);
      const id = numeric(from["id"]);
      const text = message["text"];
      if (
        chat["type"] === "private" &&
        !from["is_bot"] &&
        id &&
        id === numeric(chat["id"]) &&
        typeof text === "string" &&
        /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text.trim())
      ) {
        const label = [from["first_name"], from["last_name"]]
          .filter((part) => typeof part === "string")
          .join(" ");
        owners.set(id, { id, label: label || id });
      }
      for (const group of [chat, record(record(update["my_chat_member"])["chat"])]) {
        const chatId = group["id"];
        if (
          (group["type"] === "group" || group["type"] === "supergroup") &&
          typeof chatId === "number" &&
          Number.isSafeInteger(chatId) &&
          chatId < 0
        )
          chats.set(String(chatId), {
            id: String(chatId),
            title: typeof group["title"] === "string" ? group["title"] : String(chatId),
          });
      }
    }
    return { owners: [...owners.values()], chats: [...chats.values()], conflict: false };
  } catch (error) {
    if (error instanceof BotRequestError && error.status !== 409)
      throw new FriendsError({
        code: "unavailable",
        message: "Telegram update inspection failed. Check the bot token.",
      });
    return { owners: [], chats: [], conflict: true };
  }
}

export const WELCOME_DM =
  "GetTomo paired with this account. Start 'gettomo daemon start' in your project and reply with: tasks, briefing, or alex: hello";

export async function sendWelcomeDm(
  network: Network,
  credentials: { botToken: string; appToken?: string },
  owner: string,
  text: string,
): Promise<{ sent: true } | { sent: false; reason: string }> {
  try {
    if (network === "slack") {
      await new SlackSocket({ ...credentials, appToken: credentials.appToken ?? "" }).direct(
        owner,
        text,
      );
    } else if (network === "telegram") {
      await api(network, credentials.botToken)("sendMessage", {
        chat_id: owner,
        text,
        link_preview_options: { is_disabled: true },
      });
    } else {
      const send = api(network, credentials.botToken);
      const dm = snowflake(record(await send("users/@me/channels", { recipient_id: owner }))["id"]);
      if (!dm) throw new Error("Missing DM channel");
      await send("channels/" + dm + "/messages", {
        content: text,
        flags: 4,
        allowed_mentions: { parse: [], replied_user: false },
      });
    }
    return { sent: true };
  } catch {
    return {
      sent: false,
      reason:
        "Welcome DM could not be sent. Check that your account can receive messages from the bot.",
    };
  }
}
