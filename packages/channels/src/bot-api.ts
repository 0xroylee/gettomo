import { discordId, type Network } from "./state.ts";
type Bot = Exclude<Network, "slack">;
export type Data = Record<string, unknown>;
export const record = (value: unknown): Data =>
  value && typeof value === "object" ? (value as Data) : {};
export const snowflake = (value: unknown) => (discordId(value) ? value : "");

export class BotRequestError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Bot request failed");
    this.status = status;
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
  const base = "https://discord.com/api/v10/";
  return async (method: string, body?: Data | readonly Data[], verb = body ? "POST" : "GET") => {
    const timeout = AbortSignal.timeout(25000);
    const response = await fetch(base + method, {
      method: verb,
      redirect: "error",
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        Authorization: "Bot " + token,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 204) return {};
    if (!response.ok) throw new BotRequestError(response.status);
    return response.json();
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

  const me = record(await send("users/@me"));
  const id = snowflake(me["id"]);
  if (!id || me["bot"] !== true) throw new Error("Invalid Discord bot");
  return { id };
}
