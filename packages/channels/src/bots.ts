import { existsSync } from "node:fs";
import type { Blocker } from "@gettomo/core";
import { announceStall, drain, enqueue } from "./bridge.ts";
import type { Execute } from "./config.ts";
import { openStore, pathFor, type Store, type Pairing, type Network } from "./state.ts";
import { sendBriefing } from "./worker.ts";
import { gateway } from "./gateway.ts";

import { identify, api, record, numeric, snowflake, type Data } from "./bot-api.ts";
type Bot = Exclude<Network, "slack">;
function receive(s: Store, p: Pairing, username: string, msg: Data) {
  const tg = s.network === "telegram";
  const author = record(msg[tg ? "from" : "author"]);
  const user = tg ? numeric(author["id"]) : snowflake(author["id"]);
  if (
    user !== p.owner ||
    user === p.bot ||
    author["bot"] ||
    author["is_bot"] ||
    msg["webhook_id"] ||
    msg["sender_chat"] ||
    msg["via_bot"]
  )
    return;
  const text = msg[tg ? "text" : "content"];
  if (typeof text !== "string" || !text.trim()) return;
  let channel: string, stamp: string, reply: string | undefined;
  if (tg) {
    const chat = record(msg["chat"]);
    if (typeof msg["date"] !== "number" || msg["date"] < p.since) return;
    if (chat["type"] === "private" && numeric(chat["id"]) === p.owner) channel = "D" + p.owner;
    else if (
      (chat["type"] === "group" || chat["type"] === "supergroup") &&
      typeof chat["id"] === "number" &&
      Number.isSafeInteger(chat["id"]) &&
      chat["id"] < 0
    )
      channel = "C" + chat["id"];
    else return;
    stamp = numeric(msg["message_id"]);
    if (msg["external_reply"] || msg["forward_origin"] || msg["edit_date"]) return;
    if (msg["reply_to_message"]) reply = numeric(record(msg["reply_to_message"])["message_id"]);
  } else {
    const id = snowflake(msg["channel_id"]);
    if (!id || (msg["type"] !== 0 && msg["type"] !== 19)) return;
    channel = (msg["guild_id"] ? "C" : "D") + id;
    stamp = snowflake(msg["id"]);
    const ref = record(msg["message_reference"]);
    if (msg["type"] === 19 || msg["message_reference"]) {
      if (msg["type"] !== 19 || (ref["channel_id"] !== undefined && ref["channel_id"] !== id))
        return;
      reply = snowflake(ref["message_id"]);
    }
  }
  if (!stamp || reply === "") return;
  const root = reply
    ? s.db
        .query<{ root: string }, [string, string, string, string, string, string]>(
          "SELECT root FROM messages WHERE pairing=? AND channel=? AND stamp=? UNION SELECT root FROM replies WHERE pairing=? AND channel=? AND stamp=?",
        )
        .get(p.id, channel, reply, p.id, channel, reply)?.root
    : stamp;
  if (!root) return;
  const input = text.trim();
  const mention = tg
    ? new RegExp("^@" + username + "(?:\\s+|$)", "i")
    : new RegExp("^<@!?" + p.bot + ">\\s*");
  const addressed = mention.test(input);
  let prompt = input.replace(mention, "");
  if (tg && channel.startsWith("D"))
    prompt = prompt.replace(
      /^\/(tasks|sessions|status|link|resume|briefing|suggest)(?=\s|$)/i,
      "$1",
    );
  enqueue(s, p, channel, stamp, root, prompt, addressed);
}

async function poll(
  s: Store,
  p: Pairing,
  username: string,
  call: ReturnType<typeof api>,
  signal: AbortSignal,
) {
  let offset =
    s.db.query<{ offset: number }, [string]>("SELECT offset FROM polling WHERE bot=?").get(p.bot)
      ?.offset ?? 0;
  while (!signal.aborted) {
    const results = await call("getUpdates", { offset, timeout: 15, allowed_updates: ["message"] });
    if (signal.aborted || s.current()?.id !== p.id) return;
    if (!Array.isArray(results)) throw new Error("Invalid updates");
    for (const item of results) {
      const update = record(item),
        id = update["update_id"];
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < offset) continue;
      s.db
        .transaction(() => {
          receive(s, p, username, record(update["message"]));
          s.db.run("INSERT OR REPLACE INTO polling VALUES(?,?)", [p.bot, id + 1]);
        })
        .immediate();
      offset = id + 1;
    }
  }
}

function markActive(s: Store, p: Pairing) {
  s.db.run("UPDATE pairing SET heartbeat=?,problem=NULL WHERE id=?", [Date.now(), p.id]);
}

function output(s: Store, p: Pairing, call: ReturnType<typeof api>) {
  const tg = s.network === "telegram";
  async function post(channel: string, text: string, authorized: () => boolean, root?: string) {
    const chat = channel.slice(1);
    const chunks = Array.from(text);
    const size = tg ? 2000 : 1000;
    for (let i = 0; i < chunks.length; i += size) {
      if (i && !tg && channel.startsWith("C")) await Bun.sleep(1100);
      if (!authorized()) return;
      // Discord counts UTF-16 code units. Do not split a surrogate pair.
      const part = chunks.slice(i, i + size).join("");
      const response = record(
        tg
          ? await call("sendMessage", {
              chat_id: chat,
              text: part,
              link_preview_options: { is_disabled: true },
              ...(root ? { reply_parameters: { message_id: Number(root) } } : {}),
            })
          : await call("channels/" + chat + "/messages", {
              content: part,
              allowed_mentions: { parse: [], replied_user: false },
              flags: 4,
              ...(root ? { message_reference: { message_id: root } } : {}),
            }),
      );
      const stamp = tg ? numeric(response["message_id"]) : snowflake(response["id"]);
      if (!stamp) throw new Error("Missing outbound message ID");
      // A multipart answer can occupy the worker longer than the normal heartbeat interval.
      if (chunks.length > size) markActive(s, p);
      if (root && s.current()?.id === p.id)
        s.db.run("INSERT OR IGNORE INTO replies VALUES(?,?,?,?)", [p.id, channel, stamp, root]);
    }
  }
  return {
    post,
    direct: async (owner: string, text: string) => {
      const id = tg
        ? owner
        : snowflake(record(await call("users/@me/channels", { recipient_id: owner }))["id"]);
      if (!id) throw new Error("Cannot open DM");
      await post("D" + id, text, () => {
        const now = s.current();
        return now?.id === p.id && now.owner === owner && now.briefing === p.briefing;
      });
    },
  };
}

export function startBot(
  network: Bot,
  home: string,
  execute: Execute,
  blockers: () => readonly Blocker[] | null,
) {
  let store: Store | undefined;
  let connection:
    | {
        id: string;
        abort: AbortController;
        call: ReturnType<typeof api>;
        ready: boolean;
        failed: boolean;
      }
    | undefined;
  let stopped = false,
    retry = 0,
    current: Promise<void> | undefined;
  const disconnect = () => {
    connection?.abort.abort();
    connection = undefined;
  };
  async function tick() {
    if (!store && !existsSync(pathFor(home, network))) return;
    const s = (store ??= openStore(home, network));
    const p = s.current();
    if (connection?.id !== p?.id) disconnect();
    if (!p || stopped || Date.now() < retry) return;
    try {
      if (!connection) {
        const abort = new AbortController();
        const call = api(network, p.botToken, abort.signal);
        const c = (connection = {
          id: p.id,
          abort,
          call,
          ready: Boolean(false),
          failed: Boolean(false),
        });
        const me = await identify(network, p.botToken, abort.signal);
        if (me.id !== p.bot) throw new Error("Bot identity changed");
        if (stopped || s.current()?.id !== p.id) return;
        const failed = () => {
          c.failed = true;
        };
        if (network === "telegram") {
          c.ready = true;
          void poll(s, p, me.username, call, abort.signal).then(failed, failed);
        } else
          gateway(
            p,
            abort.signal,
            (ready) => {
              c.ready = ready;
            },
            (msg) => receive(s, p, "", msg),
            failed,
          );
      }
      if (connection.failed) throw new Error("Connection ended");
      if (!connection.ready) return;
      if (Date.now() - p.heartbeat > 5000) markActive(s, p);
      const client = output(s, p, connection.call);
      await drain(s, p, client, execute);
      if (stopped || s.current()?.id !== p.id) return;
      for (const alert of blockers() ?? [])
        if (alert.kind === "stalled") await announceStall(s, p, client, execute, alert);
      await sendBriefing(s, p, client, execute, () => stopped);
    } catch {
      disconnect();
      retry = Date.now() + 10000;
      if (!stopped)
        s.db.run("UPDATE pairing SET heartbeat=0,problem=? WHERE id=?", [
          network + " connection or delivery failed. Check bot settings.",
          p.id,
        ]);
    }
  }
  const timer = setInterval(() => {
    if (!current && Date.now() >= retry)
      current = tick()
        .catch(() => {
          disconnect();
          store?.close();
          store = undefined;
          retry = Date.now() + 10000;
        })
        .finally(() => {
          current = undefined;
        });
  }, 400);
  return async () => {
    stopped = true;
    clearInterval(timer);
    const id = connection?.id;
    disconnect();
    await current;
    if (id) store?.db.run("UPDATE pairing SET heartbeat=0 WHERE id=?", [id]);
    store?.close();
  };
}
