import { routePlugin } from "./plugin-dm.ts";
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
  snowflake,
  type Data,
} from "./bot-api.ts";
import { sanitizeThreadContext, scanDiscordMention } from "./turn-ux.ts";

export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
