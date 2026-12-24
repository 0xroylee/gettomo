import { discordId, type Network } from "./state.ts";
type Bot = Exclude<Network, "slack">;
export type Data = Record<string, unknown>;
export const record = (value: unknown): Data =>
  value && typeof value === "object" ? (value as Data) : {};
export const numeric = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : "";
export const snowflake = (value: unknown) => (discordId(value) ? value : "");

export class BotRequestError extends Error {
  readonly status: number;
  readonly description: string | undefined;
  constructor(status: number, description?: string) {
    super("Bot request failed");
    this.status = status;
    this.description = description;
  }
}
export class DiscordDMUnavailable extends Error {
  constructor() {
    super("Discord DM unavailable");
  }
}
export const discordDMRetryMs = 30000;
export function api(network: Bot, token: string, signal?: AbortSignal) {
  const telegram = network === "telegram";
  const base = telegram
    ? "https://api.telegram.org/bot" + token + "/"
    : "https://discord.com/api/v10/";
  return async (method: string, body?: Data | readonly Data[], verb = body ? "POST" : "GET") => {
    const timeout = AbortSignal.timeout(25000);
    const response = await fetch(base + method, {
      method: verb,
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(!telegram ? { Authorization: "Bot " + token } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 204) return {};
    if (!response.ok) {
      const error = telegram ? record(await response.json().catch(() => undefined)) : {};
      const description = error["description"];
      throw new BotRequestError(
        response.status,
        typeof description === "string" ? description : undefined,
      );
    }
    const data = await response.json();
    if (!telegram) return data;
    const result = record(data);
    if (result["ok"] !== true) throw new BotRequestError(response.status);
    return result["result"];
  };
}
export async function inspectDiscordChannel(
  call: ReturnType<typeof api>,
  id: string,
  expectedGuild?: string,
): Promise<"text" | "non-text" | "error"> {
  try {
    const channel = record(await call("channels/" + id));
    if (snowflake(channel["id"]) !== id) return "error";
    const guild = snowflake(channel["guild_id"]);
    if (expectedGuild !== undefined && guild !== expectedGuild) return "non-text";
    return channel["type"] === 0 && guild ? "text" : "non-text";
  } catch {
    return "error";
  }
}

export async function identify(network: Bot, token: string, signal?: AbortSignal) {
  const send = api(network, token, signal);
  if (network === "telegram") {
    const me = record(await send("getMe"));
    const id = numeric(me["id"]),
      username = me["username"];
    if (
      !id ||
      !me["is_bot"] ||
      typeof username !== "string" ||
      !/^\w+$/.test(username) ||
      record(await send("getWebhookInfo"))["url"] !== ""
    )
      throw new Error("Use a dedicated polling bot");
    return { id, username };
  }
  const me = record(await send("users/@me"));
  const id = snowflake(me["id"]);
  if (!id || me["bot"] !== true) throw new Error("Invalid Discord bot");
  return { id, username: "" };
}
