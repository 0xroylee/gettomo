import { routePlugin } from "./plugin-dm.ts";
import { activityToken } from "./activity-control.ts";
import {
  claimControlStamp,
  parseActivityControl,
  ingressControl,
  parseChatControl,
  type ChatControl,
} from "./control.ts";
import { isPairingCodeDmText, isStandaloneDiscordDm } from "./pairing-code.ts";
import type { ThreadContextMessage } from "@gettomo/core";
import { enqueue } from "./bridge.ts";
import { chatAccess, chatPairing } from "./chat-access.ts";
import {
  readableThread,
  readableBinding,
  type Binding,
  type DiscordReplyRoute,
  type DiscordThread,
  type Message,
  type Pairing,
  type Store,
} from "./state.ts";
import {
  inspectDiscordChannel,
  inspectDiscordThread,
  type api,
  record,
  numeric,
  snowflake,
  type Data,
} from "./bot-api.ts";
import {
  parseStopCustomId,
  sanitizeThreadContext,
  scanDiscordMention,
  scanTelegramMention,
  STOP_ACTION_ID,
  telegramCodeRanges,
} from "./turn-ux.ts";

export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function replyRoot(s: Store, p: Pairing, channel: string, stamp: string) {
  return s.db
    .query<{ root: string }, [string, string, string, string, string, string]>(
      "SELECT root FROM messages WHERE pairing=? AND channel=? AND stamp=? UNION SELECT root FROM replies WHERE pairing=? AND channel=? AND stamp=?",
    )
    .get(p.id, channel, stamp, p.id, channel, stamp)?.root;
}

function isStoppedChain(s: Store, p: Pairing, channel: string, root: string): boolean {
  const last = s.db
    .query<Message, [string, string, string]>(
      "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
    )
    .get(p.id, channel, root);
  return !!last && (last.state === "stopped" || s.turn(last.id)?.stop_requested === 1);
}

function isContinuableChain(s: Store, p: Pairing, channel: string, root: string): boolean {
  const last = s.db
    .query<Message, [string, string, string]>(
      "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
    )
    .get(p.id, channel, root);
  if (!last || last.state === "stopped" || s.turn(last.id)?.stop_requested === 1) return false;
  if (!["queued", "waiting", "attention", "done"].includes(last.state)) return false;
  return s.network === "discord"
    ? s.discordRoute(p, last).state === "active"
    : !!chatAccess(s, p, channel, last.revision);
}

export type ContextWriter = (key: string, entries: readonly ThreadContextMessage[]) => void;

export type ControlHandler = (
  channel: string,
  control: ChatControl | null,
  guild?: string,
  channelType?: unknown,
  activity?: { thread: boolean },
) => Promise<void>;

export function receiveTelegram(
  s: Store,
  p: Pairing,
  username: string,
  msg: Data,
  handle: ControlHandler,
  rememberContext?: ContextWriter,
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
  const dm = channel.startsWith("D");
  const stamp = numeric(msg["message_id"]);
  if (!stamp) return;
  const input = text.trim();
  const codeRanges = telegramCodeRanges(text, msg["entities"]);
  const leadingOffset = text.length - text.trimStart().length;
  const leadingInCode = codeRanges.some(
    ([start, end]) => start <= leadingOffset && leadingOffset < end,
  );
  const leadingMention = !leadingInCode
    ? new RegExp("^@" + escapeRegExp(username) + "(?:\\s+|$)", "i").exec(input)
    : null;
  const scanned = dm ? null : scanTelegramMention(text, username, msg["entities"]);
  const addressed = dm ? !!leadingMention : scanned!.addressed;
  const controlAddressed = !!leadingMention;
  const normalizeSlash = (raw: string) => {
    const trimmed = raw.trim();
    const suffix = /^(\/[a-z0-9_-]+)@(\w+)(?=\s|$)/i.exec(trimmed);
    if (!suffix) return { ok: true as const, value: trimmed };
    if (suffix[2]!.toLowerCase() !== username.toLowerCase())
      return { ok: false as const, value: "" };
    return { ok: true as const, value: suffix[1]! + trimmed.slice(suffix[0].length) };
  };
  const normalizedPrompt = normalizeSlash(
    dm ? (leadingMention ? input.slice(leadingMention[0].length) : input) : scanned!.prompt,
  );
  if (!normalizedPrompt.ok) return;
  const prompt = normalizedPrompt.value;
  const reply = msg["reply_to_message"];
  const normalizedControl = normalizeSlash(
    leadingMention ? input.slice(leadingMention[0].length) : input,
  );
  if (!normalizedControl.ok) return;
  if (dm && !leadingInCode && !msg["is_topic_message"]) {
    const parent = reply === undefined ? undefined : numeric(record(reply)["message_id"]);
    if (
      (reply === undefined || parent) &&
      routePlugin(s, p, channel, stamp, normalizedControl.value, parent)
    )
      return;
  }
  const activity = !leadingInCode && parseActivityControl(normalizedControl.value);
  if (activity)
    return chatPairing(s, p) && claimControlStamp(s, p, channel, stamp)
      ? () =>
          handle(channel, activity, undefined, undefined, {
            thread: reply !== undefined || !!msg["is_topic_message"],
          })
      : undefined;
  if (reply === undefined) {
    const control = ingressControl(
      s,
      p,
      channel,
      stamp,
      normalizedControl.value,
      addressed,
      (action) => handle(channel, action),
      controlAddressed,
    );
    if (control) return control;
    return enqueue(s, p, channel, stamp, stamp, prompt, addressed || prompt.startsWith("/"));
  }
  const replyObj = record(reply);
  const replyStamp = numeric(replyObj["message_id"]);
  const tracked = replyStamp ? replyRoot(s, p, channel, replyStamp) : undefined;
  if (tracked) {
    if (!dm && isStoppedChain(s, p, channel, tracked)) {
      const last = s.db
        .query<Message, [string, string, string]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
        )
        .get(p.id, channel, tracked);
      if (!addressed || !last || !chatAccess(s, p, channel, last.revision)) return;
      return enqueue(s, p, channel, stamp, stamp, prompt, true, undefined, undefined, true);
    }
    return enqueue(s, p, channel, stamp, tracked, prompt, addressed || prompt.startsWith("/"));
  }
  if (dm || !addressed) return;
  if (rememberContext && replyStamp && replyObj["forum_topic_created"] === undefined) {
    const replyFrom = record(replyObj["from"]);
    const replyUser = numeric(replyFrom["id"]);
    const replyText =
      typeof replyObj["text"] === "string"
        ? replyObj["text"]
        : typeof replyObj["caption"] === "string"
          ? replyObj["caption"]
          : "";
    if (
      replyUser &&
      replyUser !== p.bot &&
      !replyFrom["is_bot"] &&
      !replyFrom["bot"] &&
      !replyObj["sender_chat"] &&
      replyText.trim()
    ) {
      const botPattern = new RegExp("(?<![\\w@/])@" + escapeRegExp(username) + "(?!\\w)", "gi");
      rememberContext(
        channel + ":" + stamp,
        sanitizeThreadContext(
          [
            {
              author: replyUser === p.owner ? "owner" : "participant:" + replyUser,
              ts: replyStamp,
              text: replyText,
            },
          ],
          botPattern,
        ),
      );
    }
  }
  return enqueue(s, p, channel, stamp, stamp, prompt, true, undefined, undefined, true);
}

function captureDiscordReplyContext(
  msg: Data,
  replyId: string,
  channelId: string,
  guild: string,
  stamp: string,
  owner: string,
  bot: string,
  rememberContext?: ContextWriter,
) {
  if (!rememberContext || msg["referenced_message"] == null) return;
  const posted = record(msg["referenced_message"]);
  const refAuthor = record(posted["author"]);
  const refUser = snowflake(refAuthor["id"]);
  const content = posted["content"];
  if (
    posted["id"] !== replyId ||
    posted["channel_id"] !== channelId ||
    (posted["guild_id"] !== undefined && posted["guild_id"] !== guild) ||
    posted["webhook_id"] ||
    posted["application_id"] ||
    !refUser ||
    refUser === bot ||
    refAuthor["bot"] ||
    refAuthor["is_bot"] ||
    refAuthor["system"] ||
    typeof content !== "string" ||
    !content.trim()
  )
    return;
  rememberContext(
    "C" + channelId + ":" + stamp,
    sanitizeThreadContext(
      [
        {
          author: refUser === owner ? "owner" : "participant:" + refUser,
          ts: replyId,
          text: content,
        },
      ],
      new RegExp("<@!?" + escapeRegExp(bot) + ">", "g"),
    ),
  );
}

export function receiveDiscord(
  s: Store,
  p: Pairing,
  msg: Data,
  verifiedDM: string | undefined,
  handle: ControlHandler,
  call?: ReturnType<typeof api>,
  kick?: () => void,
  rememberContext?: ContextWriter,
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
  const mentions = msg["mentions"];
  const hasBotMention =
    Array.isArray(mentions) && mentions.some((m) => snowflake(record(m)["id"]) === p.bot);
  let addressed = false;
  let controlAddressed = false;
  let prompt = input;
  let controlPrompt = input;
  if (!guild) {
    const leading = /^<@!?([1-9]\d{0,19})>(?:\s+|$)/.exec(input);
    if (leading && leading[1] !== p.bot) return;
    if (leading && !hasBotMention) return;
    addressed = !!leading && hasBotMention;
    controlAddressed = addressed;
    prompt = addressed ? input.slice(leading![0].length) : input;
    controlPrompt = prompt;
  } else {
    const scanned = scanDiscordMention(content, p.bot);
    if (scanned.addressed && !hasBotMention) return;
    addressed = scanned.addressed && hasBotMention;
    prompt = addressed ? scanned.prompt : input;
    const leading = hasBotMention
      ? new RegExp("^<@!?" + escapeRegExp(p.bot) + ">(?:\\s+|$)").exec(input)
      : null;
    controlAddressed = !!leading;
    controlPrompt = leading ? input.slice(leading[0].length) : input;
  }
  const activity = parseActivityControl(controlPrompt, p.bot);
  if (activity) {
    if (!chatPairing(s, p)) return;
    const channel = (guild ? "C" : "D") + id;
    return claimControlStamp(s, p, channel, stamp)
      ? () =>
          handle(channel, activity, guild, undefined, {
            thread: !!msg["message_reference"] || msg["type"] === 19 || !!s.thread(id),
          })
      : undefined;
  }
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

  if (!guild && routePlugin(s, p, channel, stamp, controlPrompt, reply)) return;
  const activeHumanThread =
    guild && p.friend === undefined
      ? s.db
          .query<Message, [string, string, string]>(
            "SELECT * FROM messages WHERE pairing=? AND discord_chat=? AND discord_guild=? ORDER BY id DESC LIMIT 1",
          )
          .get(p.id, id, guild)
      : null;
  if (activeHumanThread) {
    const parentChannel = activeHumanThread.channel;
    const continuable = isContinuableChain(s, p, parentChannel, activeHumanThread.root);
    if (!continuable) {
      if (!addressed || !chatAccess(s, p, parentChannel)) return;
      if (reply) {
        const route = discordReplyRoot(
          s,
          p,
          channel,
          guild,
          reply,
          msg["referenced_message"],
          undefined,
          parentChannel,
        );
        if (route) {
          if (
            !isStoppedChain(s, p, parentChannel, route.root) ||
            !chatAccess(s, p, parentChannel, activeHumanThread.revision)
          )
            return;
        } else {
          const hadReplyEvidence =
            !!s.reply(p, channel, reply) ||
            !!s.replyOrigin(reply) ||
            !!s.db
              .query("SELECT 1 FROM messages WHERE pairing=? AND channel=? AND stamp=?")
              .get(p.id, parentChannel, reply);
          if (hadReplyEvidence) return;
          captureDiscordReplyContext(msg, reply, id, guild, stamp, p.owner, p.bot, rememberContext);
        }
      }
      return enqueue(
        s,
        p,
        parentChannel,
        stamp,
        stamp,
        prompt,
        true,
        { guild, thread: false, chat: id },
        undefined,
        true,
      );
    }
    if (reply) {
      const route = discordReplyRoot(
        s,
        p,
        channel,
        guild,
        reply,
        msg["referenced_message"],
        undefined,
        parentChannel,
      );
      if (route) {
        if (route.root !== activeHumanThread.root) return;
        return enqueue(s, p, parentChannel, stamp, activeHumanThread.root, prompt, addressed, {
          guild,
          thread: false,
          chat: id,
          reference: { stamp: reply, via: route.via },
        });
      }
      if (!addressed) return;
      const hadReplyEvidence =
        !!s.reply(p, channel, reply) ||
        !!s.replyOrigin(reply) ||
        !!s.db
          .query("SELECT 1 FROM messages WHERE pairing=? AND channel=? AND stamp=?")
          .get(p.id, parentChannel, reply);
      if (hadReplyEvidence) return;
      captureDiscordReplyContext(msg, reply, id, guild, stamp, p.owner, p.bot, rememberContext);
      return enqueue(
        s,
        p,
        parentChannel,
        stamp,
        stamp,
        prompt,
        true,
        { guild, thread: false, chat: id },
        undefined,
        true,
      );
    }
    return enqueue(s, p, parentChannel, stamp, activeHumanThread.root, prompt, addressed, {
      guild,
      thread: false,
      chat: id,
    });
  }

  const thread = guild ? s.thread(id) : null;
  if (thread) {
    if (
      !readableThread(thread) ||
      thread.pairing !== p.id ||
      thread.guild !== guild ||
      thread.state !== "ready"
    )
      return;
    if (isStoppedChain(s, p, thread.channel, thread.root)) {
      if (!addressed || p.friend !== undefined) return;
      if (reply)
        captureDiscordReplyContext(msg, reply, id, guild, stamp, p.owner, p.bot, rememberContext);
      return enqueue(
        s,
        p,
        thread.channel,
        stamp,
        stamp,
        prompt,
        true,
        { guild, thread: false, chat: id },
        undefined,
        true,
      );
    }
    const route = reply
      ? discordReplyRoot(s, p, channel, guild, reply, msg["referenced_message"], thread)
      : undefined;
    if ((reply && !route) || (route ? route.root !== thread.root : !addressed)) return;
    const reference = route ? { stamp: reply, via: route.via } : undefined;
    return enqueue(s, p, thread.channel, stamp, thread.root, prompt, addressed, {
      guild,
      thread: true,
      reference,
    });
  }

  const directBinding = guild ? s.binding(channel) : null;
  if (guild && !directBinding) {
    const parsedControl =
      !reply && msg["message_reference"] === undefined && p.friend === undefined
        ? parseChatControl(controlPrompt, {
            dm: false,
            addressed: controlAddressed,
            network: "discord",
          })
        : null;
    const hasReadableBinding =
      !parsedControl &&
      addressed &&
      p.friend === undefined &&
      !!call &&
      s.db
        .query<Binding, []>("SELECT * FROM bindings")
        .all()
        .some((row) => readableBinding(row, "discord"));
    if (hasReadableBinding) {
      return async () => {
        if (!s.paired(p)) return;
        const threadCheck = await inspectDiscordThread(call!, id, guild);
        if (threadCheck.state === "thread") {
          const parentChannel = "C" + threadCheck.parentId;
          const parentBinding = s.binding(parentChannel);
          if (parentBinding && readableBinding(parentBinding, "discord")) {
            if ((await inspectDiscordChannel(call!, threadCheck.parentId, guild)) !== "text")
              return;
            if (reply)
              captureDiscordReplyContext(
                msg,
                reply,
                id,
                guild,
                stamp,
                p.owner,
                p.bot,
                rememberContext,
              );
            const queued = enqueue(
              s,
              p,
              parentChannel,
              stamp,
              stamp,
              prompt,
              true,
              { guild, thread: false, chat: id },
              undefined,
              true,
            );
            if (queued) kick?.();
            return;
          }
        }
        if (
          threadCheck.state === "non-thread" &&
          !reply &&
          msg["message_reference"] === undefined
        ) {
          const control = ingressControl(
            s,
            p,
            channel,
            stamp,
            controlPrompt,
            addressed,
            (action) => handle(channel, action, guild || undefined, record(msg["channel"])["type"]),
            controlAddressed,
          );
          if (control) await control();
        }
      };
    }
  }

  if (!reply && msg["message_reference"] === undefined) {
    const control = ingressControl(
      s,
      p,
      channel,
      stamp,
      controlPrompt,
      addressed,
      (action) => handle(channel, action, guild || undefined, record(msg["channel"])["type"]),
      controlAddressed,
    );
    if (control) return control;
  }
  const route = reply
    ? discordReplyRoot(s, p, channel, guild, reply, msg["referenced_message"])
    : undefined;
  if (reply && !route) {
    if (!guild || !addressed || p.friend !== undefined) return;
    const hadReplyEvidence =
      !!s.reply(p, channel, reply) ||
      !!s.replyOrigin(reply) ||
      !!s.db
        .query("SELECT 1 FROM messages WHERE pairing=? AND channel=? AND stamp=?")
        .get(p.id, channel, reply);
    if (hadReplyEvidence) return;
    captureDiscordReplyContext(msg, reply, id, guild, stamp, p.owner, p.bot, rememberContext);
    return enqueue(
      s,
      p,
      channel,
      stamp,
      stamp,
      prompt,
      true,
      { guild, thread: false },
      undefined,
      true,
    );
  }
  if (route && guild && isStoppedChain(s, p, channel, route.root)) {
    const last = s.db
      .query<Message, [string, string, string]>(
        "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
      )
      .get(p.id, channel, route.root);
    if (!addressed || !last || !chatAccess(s, p, channel, last.revision)) return;
    return enqueue(
      s,
      p,
      channel,
      stamp,
      stamp,
      prompt,
      true,
      { guild, thread: false },
      undefined,
      true,
    );
  }
  const reference = route ? { stamp: reply, via: route.via } : undefined;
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
  parentChannel?: string,
): DiscordReplyRoute | undefined {
  const messageChannel = parentChannel ?? thread?.channel ?? channel;
  const inbound = (id: string) => {
    const row = s.db
      .query<Message, [string, string, string]>(
        "SELECT * FROM messages WHERE pairing=? AND channel=? AND stamp=?",
      )
      .get(p.id, messageChannel, id);
    if (!row || !s.readableMessage(p, row)) return undefined;
    if (thread && (row.root !== thread.root || row.discord_thread !== 1)) return undefined;
    if (parentChannel && row.discord_chat !== channel.slice(1)) return undefined;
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

export function receiveTelegramCallback(
  s: Store,
  p: Pairing,
  cb: Data,
): { callbackId: string; stopped: boolean; toast?: string | undefined } {
  const callbackId = typeof cb["id"] === "string" ? cb["id"] : "";
  const from = record(cb["from"]);
  const clicker = numeric(from["id"]);
  if (!clicker || from["is_bot"] || from["bot"]) return { callbackId, stopped: false };
  if (clicker !== p.owner)
    return {
      callbackId,
      stopped: false,
      toast: "Only the paired owner can stop GetTomo tasks.",
    };
  const data = cb["data"];
  if (typeof data !== "string" || !data.startsWith(STOP_ACTION_ID + ":"))
    return { callbackId, stopped: false };
  const messageId = parseStopCustomId(data);
  const message = record(cb["message"]);
  const chat = record(message["chat"]);
  const chatId = chat["id"];
  const cardStamp = numeric(message["message_id"]);
  const msgDate = message["date"];
  if (
    messageId === null ||
    !cardStamp ||
    typeof msgDate !== "number" ||
    msgDate < 0 ||
    (chat["type"] !== "group" && chat["type"] !== "supergroup") ||
    typeof chatId !== "number" ||
    !Number.isSafeInteger(chatId) ||
    chatId >= 0 ||
    !chatPairing(s, p)
  )
    return { callbackId, stopped: false, toast: "Turn already settled." };
  if (msgDate > 0) {
    const msgFrom = record(message["from"]);
    if (numeric(msgFrom["id"]) !== p.bot || msgFrom["is_bot"] !== true)
      return { callbackId, stopped: false };
  }
  const channel = "C" + chatId;
  const row = s.db
    .query<Message, [number, string, string]>(
      "SELECT * FROM messages WHERE id=? AND pairing=? AND channel=?",
    )
    .get(messageId, p.id, channel);
  const stopped =
    !!row &&
    (row.command === null || row.command === "channel-override") &&
    ["queued", "waiting", "attention"].includes(row.state) &&
    !!chatAccess(s, p, channel, row.revision) &&
    s.requestStop(p.id, channel, row, cardStamp, p.bot, channel);
  return {
    callbackId,
    stopped,
    toast: stopped ? "Stopping turn…" : "Turn already settled.",
  };
}

export async function poll(
  s: Store,
  p: Pairing,
  username: string,
  call: ReturnType<typeof api>,
  signal: AbortSignal,
  wake: () => void,
  handle: ControlHandler,
  rememberContext?: ContextWriter,
  activityClick?: (callback: Data) => Promise<void>,
) {
  let offset =
    s.db.query<{ offset: number }, [string]>("SELECT offset FROM polling WHERE bot=?").get(p.bot)
      ?.offset ?? 0;
  while (!signal.aborted) {
    const results = await call("getUpdates", {
      offset,
      timeout: 15,
      allowed_updates: ["message", "callback_query"],
    });
    if (signal.aborted || s.current()?.id !== p.id) return;
    if (!Array.isArray(results)) throw new Error("Invalid updates");
    for (const item of results) {
      const update = record(item),
        id = update["update_id"];
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < offset) continue;
      if (update["callback_query"] !== undefined) {
        const cb = record(update["callback_query"]);
        if (activityClick && typeof cb["data"] === "string" && activityToken.test(cb["data"])) {
          s.db
            .transaction(() => {
              s.db.run("INSERT OR REPLACE INTO polling VALUES(?,?)", [p.bot, id + 1]);
            })
            .immediate();
          offset = id + 1;
          await activityClick(cb).catch(() => undefined);
          continue;
        }
        const outcome = s.db
          .transaction(() => {
            const handled = receiveTelegramCallback(s, p, record(update["callback_query"]));
            s.db.run("INSERT OR REPLACE INTO polling VALUES(?,?)", [p.bot, id + 1]);
            return handled;
          })
          .immediate();
        if (outcome.callbackId) {
          await call("answerCallbackQuery", {
            callback_query_id: outcome.callbackId,
            ...(outcome.toast ? { text: outcome.toast } : {}),
          }).catch(() => undefined);
        }
        if (outcome.stopped) wake();
        offset = id + 1;
        continue;
      }
      const queued = s.db
        .transaction(() => {
          const accepted = receiveTelegram(
            s,
            p,
            username,
            record(update["message"]),
            handle,
            rememberContext,
          );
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
