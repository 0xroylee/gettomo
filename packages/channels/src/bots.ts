import {
  discordControlContext,
  chatThreadRefusal,
  claimControlStamp,
  configureChannelFailure,
  executeChatControl,
  ingressControl,
  makeControlQueue,
  type ControlQueue,
  parseChatControl,
  unboundChannelHint,
  type ChatControl,
} from "./control.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { isPairingCodeDmText, isStandaloneDiscordDm } from "./pairing-code.ts";
import { formatChat, splitChat } from "./format.ts";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  expandCommandPrompt,
  chatCommands,
  telegramCommandName,
  type Blocker,
} from "@gettomo/core";
import {
  chatInvocation,
  instantCommand,
  resolveCommand,
  runPromptCommand,
  argumentsRequired,
} from "./commands.ts";
import {
  announceStall,
  drain,
  drainInstant,
  enqueue,
  nextChatMessage,
  type LiveStatuses,
} from "./bridge.ts";
import { chatAccess, chatPairing } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import {
  openStore,
  pathFor,
  readableThread,
  readableBinding,
  type DiscordReplyRoute,
  type Store,
  type Pairing,
  type Network,
} from "./state.ts";
import { sendBriefing, within } from "./worker.ts";
import { gateway } from "./gateway.ts";
import type { DiscordDelivery } from "./socket.ts";

import {
  identify,
  inspectDiscordChannel,
  api,
  record,
  numeric,
  snowflake,
  type Data,
  BotRequestError,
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

type ControlHandler = (
  channel: string,
  control: ChatControl | null,
  guild?: string,
  channelType?: unknown,
) => Promise<void>;

function receiveTelegram(
  s: Store,
  p: Pairing,
  username: string,
  msg: Data,
  handle: ControlHandler,
): boolean | (() => Promise<void>) | undefined {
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
  const suffix = /^(\/[a-z0-9_-]+)@(\w+)(?=\s|$)/i.exec(prompt);
  if (suffix && suffix[2]!.toLowerCase() !== username.toLowerCase()) return;
  if (suffix) prompt = suffix[1]! + prompt.slice(suffix[0].length);
  const addressed = mention.test(input);
  if (reply === undefined) {
    const control = ingressControl(s, p, channel, stamp, prompt, addressed, (action) =>
      handle(channel, action),
    );
    if (control) return control;
  }
  return enqueue(s, p, channel, stamp, root, prompt, addressed || prompt.startsWith("/"));
}

function receiveDiscord(
  s: Store,
  p: Pairing,
  msg: Data,
  verifiedDM: string | undefined,
  handle: ControlHandler,
): boolean | (() => Promise<void>) | undefined {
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
    author["system"] ||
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
  if (isStandaloneDiscordDm(msg) && isPairingCodeDmText(content)) return;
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
  if (!thread && !reply && msg["message_reference"] === undefined) {
    const control = ingressControl(s, p, channel, stamp, prompt, addressed, (action) =>
      handle(channel, action, guild || undefined, record(msg["channel"])["type"]),
    );
    if (control) return control;
  }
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
    return enqueue(s, p, thread.channel, stamp, thread.root, prompt, addressed, {
      guild,
      thread: true,
      reference,
    });
  }
  const root = route?.root ?? stamp;
  if (!route || !s.thread(root))
    return enqueue(s, p, channel, stamp, root, prompt, addressed, {
      guild,
      thread: false,
      reference,
      verifiedDM: guild ? undefined : verifiedDM,
    });
  return undefined;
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
  wake: () => void,
  handle: ControlHandler,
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
      const queued = s.db
        .transaction(() => {
          const accepted = receiveTelegram(s, p, username, record(update["message"]), handle);
          s.db.run("INSERT OR REPLACE INTO polling VALUES(?,?)", [p.bot, id + 1]);
          return accepted;
        })
        .immediate();
      if (typeof queued === "function") await queued().catch(() => undefined);
      else if (queued) wake();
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
    formatted = false,
  ) {
    const chat = channel.slice(1);
    const chunks = formatted ? [text] : splitChat(formatChat(text, s.network), tg ? 2000 : 1900);
    let posted;
    for (const [i, part] of chunks.entries()) {
      if (i && !tg && channel.startsWith("C")) await sleep(1100);
      if (!authorized()) return;
      if (!tg && channel.startsWith("D") && (chat !== (await dmChannel()) || !authorized())) return;
      if (discordDelivery && (!(await discordDelivery.verify()) || !authorized())) return;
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
      if (chunks.length > 1) markActive(s, p);
      posted ??= { channel, stamp };
      const route = discordDelivery?.threadRoot ?? root;
      if (route && s.paired(p)) {
        if (tg)
          s.db.run("INSERT OR IGNORE INTO replies VALUES(?,?,?,?)", [p.id, channel, stamp, route]);
        else s.recordDiscordReply(p, channel, stamp, route);
      }
    }
    return posted;
  }
  return {
    post,
    edit: async (
      channel: string,
      stamp: string,
      text: string,
      authorized: () => boolean,
      formatted = false,
    ) => {
      const chat = channel.slice(1);
      if (!channel.startsWith("D") || !authorized()) return false;
      if (!tg && (chat !== (await dmChannel()) || !authorized())) return false;
      try {
        const content = formatted ? text : formatChat(text, s.network);
        if (tg)
          await call("editMessageText", {
            chat_id: chat,
            message_id: Number(stamp),
            text: content,
            link_preview_options: { is_disabled: true },
          });
        else
          await call(
            "channels/" + chat + "/messages/" + stamp,
            {
              content,
              flags: 4,
              allowed_mentions: { parse: [], replied_user: false },
            },
            "PATCH",
          );
        return true;
      } catch (error) {
        return (
          tg &&
          error instanceof BotRequestError &&
          error.status === 400 &&
          !!error.description?.includes("message is not modified")
        );
      }
    },
    sendOwnerDm: async (text: string) => {
      try {
        const id = tg ? p.owner : await dmChannel();
        await post("D" + id, text, () => s.paired(p)?.id === p.id);
      } catch (error) {
        if (!(error instanceof DiscordDMUnavailable || error instanceof BotRequestError))
          throw error;
      }
    },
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
  const enqueueControl = makeControlQueue();
  const workers = new Map<string, BotWorker>();
  const pending = new Set<Promise<void>>();
  let wakeScheduled = false;
  function wake() {
    if (wakeScheduled || stopped) return;
    wakeScheduled = true;
    queueMicrotask(() => {
      wakeScheduled = false;
      tickWorkers();
    });
  }
  function tickWorkers() {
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
          worker = botWorker(s, p, execute, blockers, wake, enqueueControl);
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
  }
  const timer = setInterval(tickWorkers, 400);
  return async () => {
    stopped = true;
    clearInterval(timer);
    for (const worker of workers.values()) worker.stop();
    await Promise.allSettled(pending);
    store?.close();
  };
}

const umbrella = { name: "tomo", description: "Run a GetTomo command", kind: "prompt" };

const interactionMessage = (text: string, flags: number) => ({
  content: splitChat(formatChat(text, "discord"), 2000, 1)[0] ?? "",
  flags,
  allowed_mentions: { parse: [] },
});

async function discordInteraction(
  s: Store,
  p: Pairing,
  call: ReturnType<typeof api>,
  execute: Execute,
  d: Data,
  blockers: readonly Blocker[],
  connected: () => boolean,
  app: string,
  dmChannel: () => Promise<string>,
  enqueueControl: ControlQueue,
) {
  if (!connected() || !chatPairing(s, p)) return;
  const id = snowflake(d["id"]);
  const token = d["token"];
  if (!id || typeof token !== "string" || !/^[\w.-]+$/.test(token)) return;
  const callback = (type: number, data: Data) =>
    call("interactions/" + id + "/" + token + "/callback", { type, data });
  const reply = async (text: string, share = false) => {
    await callback(4, interactionMessage(text, share ? 4 : 68));
  };
  const edit = (text: string) =>
    call(
      "webhooks/" + app + "/" + token + "/messages/@original",
      interactionMessage(text, 4),
      "PATCH",
    );
  const member = record(d["member"]);
  const user = record(member["user"] ?? d["user"]);
  if (snowflake(user["id"]) !== p.owner || user["bot"] === true || user["system"] === true)
    return reply("Only the paired owner can run GetTomo commands.");
  const metadata = record(d["channel"]);
  const chat = snowflake(d["channel_id"] ?? metadata["id"]);
  const guild = snowflake(d["guild_id"]);
  if (!chat || (d["guild_id"] !== undefined && !guild)) return;
  const dm = !guild && (d["context"] === undefined || d["context"] === 1);
  const privateContext = !guild && d["context"] === 2;
  const channel = "C" + chat;
  const destination = dm || privateContext ? "D" + chat : channel;
  const data = record(d["data"]);
  const name = data["name"];
  if (typeof name !== "string") return;
  const options = data["options"];
  const args = Array.isArray(options)
    ? record(options.find((o) => record(o)["name"] === "args"))["value"]
    : "";
  const invocation = chatInvocation(
    "/" + name + (name === "tomo" && typeof args === "string" ? " " + args : ""),
    true,
  );
  const control = parseChatControl("/" + name + (typeof args === "string" ? " " + args : ""), {
    dm: dm || privateContext,
    addressed: true,
    network: "discord",
  });
  if (control && p.friend === undefined) {
    if (!claimControlStamp(s, p, destination, "native:" + id)) return;
    const channelType = metadata["type"];
    if (!guild && !dm) return reply(discordControlContext);
    if (guild) {
      if (
        (metadata["id"] !== undefined || metadata["guild_id"] !== undefined) &&
        (snowflake(metadata["id"]) !== chat ||
          (metadata["guild_id"] !== undefined && snowflake(metadata["guild_id"]) !== guild))
      )
        return reply(discordControlContext);
      if (s.thread(chat) || (channelType !== undefined && channelType !== 0))
        return reply(chatThreadRefusal);
    }
    const operation = enqueueControl(async () => {
      if (!connected() || !chatPairing(s, p)) return discordControlContext;
      if (!guild) {
        const verifiedDm = await dmChannel().catch(() => null);
        if (verifiedDm === null || chat !== verifiedDm) return discordControlContext;
      } else if (
        channelType === undefined ||
        control.action === "bind" ||
        control.action === "unbind"
      ) {
        const kind = await inspectDiscordChannel(call, chat, guild);
        if (kind === "non-text") return chatThreadRefusal;
        if (kind === "error") {
          const existing =
            control.action === "unbind" && channelType === 0 ? s.binding(channel) : null;
          if (!existing || !readableBinding(existing, "discord")) return configureChannelFailure;
        }
      }
      return executeChatControl(s, p, destination, control, execute, undefined, connected);
    }).catch(() => configureChannelFailure);
    const text = await within(operation, 1500);
    if (!connected() || !chatPairing(s, p)) return;
    if (text !== undefined) return reply(text);
    await callback(5, { flags: 64 });
    const content = await operation;
    if (!connected()) return;
    const authorized = await Promise.resolve()
      .then(() => !!chatPairing(s, p))
      .catch(() => false);
    await edit(authorized ? content : configureChannelFailure);
    return;
  }
  const access = chatAccess(s, p, destination);
  if (guild && !access && s.binding(channel))
    return reply("Repair this channel's unreadable binding locally.");
  if ((dm || privateContext) && s.damagedDM(p))
    return reply("Repair the damaged DM setting locally.");
  const share = dm || (!privateContext && access?.share === true);
  const authorized = () => {
    if (!connected() || !access || ((dm || privateContext) && s.damagedDM(p))) return false;
    const current = chatAccess(s, p, destination, access.revision);
    return !!current && (!share || current.share);
  };
  if (!invocation) return reply("Unknown command. Try /tomo help.");
  const resolved = await resolveCommand(execute, invocation);
  if (!connected() || !chatPairing(s, p)) return;
  if ("text" in resolved) return reply(resolved.text);
  if (resolved.command.kind === "builtin") {
    const content = await instantCommand(execute, resolved.command, "discord", true, blockers);
    if (connected() && chatPairing(s, p)) return reply(content, share && authorized());
    return;
  }
  if (!dm && !privateContext && !access)
    return reply("Bind this channel first or run this command in a DM.");
  if (!authorized()) return;
  const prompt = expandCommandPrompt(
    resolved.command.prompt,
    name === "tomo" ? resolved.args : typeof args === "string" ? args : "",
  );
  if (!prompt.trim()) return reply(argumentsRequired(resolved.command.name));
  await callback(5, share ? {} : { flags: 64 });
  const result = await runPromptCommand(
    execute,
    resolved.command,
    prompt,
    "discord-slash:" + id,
    authorized,
    true,
  );
  if (!result || !authorized()) return;
  await edit(result);
}

type BotWorker = ReturnType<typeof botWorker>;

function botWorker(
  s: Store,
  original: Pairing,
  execute: Execute,
  blockers: () => readonly Blocker[] | null,
  wake: () => void,
  enqueueControl: ControlQueue,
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
  let pending = false;
  let instant: Promise<void> | undefined;
  const kick = () => {
    if (!busy) {
      wake();
      return;
    }
    pending = true;
    const connected = connection;
    if (stopped || instant || !connected?.ready) return;
    instant = drainInstant(
      s,
      original,
      output(s, original, connected.call, connected.dmChannel),
      execute,
      blockers() ?? [],
      () => !stopped && connection === connected,
      network === "discord" ? connected : undefined,
    )
      .catch(() => undefined)
      .finally(() => {
        instant = undefined;
      });
  };
  let retryAt = 0;
  const statuses: LiveStatuses = new Map();
  let commandDigest = "";
  let application = original.bot;
  const syncCommands = async (call: ReturnType<typeof api>, connected: () => boolean) => {
    const configs = await execute(chatCommands);
    const commands = [umbrella, ...configs.filter((c) => c.enabled)].slice(0, 100);
    const app =
      network === "discord"
        ? record(await call("oauth2/applications/@me").catch(() => undefined))
        : {};
    application = snowflake(app["id"]) || original.bot;
    const userInstall = !!record(app["integration_types_config"])["1"];
    const payload =
      network === "telegram"
        ? commands.map((c) => ({
            command: telegramCommandName(c.name),
            description: c.description,
          }))
        : commands.map((c) => ({
            name: c.name,
            description: c.description,
            integration_types: userInstall ? [0, 1] : [0],
            contexts: userInstall ? [0, 1, 2] : [0, 1],
            ...(c.kind === "prompt"
              ? {
                  options: [
                    { type: 3, name: "args", description: "Optional arguments", required: false },
                  ],
                }
              : {}),
          }));
    const digest = createHash("sha256")
      .update(JSON.stringify([application, payload]))
      .digest("hex");
    if (!connected() || digest === commandDigest) return;
    if (network === "telegram") await call("setMyCommands", { commands: payload });
    else await call("applications/" + application + "/commands", payload, "PUT");
    commandDigest = digest;
  };

  const disconnect = () => {
    connection?.abort.abort();
    connection = undefined;
    statuses.clear();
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
        const connected = () => !stopped && connection === c;
        const failed = () => {
          c.failed = true;
        };
        const client = output(s, p, call, dm.resolve);
        const handleControl: ControlHandler = (channel, control, guild, channelType) =>
          enqueueControl(async () => {
            if (!connected() || !chatPairing(s, p)) return;
            if (network === "discord") {
              const id = channel.slice(1);
              if (!guild) {
                if (id !== (await dm.resolve().catch(() => null))) return;
              } else {
                const kind =
                  s.thread(id) || (channelType !== undefined && channelType !== 0)
                    ? "non-text"
                    : await inspectDiscordChannel(call, id, guild);
                if (kind !== "text") {
                  if (control && connected() && chatPairing(s, p))
                    await client.sendOwnerDm(
                      kind === "error" ? configureChannelFailure : chatThreadRefusal,
                    );
                  return;
                }
              }
            }
            if (!connected() || !chatPairing(s, p)) return;
            const message = control
              ? await executeChatControl(s, p, channel, control, execute, undefined, connected)
              : await unboundChannelHint(
                  s,
                  p,
                  channel,
                  execute,
                  network === "telegram" ? "@" + me.username : undefined,
                );
            if (connected() && chatPairing(s, p)) await client.sendOwnerDm(message);
          });
        if (network === "telegram") {
          c.ready = true;
          void syncCommands(call, connected).catch(() => undefined);
          void poll(s, p, me.username, call, abort.signal, kick, handleControl).then(
            failed,
            failed,
          );
        } else
          gateway(
            p,
            abort.signal,
            (ready) => {
              c.ready = ready;
              if (ready) kick();
              if (ready && p.friend === undefined)
                void syncCommands(call, connected).catch(() => undefined);
            },
            (msg) => {
              if (!connected()) return;
              const accepted = receiveDiscord(s, p, msg, dm.verified(), handleControl);
              if (typeof accepted === "function") void accepted().catch(() => undefined);
              else if (accepted) kick();
            },
            failed,
            (d) => {
              if (p.friend === undefined)
                void discordInteraction(
                  s,
                  p,
                  call,
                  execute,
                  d,
                  blockers() ?? [],
                  connected,
                  application,
                  dm.resolve,
                  enqueueControl,
                ).catch(() => undefined);
            },
          );
      }
      if (connection.failed) throw new Error("Connection ended");
      if (!connection.ready || !s.paired(p)) return;
      if (Date.now() - p.heartbeat > 5000) markActive(s, p);
      const client = output(s, p, connection.call, connection.dmChannel);
      await drain(
        s,
        p,
        client,
        execute,
        network === "discord" ? connection : undefined,
        statuses,
        blockers() ?? [],
      );
      if (!stopped && nextChatMessage(s, p)) pending = true;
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
        .finally(async () => {
          await instant;
          busy = false;
          if (pending) {
            pending = false;
            wake();
          }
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
