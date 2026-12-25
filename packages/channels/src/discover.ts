import { clearTimeout, setTimeout } from "node:timers";
import { FriendsError } from "@gettomo/core";
import { api, BotRequestError, numeric, record, snowflake } from "./bot-api.ts";
import { SLACK_APP_MANIFEST_JSON, slackAppOauthUrl } from "./slack-manifest.ts";
import { isStandaloneDiscordDm, matchesPairingCode } from "./pairing-code.ts";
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

export const DISCORD_PRIMARY_PERMISSIONS = "309237713984";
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
  "GetTomo paired with this account. Start 'gettomo bridge start' in your project and reply with: tasks, briefing, or alex: hello";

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

interface PairingWaitOptions {
  readonly code: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onReady?: (() => void) | undefined;
}

interface SlackPairingWaitOptions extends PairingWaitOptions, Tokens {
  readonly team: string;
  readonly bot: string;
}

interface DiscordPairingWaitOptions extends PairingWaitOptions {
  readonly botToken: string;
  readonly botId: string;
  readonly gatewayUrl?: string | undefined;
}

function waitForPairingSocket<T>(
  { timeoutMs = 120000, signal }: PairingWaitOptions,
  url: (signal: AbortSignal) => string | Promise<string>,
  receive: (
    socket: WebSocket,
    message: Record<string, unknown>,
    finish: (result: T | null) => void,
  ) => void,
  cleanup?: () => void,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const connection = new AbortController();
    let socket: WebSocket | undefined;
    let finished = false;
    const finish = (result: T | null) => {
      if (finished) return;
      finished = true;
      connection.abort();
      clearTimeout(timer);
      cleanup?.();
      signal?.removeEventListener("abort", stop);
      if (socket) {
        socket.removeEventListener("message", message);
        socket.removeEventListener("close", stop);
        socket.removeEventListener("error", stop);
        socket.close();
      }
      resolve(result);
    };
    const stop = () => finish(null);
    const message = (event: MessageEvent) => {
      if (!socket || typeof event.data !== "string") return;
      let body: unknown;
      try {
        body = JSON.parse(event.data);
      } catch {
        return;
      }
      try {
        receive(socket, record(body), finish);
      } catch {
        stop();
      }
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    void Promise.resolve()
      .then(() => (finished ? undefined : url(connection.signal)))
      .then((endpoint) => {
        if (finished || endpoint === undefined) return;
        socket = new WebSocket(endpoint);
        socket.addEventListener("message", message);
        socket.addEventListener("close", stop);
        socket.addEventListener("error", stop);
      })
      .catch(stop);
  });
}

export function waitForSlackOwnerDm(
  options: SlackPairingWaitOptions,
  openSocketUrl = (token: string, signal: AbortSignal) =>
    new SlackSocket(options).openSocketUrl(token, signal),
): Promise<{ ownerId: string } | null> {
  let ready = false;
  return waitForPairingSocket(
    options,
    (signal) => openSocketUrl(options.appToken, signal),
    (socket, body, finish) => {
      if (body["type"] === "disconnect") return finish(null);
      if (body["type"] === "hello" && !ready) {
        ready = true;
        options.onReady?.();
      }
      const envelopeId = body["envelope_id"];
      if (
        !ready ||
        body["type"] !== "events_api" ||
        typeof envelopeId !== "string" ||
        !envelopeId.trim()
      )
        return;
      const payload = record(body["payload"]);
      if (payload["team_id"] !== options.team || payload["is_ext_shared_channel"]) return;
      const authorizations = payload["authorizations"];
      if (
        !Array.isArray(authorizations) ||
        !authorizations.some((entry) => {
          const auth = record(entry);
          return (
            auth["user_id"] === options.bot &&
            auth["is_bot"] === true &&
            auth["team_id"] === options.team
          );
        })
      )
        return;
      const { type, subtype, bot_id, app_id, channel, user, text, team, thread_ts } = record(
        payload["event"],
      );
      if (
        type !== "message" ||
        subtype ||
        bot_id ||
        app_id ||
        thread_ts !== undefined ||
        (team !== undefined && team !== options.team) ||
        typeof channel !== "string" ||
        !/^D[A-Z0-9]+$/.test(channel) ||
        typeof user !== "string" ||
        !/^U[A-Z0-9]+$/.test(user) ||
        user === options.bot ||
        typeof text !== "string" ||
        !matchesPairingCode(text, options.code)
      )
        return;
      // Consume only the pairing command so the daemon cannot receive it as a task.
      socket.send(JSON.stringify({ envelope_id: envelopeId }));
      finish({ ownerId: user });
    },
  );
}

function discordPairingEndpoint(raw: string): string {
  const url = URL.parse(raw);
  if (url && !url.username && !url.password && !url.search && !url.hash) {
    if (
      url.protocol === "wss:" &&
      !url.port &&
      /^(?:gateway|gateway-[a-z0-9-]+)\.discord\.gg$/.test(url.hostname)
    )
      return url.origin + "/?v=10&encoding=json";
    if (url.protocol === "ws:" && url.hostname === "127.0.0.1" && url.port)
      return url.origin + url.pathname.replace(/\/$/, "") + "/?v=10&encoding=json";
  }
  throw new FriendsError({ code: "unavailable", message: "Expected Discord Gateway URL." });
}

export async function waitForDiscordOwnerDm(
  options: DiscordPairingWaitOptions,
): Promise<{ ownerId: string; username: string | undefined } | null> {
  const endpoint = discordPairingEndpoint(options.gatewayUrl ?? "wss://gateway.discord.gg");
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let lastSequence: number | null = null;
  let awaitingAck = false;
  let ready = false;
  return waitForPairingSocket(
    options,
    () => endpoint,
    (socket, { op, t, s, d }, finish) => {
      const data = record(d);
      const send = (opcode: number, payload: unknown) =>
        socket.send(JSON.stringify({ op: opcode, d: payload }));
      const beat = () => {
        send(1, lastSequence);
        awaitingAck = true;
      };
      switch (op) {
        case 10: {
          const interval = data["heartbeat_interval"];
          if (
            heartbeat ||
            typeof interval !== "number" ||
            !Number.isFinite(interval) ||
            interval < 100 ||
            interval > 2147483647
          )
            return finish(null);
          const tick = () => {
            if (awaitingAck || socket.readyState !== WebSocket.OPEN) return finish(null);
            beat();
            heartbeat = setTimeout(tick, interval);
          };
          heartbeat = setTimeout(tick, interval);
          send(2, {
            token: options.botToken,
            intents: 4096,
            properties: { os: process.platform, browser: "gettomo", device: "gettomo" },
          });
          return;
        }
        case 1:
          beat();
          return;
        case 11:
          awaitingAck = false;
          return;
        case 7:
        case 9:
          return finish(null);
        case 0: {
          if (typeof s === "number") lastSequence = s;
          if (t === "READY") {
            if (!heartbeat || record(data["user"])["id"] !== options.botId) return finish(null);
            if (!ready) {
              ready = true;
              options.onReady?.();
            }
            return;
          }
          if (
            t !== "MESSAGE_CREATE" ||
            !ready ||
            !isStandaloneDiscordDm(data) ||
            data["webhook_id"] ||
            data["application_id"]
          )
            return;
          const author = record(data["author"]);
          const ownerId = snowflake(author["id"]);
          const content = data["content"];
          if (
            author["bot"] === true ||
            author["system"] === true ||
            !ownerId ||
            ownerId === options.botId ||
            typeof content !== "string" ||
            !matchesPairingCode(content, options.code)
          )
            return;
          finish({
            ownerId,
            username: typeof author["username"] === "string" ? author["username"] : undefined,
          });
        }
      }
    },
    () => clearTimeout(heartbeat),
  );
}
