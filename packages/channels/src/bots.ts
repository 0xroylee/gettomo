import { existsSync } from "node:fs";
import type { Blocker } from "@gettomo/core";
import { announceStall, drain, enqueue } from "./bridge.ts";
import type { Execute } from "./config.ts";
import {
  openStore,
  pathFor,
  readableThread,
  type DiscordReplyRoute,
  type Store,
  type Pairing,
  type Network,
} from "./state.ts";
import { sendBriefing } from "./worker.ts";
import { gateway } from "./gateway.ts";
import type { DiscordDelivery } from "./socket.ts";

import {
  identify,
  api,
  record,
  numeric,
  snowflake,
  type Data,
  DiscordDMUnavailable,
  discordDMRetryMs,
} from "./bot-api.ts";
import type { DiscordThread, Message } from "./state.ts";
type Bot = Exclude<Network, "slack">;
function replyRoot(s: Store, p: Pairing, channel: string, stamp: string) {
  return s.db
    .query<{ root: string }, [string, string, string, string, string, string]>(
      "SELECT root FROM messages WHERE pairing=? AND channel=? AND stamp=? UNION SELECT root FROM replies WHERE pairing=? AND channel=? AND stamp=?",
    )
    .get(p.id, channel, stamp, p.id, channel, stamp)?.root;
}

function receiveTelegram(s: Store, p: Pairing, username: string, msg: Data) {
  const author = record(msg["from"]);
  const user = numeric(author["id"]);
  const text = msg["text"];
  if (
    user !== p.owner ||
    user === p.bot ||
    author["bot"] ||
    author["is_bot"] ||
    msg["sender_chat"] ||
    msg["via_bot"] ||
    msg["webhook_id"] ||
    msg["external_reply"] ||
    msg["forward_origin"] ||
    msg["edit_date"] ||
    typeof text !== "string" ||
    !text.trim() ||
    typeof msg["date"] !== "number" ||
    msg["date"] < p.since
  )
    return;
  const chat = record(msg["chat"]);
  let channel: string;
  if (chat["type"] === "private" && numeric(chat["id"]) === p.owner) channel = "D" + p.owner;
  else if (
    (chat["type"] === "group" || chat["type"] === "supergroup") &&
    typeof chat["id"] === "number" &&
    Number.isSafeInteger(chat["id"]) &&
    chat["id"] < 0
  )
    channel = "C" + chat["id"];
  else return;
  const stamp = numeric(msg["message_id"]);
  if (!stamp) return;
  const reply = msg["reply_to_message"];
  const root = reply ? replyRoot(s, p, channel, numeric(record(reply)["message_id"])) : stamp;
  if (!root) return;
  const input = text.trim();
  const mention = new RegExp("^@" + username + "(?:\\s+|$)", "i");
  let prompt = input.replace(mention, "");
  if (channel.startsWith("D"))
    prompt = prompt.replace(
      /^\/(tasks|sessions|status|link|resume|briefing|suggest)(?=\s|$)/i,
      "$1",
    );
  enqueue(s, p, channel, stamp, root, prompt, mention.test(input));
}

function receiveDiscord(s: Store, p: Pairing, msg: Data, verifiedDM: string | undefined) {
  if (!s.paired(p)) return;
  const author = record(msg["author"]);
  const id = snowflake(msg["channel_id"]);
  const stamp = snowflake(msg["id"]);
  const guild = snowflake(msg["guild_id"]);
  const content = msg["content"];
  if (
    snowflake(author["id"]) !== p.owner ||
    author["bot"] ||
    author["is_bot"] ||
    msg["webhook_id"] ||
    msg["application_id"] ||
    msg["message_snapshots"] ||
    !id ||
    !stamp ||
    (msg["guild_id"] !== undefined && !guild) ||
    (msg["type"] !== 0 && msg["type"] !== 19) ||
    typeof content !== "string"
  )
    return;
  const input = content.trim();
  const mention = /^<@!?([1-9]\d{0,19})>/.exec(input);
  if (mention && mention[1] !== p.bot) return;
  const mentions = msg["mentions"];
  const addressed =
    !!mention &&
    Array.isArray(mentions) &&
    mentions.some((m) => snowflake(record(m)["id"]) === p.bot);
  if (mention && !addressed) return;
  const prompt = addressed ? input.slice(mention![0].length) : input;
  const ref = record(msg["message_reference"]);
  const reply = snowflake(ref["message_id"]);
  if (msg["type"] === 19 || msg["message_reference"]) {
    if (
      msg["type"] !== 19 ||
      !reply ||
      (ref["type"] !== undefined && ref["type"] !== 0) ||
      (ref["channel_id"] !== undefined && ref["channel_id"] !== id) ||
      (ref["guild_id"] !== undefined && ref["guild_id"] !== guild)
    )
      return;
  }
  const channel = (guild ? "C" : "D") + id;
  if (!guild && (s.binding("C" + id) || s.thread(id) || (verifiedDM && id !== verifiedDM))) return;
  const thread = guild ? s.thread(id) : null;
  const route = reply
    ? discordReplyRoot(s, p, channel, guild, reply, msg["referenced_message"], thread ?? undefined)
    : undefined;
  if (reply && !route) return;
  const reference = route ? { stamp: reply, via: route.via } : undefined;
  if (thread) {
    if (
      !readableThread(thread) ||
      thread.pairing !== p.id ||
      thread.guild !== guild ||
      thread.state !== "ready" ||
      (route ? route.root !== thread.root : !addressed)
    )
      return;
    enqueue(s, p, thread.channel, stamp, thread.root, prompt, addressed, {
      guild,
      thread: true,
      reference,
    });
    return;
  }
  const root = route?.root ?? stamp;
  if (!route || !s.thread(root))
    enqueue(s, p, channel, stamp, root, prompt, addressed, {
      guild,
      thread: false,
      reference,
      verifiedDM: guild ? undefined : verifiedDM,
    });
}

function discordReplyRoot(
  s: Store,
  p: Pairing,
  channel: string,
  guild: string,
  stamp: string,
  embedded: unknown,
  thread?: DiscordThread,
): DiscordReplyRoute | undefined {
  const inbound = (id: string) => {
    const row = s.db
      .query<Message, [string, string, string]>(
        "SELECT * FROM messages WHERE pairing=? AND channel=? AND stamp=?",
      )
      .get(p.id, thread?.channel ?? channel, id);
    if (!row || !s.readableMessage(p, row)) return undefined;
    if (thread && (row.root !== thread.root || row.discord_thread !== 1)) return undefined;
    return row.root;
  };
  const mapping = s.reply(p, channel, stamp);
  if (!mapping && s.replyOrigin(stamp)) return undefined;
  const knownInbound = inbound(stamp);
  if (mapping && knownInbound) {
    s.recordReplyConflict(mapping);
    return undefined;
  }
  const saved = (): DiscordReplyRoute | undefined =>
    mapping && s.readableReply(p, mapping) ? { root: mapping.root, via: "reply" } : undefined;
  const received = knownInbound ? { root: knownInbound, via: "inbound" as const } : undefined;
  if (embedded == null) return received ?? saved();

  const posted = record(embedded);
  const author = record(posted["author"]);
  if (
    posted["id"] !== stamp ||
    posted["channel_id"] !== channel.slice(1) ||
    (posted["guild_id"] !== undefined && posted["guild_id"] !== guild) ||
    posted["webhook_id"]
  )
    return undefined;
  if (received && author["id"] === p.owner && !author["bot"]) return received;
  if (author["id"] !== p.bot || author["bot"] !== true) return undefined;
  if (thread) return saved();

  // Discord supplies the original request ID on a bot reply, even when the
  // event arrives before REST acknowledges the post and saves the reply link.
  const original = record(posted["message_reference"]);
  const originalId = snowflake(original["message_id"]);
  if (
    !originalId ||
    (original["channel_id"] !== undefined && original["channel_id"] !== channel.slice(1)) ||
    (original["guild_id"] !== undefined && original["guild_id"] !== guild) ||
    (original["type"] !== undefined && original["type"] !== 0)
  )
    return undefined;
  if (inbound(originalId) !== originalId) return undefined;
  if (!s.replyOrigin(stamp)) s.recordDiscordReply(p, channel, stamp, originalId);
  if (mapping && mapping.root !== originalId) {
    s.recordReplyConflict(mapping);
    return undefined;
  }
  const restored = s.reply(p, channel, stamp);
  return restored && s.readableReply(p, restored) ? { root: originalId, via: "reply" } : undefined;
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
          receiveTelegram(s, p, username, record(update["message"]));
          s.db.run("INSERT OR REPLACE INTO polling VALUES(?,?)", [p.bot, id + 1]);
        })
        .immediate();
      offset = id + 1;
    }
  }
}

function markActive(s: Store, p: Pairing) {
  if (!s.paired(p)) return;
  const table = p.friend === undefined ? "pairing" : "identities";
  s.db.run("UPDATE " + table + " SET heartbeat=?,problem=NULL WHERE id=?", [Date.now(), p.id]);
}

function discordDM(call: ReturnType<typeof api>, owner: string) {
  let channel: Promise<string> | undefined;
  let verified: string | undefined;
  let retryAt = 0;
  const resolve = () => {
    if (Date.now() < retryAt) return Promise.reject(new DiscordDMUnavailable());
    return (channel ??= Promise.resolve()
      .then(() => call("users/@me/channels", { recipient_id: owner }))
      .then((data) => {
        const dm = record(data);
        const id = snowflake(dm["id"]);
        if (!id || (dm["type"] !== undefined && dm["type"] !== 1)) throw new DiscordDMUnavailable();
        verified = id;
        return id;
      })
      .catch(() => {
        channel = undefined;
        retryAt = Date.now() + discordDMRetryMs;
        throw new DiscordDMUnavailable();
      }));
  };
  return { resolve, verified: () => verified };
}

function output(
  s: Store,
  p: Pairing,
  call: ReturnType<typeof api>,
  dmChannel: () => Promise<string>,
) {
  const tg = s.network === "telegram";
  async function post(
    channel: string,
    text: string,
    authorized: () => boolean,
    root?: string,
    discordDelivery?: DiscordDelivery,
  ) {
    const chat = channel.slice(1);
    const chunks = Array.from(text);
    const size = tg ? 2000 : 1000;
    for (let i = 0; i < chunks.length; i += size) {
      if (i && !tg && channel.startsWith("C")) await Bun.sleep(1100);
      if (!authorized()) return;
      if (!tg && channel.startsWith("D") && (chat !== (await dmChannel()) || !authorized())) return;
      if (discordDelivery && (!(await discordDelivery.verify()) || !authorized())) return;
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
            }).catch((error: unknown) => {
              if (channel.startsWith("D")) throw new DiscordDMUnavailable();
              throw error;
            }),
      );
      const stamp = tg ? numeric(response["message_id"]) : snowflake(response["id"]);
      if (!stamp) {
        if (!tg && channel.startsWith("D")) throw new DiscordDMUnavailable();
        throw new Error("Missing outbound message ID");
      }
      // A multipart answer can occupy the worker longer than the normal heartbeat interval.
      if (chunks.length > size) markActive(s, p);
      const route = discordDelivery?.threadRoot ?? root;
      if (route && s.paired(p)) {
        if (tg)
          s.db.run("INSERT OR IGNORE INTO replies VALUES(?,?,?,?)", [p.id, channel, stamp, route]);
        else s.recordDiscordReply(p, channel, stamp, route);
      }
    }
  }
  return {
    post,
    direct: async (owner: string, text: string) => {
      const id = tg ? owner : await dmChannel();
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
  let stopped = false;
  let retryStoreAt = 0;
  const workers = new Map<string, BotWorker>();
  const pending = new Set<Promise<void>>();
  const timer = setInterval(() => {
    if (stopped || Date.now() < retryStoreAt) return;
    try {
      if (!store && !existsSync(pathFor(home, network))) return;
      const s = (store ??= openStore(home, network));
      const primary = s.current();
      const routing = network === "discord" ? s.routingPairing() : primary;
      const pairings = [...(primary ? [primary] : []), ...(routing ? s.friends(routing) : [])];
      for (const [id, worker] of workers) {
        const p = pairings.find((candidate) => candidate.id === id);
        if (!p || !worker.matches(p)) {
          worker.stop();
          workers.delete(id);
        }
      }
      for (const p of pairings) {
        let worker = workers.get(p.id);
        if (!worker) {
          worker = botWorker(s, p, execute, blockers);
          workers.set(p.id, worker);
        }
        const task = worker.tick(p);
        if (task) {
          pending.add(task);
          void task.finally(() => pending.delete(task));
        }
      }
    } catch {
      retryStoreAt = Date.now() + 10000;
      for (const worker of workers.values()) worker.stop();
      workers.clear();
      const failed = store;
      store = undefined;
      void Promise.allSettled(pending).then(() => failed?.close());
    }
  }, 400);
  return async () => {
    stopped = true;
    clearInterval(timer);
    for (const worker of workers.values()) worker.stop();
    await Promise.allSettled(pending);
    store?.close();
  };
}

type BotWorker = ReturnType<typeof botWorker>;

function botWorker(
  s: Store,
  original: Pairing,
  execute: Execute,
  blockers: () => readonly Blocker[] | null,
) {
  const network = s.network as Bot;
  const table = original.friend === undefined ? "pairing" : "identities";
  let connection:
    | {
        abort: AbortController;
        call: ReturnType<typeof api>;
        dmChannel: () => Promise<string>;
        ready: boolean;
        failed: boolean;
      }
    | undefined;
  let stopped = false;
  let busy = false;
  let retryAt = 0;

  const disconnect = () => {
    connection?.abort.abort();
    connection = undefined;
  };
  const updateProblem = (problem: string | null) => {
    if (s.paired(original))
      s.db.run("UPDATE " + table + " SET heartbeat=0,problem=? WHERE id=?", [problem, original.id]);
  };

  async function work(p: Pairing) {
    try {
      if (!connection) {
        const abort = new AbortController();
        const call = api(network, p.botToken, abort.signal);
        const dm = discordDM(call, p.owner);
        const c = (connection = {
          abort,
          call,
          dmChannel: dm.resolve,
          ready: Boolean(false),
          failed: Boolean(false),
        });
        const me = await identify(network, p.botToken, abort.signal);
        if (me.id !== p.bot) throw new Error("Bot identity changed");
        if (stopped || !s.paired(p)) return;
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
            (msg) => {
              receiveDiscord(s, p, msg, dm.verified());
            },
            failed,
          );
      }
      if (connection.failed) throw new Error("Connection ended");
      if (!connection.ready || !s.paired(p)) return;
      if (Date.now() - p.heartbeat > 5000) markActive(s, p);
      const client = output(s, p, connection.call, connection.dmChannel);
      await drain(s, p, client, execute, network === "discord" ? connection : undefined);
      if (stopped || !s.paired(p) || p.friend !== undefined) return;
      for (const alert of blockers() ?? [])
        if (alert.kind === "stalled") await announceStall(s, p, client, execute, alert);
      await sendBriefing(s, p, client, execute, () => stopped);
    } catch (error) {
      if (error instanceof DiscordDMUnavailable) return;
      disconnect();
      retryAt = Date.now() + 10000;
      if (!stopped) updateProblem(network + " connection or delivery failed. Check bot settings.");
    }
  }

  return {
    matches: (p: Pairing) =>
      p.bot === original.bot &&
      p.team === original.team &&
      p.owner === original.owner &&
      p.botToken === original.botToken &&
      p.friend === original.friend,
    tick(p: Pairing) {
      if (stopped || busy || Date.now() < retryAt) return;
      busy = true;
      return work(p)
        .catch(() => disconnect())
        .finally(() => {
          busy = false;
        });
    },
    stop() {
      stopped = true;
      disconnect();
      try {
        if (s.paired(original))
          s.db.run("UPDATE " + table + " SET heartbeat=0 WHERE id=?", [original.id]);
      } catch {
        // The old connection is already closed. A replaced store must not be changed.
      }
    },
  };
}
