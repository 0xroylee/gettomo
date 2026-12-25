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
export class DeliveryPrecheckError extends Error {
  readonly kind: "transient" | "blocked";
  constructor(kind: "transient" | "blocked") {
    super(kind === "blocked" ? "Channel destination blocked" : "Channel precheck failed");
    this.kind = kind;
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
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(!telegram ? { Authorization: "Bot " + token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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

export async function inspectDiscordThread(
  call: ReturnType<typeof api>,
  id: string,
  expectedGuild?: string,
): Promise<{ state: "thread"; parentId: string } | { state: "non-thread" | "error" }> {
  try {
    const channel = record(await call("channels/" + id));
    if (snowflake(channel["id"]) !== id) return { state: "error" };
    const guild = snowflake(channel["guild_id"]);
    const parentId = snowflake(channel["parent_id"]);
    const meta = record(channel["thread_metadata"]);
    if (
      !guild ||
      (expectedGuild !== undefined && guild !== expectedGuild) ||
      (channel["type"] !== 11 && channel["type"] !== 12) ||
      !parentId ||
      meta["archived"] !== false ||
      meta["locked"] !== false
    )
      return { state: "non-thread" };
    return { state: "thread", parentId };
  } catch (error) {
    if (error instanceof BotRequestError && (error.status === 403 || error.status === 404))
      return { state: "non-thread" };
    return { state: "error" };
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
