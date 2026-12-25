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
  type ThreadContextMessage,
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
import type { DiscordDelivery, SlackIdentity } from "./socket.ts";

import {
  identify,
  inspectDiscordChannel,
  inspectDiscordThread,
  api,
  record,
  numeric,
  snowflake,
  type Data,
  BotRequestError,
  DiscordDMUnavailable,
  discordDMRetryMs,
} from "./bot-api.ts";
import type { Binding, DiscordThread, Message } from "./state.ts";
import {
  parseStopCustomId,
  sanitizeThreadContext,
  scanDiscordMention,
  scanTelegramMention,
  STOP_ACTION_ID,
  stopCustomId,
  telegramCodeRanges,
} from "./turn-ux.ts";
type Bot = Exclude<Network, "slack">;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

type ContextWriter = (key: string, entries: readonly ThreadContextMessage[]) => void;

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
  if (reply === undefined) {
    const normalizedControl = normalizeSlash(
      leadingMention ? input.slice(leadingMention[0].length) : input,
    );
    if (!normalizedControl.ok) return;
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

function receiveDiscord(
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

function receiveTelegramCallback(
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

async function poll(
  s: Store,
  p: Pairing,
  username: string,
  call: ReturnType<typeof api>,
  signal: AbortSignal,
  wake: () => void,
  handle: ControlHandler,
  rememberContext?: ContextWriter,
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

const discordStopComponents = (stopMessageId?: number | null) =>
  typeof stopMessageId === "number"
    ? [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 4,
              label: "Stop",
              custom_id: stopCustomId(stopMessageId),
            },
          ],
        },
      ]
    : [];

const telegramStopMarkup = (stopMessageId?: number | null) => ({
  inline_keyboard:
    typeof stopMessageId === "number"
      ? [[{ text: "Stop", callback_data: stopCustomId(stopMessageId), style: "danger" }]]
      : [],
});

function output(
  s: Store,
  p: Pairing,
  call: ReturnType<typeof api>,
  dmChannel: () => Promise<string>,
  getApplication: () => string = () => p.bot,
  takeContext?: (key: string) => readonly ThreadContextMessage[] | undefined,
) {
  const tg = s.network === "telegram";
  async function post(
    channel: string,
    text: string,
    authorized: () => boolean,
    root?: string,
    discordDelivery?: DiscordDelivery,
    formatted = false,
    _identity?: SlackIdentity,
    stopMessageId?: number | null,
  ) {
    const chat = channel.slice(1);
    const chunks = formatted ? [text] : splitChat(formatChat(text, s.network), tg ? 2000 : 1900);
    const attachStop = typeof stopMessageId === "number" && channel.startsWith("C");
    let posted;
    for (const [i, part] of chunks.entries()) {
      if (i && !tg && channel.startsWith("C")) await sleep(1100);
      if (!authorized()) return posted;
      if (!tg && channel.startsWith("D") && (chat !== (await dmChannel()) || !authorized()))
        return posted;
      if (discordDelivery) {
        let verified: boolean;
        try {
          verified = await discordDelivery.verify();
        } catch (error) {
          if (posted) return posted;
          throw error;
        }
        if (!verified || !authorized()) return posted;
      }
      const response = record(
        tg
          ? await call("sendMessage", {
              chat_id: chat,
              text: part,
              link_preview_options: { is_disabled: true },
              ...(root ? { reply_parameters: { message_id: Number(root) } } : {}),
              ...(i === 0 && attachStop ? { reply_markup: telegramStopMarkup(stopMessageId) } : {}),
            })
          : await call("channels/" + chat + "/messages", {
              content: part,
              allowed_mentions: { parse: [], replied_user: false },
              flags: 4,
              ...(root ? { message_reference: { message_id: root } } : {}),
              ...(i === 0 && attachStop
                ? { components: discordStopComponents(stopMessageId) }
                : {}),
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
      posted ??= { channel, stamp, app: tg ? p.bot : getApplication() };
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
      stopMessageId?: number | null,
    ) => {
      const chat = channel.slice(1);
      const dm = channel.startsWith("D");
      if ((!dm && !channel.startsWith("C")) || !authorized()) return false;
      if (!tg && dm && (chat !== (await dmChannel()) || !authorized())) return false;
      try {
        const content = formatted ? text : formatChat(text, s.network);
        if (tg)
          await call("editMessageText", {
            chat_id: chat,
            message_id: Number(stamp),
            text: content,
            link_preview_options: { is_disabled: true },
            ...(!dm ? { reply_markup: telegramStopMarkup(stopMessageId) } : {}),
          });
        else
          await call(
            "channels/" + chat + "/messages/" + stamp,
            {
              content,
              flags: 4,
              allowed_mentions: { parse: [], replied_user: false },
              ...(!dm ? { components: discordStopComponents(stopMessageId) } : {}),
            },
            "PATCH",
          );
        return true;
      } catch (error) {
        if (
          tg &&
          error instanceof BotRequestError &&
          error.status === 400 &&
          !!error.description?.includes("message is not modified")
        )
          return true;
        if (dm) return false;
        if (
          error instanceof BotRequestError &&
          (error.status === 400 || error.status === 403 || error.status === 404)
        )
          return false;
        throw error;
      }
    },
    react: async (
      channel: string,
      stamp: string,
      add: string | null,
      remove: string | null,
      authorized: () => boolean,
    ) => {
      if (!channel.startsWith("C") || !authorized()) return;
      const chat = channel.slice(1);
      if (tg) {
        if (!/^[1-9]\d{0,19}$/.test(stamp)) return;
        await call("setMessageReaction", {
          chat_id: chat,
          message_id: Number(stamp),
          reaction: add ? [{ type: "emoji", emoji: add }] : [],
        }).catch(() => undefined);
        return;
      }
      if (!snowflake(chat) || !snowflake(stamp)) return;
      let removed = false;
      if (remove && remove !== add) {
        await call(
          "channels/" +
            chat +
            "/messages/" +
            stamp +
            "/reactions/" +
            encodeURIComponent(remove) +
            "/@me",
          undefined,
          "DELETE",
        ).catch(() => undefined);
        removed = true;
      }
      if (!add || !authorized()) return;
      if (removed) await sleep(275);
      if (!authorized()) return;
      await call(
        "channels/" +
          chat +
          "/messages/" +
          stamp +
          "/reactions/" +
          encodeURIComponent(add) +
          "/@me",
        undefined,
        "PUT",
      ).catch(() => undefined);
    },
    threadReplies: async (
      channel: string,
      _root: string,
      beforeStamp: string,
      owner: string,
      bot: string,
    ): Promise<readonly ThreadContextMessage[]> => {
      const cached = takeContext?.(channel + ":" + beforeStamp) ?? [];
      if (tg || !channel.startsWith("C")) return cached;
      const chatId = channel.slice(1);
      if (
        !snowflake(chatId) ||
        !snowflake(beforeStamp) ||
        !s.db
          .query("SELECT 1 FROM messages WHERE pairing=? AND discord_chat=? AND stamp=?")
          .get(p.id, chatId, beforeStamp)
      )
        return cached;
      const fetched = await within(
        call("channels/" + chatId + "/messages?before=" + beforeStamp + "&limit=50").catch(
          () => null,
        ),
        8000,
      );
      if (!Array.isArray(fetched)) return cached;
      const byStamp = new Map(cached.map((entry) => [entry.ts, entry]));
      const beforeId = BigInt(beforeStamp);
      for (const raw of fetched) {
        const outer = record(raw);
        const item = outer["type"] === 21 ? record(outer["referenced_message"]) : outer;
        const msgId = snowflake(item["id"]);
        const itemAuthor = record(item["author"]);
        const authorId = snowflake(itemAuthor["id"]);
        const content = item["content"];
        if (
          !msgId ||
          BigInt(msgId) >= beforeId ||
          (item["type"] !== 0 && item["type"] !== 19) ||
          !authorId ||
          authorId === bot ||
          itemAuthor["bot"] ||
          itemAuthor["is_bot"] ||
          itemAuthor["system"] ||
          item["webhook_id"] ||
          item["application_id"] ||
          typeof content !== "string"
        )
          continue;
        byStamp.set(msgId, {
          author: authorId === owner ? "owner" : "participant:" + authorId,
          ts: msgId,
          text: content,
        });
      }
      const ordered = [...byStamp.values()].toSorted((a, b) => {
        const diff = BigInt(a.ts) - BigInt(b.ts);
        return diff === 0n ? 0 : diff < 0n ? -1 : 1;
      });
      return sanitizeThreadContext(ordered, new RegExp("<@!?" + escapeRegExp(bot) + ">", "g"));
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
  kick?: () => void,
) {
  if (!connected() || !chatPairing(s, p)) return;
  const id = snowflake(d["id"]);
  const token = d["token"];
  if (!id || typeof token !== "string" || !/^[\w.-]+$/.test(token)) return;
  const callback = (type: number, data?: Data) =>
    call("interactions/" + id + "/" + token + "/callback", data ? { type, data } : { type });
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
  if (d["type"] === 3) {
    const data = record(d["data"]);
    const customId = data["custom_id"];
    if (
      data["component_type"] !== 2 ||
      typeof customId !== "string" ||
      !customId.startsWith(STOP_ACTION_ID + ":")
    )
      return;
    if (snowflake(user["id"]) !== p.owner || user["bot"] === true || user["system"] === true)
      return reply("Only the paired owner can stop GetTomo tasks.");
    const metadata = record(d["channel"]);
    const chat = snowflake(d["channel_id"] ?? metadata["id"]);
    const guild = snowflake(d["guild_id"]);
    const msg = record(d["message"]);
    const msgAuthor = record(msg["author"]);
    const cardStamp = snowflake(msg["id"]);
    const messageId = parseStopCustomId(customId);
    if (
      !guild ||
      !chat ||
      !cardStamp ||
      messageId === null ||
      snowflake(msgAuthor["id"]) !== p.bot ||
      msgAuthor["bot"] !== true ||
      (d["application_id"] !== undefined && snowflake(d["application_id"]) !== app)
    )
      return;
    const stopped = s.db
      .transaction(() => {
        const row = s.db
          .query<Message, [number, string]>("SELECT * FROM messages WHERE id=? AND pairing=?")
          .get(messageId, p.id);
        if (
          !row ||
          (row.command !== null && row.command !== "channel-override") ||
          !["queued", "waiting", "attention"].includes(row.state) ||
          !chatAccess(s, p, row.channel, row.revision) ||
          s.discordRoute(p, row).state !== "active"
        )
          return false;
        return s.requestStop(p.id, row.channel, row, cardStamp, app, "C" + chat);
      })
      .immediate();
    await callback(6);
    if (stopped) kick?.();
    return;
  }
  if (p.friend !== undefined) return;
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
  let retryAt = 0;
  const statuses: LiveStatuses = new Map();
  const pendingContext = new Map<string, readonly ThreadContextMessage[]>();
  const rememberContext: ContextWriter = (key, entries) => {
    if (!entries.length) return;
    if (pendingContext.size >= 128) {
      const oldest = pendingContext.keys().next().value;
      if (oldest !== undefined) pendingContext.delete(oldest);
    }
    pendingContext.set(key, entries);
  };
  const takeContext = (key: string) => {
    const entries = pendingContext.get(key);
    pendingContext.delete(key);
    return entries;
  };
  let commandDigest = "";
  let application = original.bot;
  const enqueueIngress = makeControlQueue();
  const makeClient = (p: Pairing, call: ReturnType<typeof api>, dmChannel: () => Promise<string>) =>
    output(s, p, call, dmChannel, () => application, takeContext);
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
      makeClient(original, connected.call, connected.dmChannel),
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
  const syncApplication = async (call: ReturnType<typeof api>) => {
    const app =
      network === "discord"
        ? record(await call("oauth2/applications/@me").catch(() => undefined))
        : {};
    application = snowflake(app["id"]) || original.bot;
    return app;
  };
  const syncCommands = async (
    call: ReturnType<typeof api>,
    connected: () => boolean,
    initialApp?: Data,
  ) => {
    const configs = await execute(chatCommands);
    const commands = [umbrella, ...configs.filter((c) => c.enabled)].slice(0, 100);
    const app = initialApp ?? (await syncApplication(call));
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
    pendingContext.clear();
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
        const initialApp = network === "discord" ? await syncApplication(call) : {};
        if (stopped || !s.paired(p)) return;
        const connected = () => !stopped && connection === c;
        const failed = () => {
          c.failed = true;
        };
        const client = makeClient(p, call, dm.resolve);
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
          void poll(
            s,
            p,
            me.username,
            call,
            abort.signal,
            kick,
            handleControl,
            rememberContext,
          ).then(failed, failed);
        } else
          gateway(
            p,
            abort.signal,
            (ready) => {
              c.ready = ready;
              if (ready) kick();
              if (ready && p.friend === undefined)
                void syncCommands(call, connected, initialApp).catch(() => undefined);
            },
            (msg) => {
              void enqueueIngress(async () => {
                if (!connected()) return;
                const accepted = receiveDiscord(
                  s,
                  p,
                  msg,
                  dm.verified(),
                  handleControl,
                  call,
                  kick,
                  rememberContext,
                );
                if (typeof accepted === "function") await accepted();
                else if (accepted) kick();
              }).catch(() => undefined);
            },
            failed,
            (d) => {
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
                kick,
              ).catch(() => undefined);
            },
          );
      }
      if (connection.failed) throw new Error("Connection ended");
      if (!connection.ready || !s.paired(p)) return;
      if (Date.now() - p.heartbeat > 5000) markActive(s, p);
      const client = makeClient(p, connection.call, connection.dmChannel);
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
