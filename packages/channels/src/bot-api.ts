import type { Network } from "./state.ts";
type Bot = Exclude<Network, "slack">;
export type Data = Record<string, unknown>;
export const record = (value: unknown): Data =>
  value && typeof value === "object" ? (value as Data) : {};
export const numeric = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : "";
export const snowflake = (value: unknown) =>
  typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : "";

export function api(network: Bot, token: string, signal?: AbortSignal) {
  const telegram = network === "telegram";
  const base = telegram
    ? "https://api.telegram.org/bot" + token + "/"
    : "https://discord.com/api/v10/";
  return async (method: string, body?: Data) => {
    const timeout = AbortSignal.timeout(25000);
    const response = await fetch(base + method, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(!telegram ? { Authorization: "Bot " + token } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error("Bot request failed");
    const data = record(await response.json());
    if (telegram && data["ok"] !== true) throw new Error("Bot request refused");
    return telegram ? data["result"] : data;
  };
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
