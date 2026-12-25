import {
  AgentRuntime,
  chatName,
  parseChatTargetPrefix,
  FriendRegistry,
  Ledger,
  nameProblem,
  runtimeLabel,
  type Task,
  type Blocker,
} from "@gettomo/core";
import { Effect } from "effect";
import { isPairingCodeDmText } from "./pairing-code.ts";
import { resolveEffectiveAvatar } from "./avatars.ts";
import {
  parseCommand,
  parseFreshDm,
  chatInvocation,
  pendingSlash,
  promptSlash,
  isInstantStoredCommand,
} from "./commands.ts";
import { chatAccess, chatPairing } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import type { SlackIdentity, Transport } from "./socket.ts";
import type { DiscordReplyRoute, Message, Pairing, Store } from "./state.ts";
import { discordId, readableSuggestions, validTarget } from "./state.ts";
import { discordRequestTask, discordTaskEvidence } from "./discord-evidence.ts";
import { scanSlackMention } from "./turn-ux.ts";

export { scanSlackMention };

export const stampPattern = /^\d{1,16}\.\d{1,9}$/;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const key = (s: Store, p: Pairing, m: Message) =>
  [s.network, p.team, p.bot, p.owner, m.channel, m.stamp].join(":");
export const active = (s: Store, p: Pairing, m: Message) =>
  !!chatAccess(s, p, m.channel, m.revision);

export async function resolveSlackIdentity(
  execute: Execute,
  friend: string,
): Promise<SlackIdentity | undefined> {
  if (nameProblem("friend", friend) !== null) return undefined;
  const profile = await execute(FriendRegistry.use((reg) => reg.readFriend(friend))).catch(
    () => null,
  );
  const homeConfig = await execute(
    FriendRegistry.use((reg) => (reg.readHomeConfig ? reg.readHomeConfig() : Effect.succeed(null))),
  ).catch(() => null);
  const roster =
    !profile?.avatar && homeConfig?.avatarStyle && homeConfig.avatarStyle !== "builtin"
      ? (await execute(FriendRegistry.use((reg) => reg.listFriends())).catch(() => [])).flatMap(
          (entry) => (entry._tag === "Readable" ? [entry.friend] : []),
        )
      : [];
  const icon = resolveEffectiveAvatar(
    friend,
    profile?.preset,
    profile?.avatar,
    homeConfig?.avatarStyle,
    roster,
  );
  const username = chatName(friend);
  return icon.startsWith(":") ? { username, iconEmoji: icon } : { username, iconUrl: icon };
}

export const ownsDiscordTask = (p: Pairing, task: Task, target: string, requestId: string) =>
  Number.isSafeInteger(task.id) &&
  task.id > 0 &&
  task.requestId === requestId &&
  task.target === target &&
  !nameProblem("friend", task.friend) &&
  (target.startsWith("@") ? p.friend === undefined : task.friend === target) &&
  (p.friend === undefined || task.friend === p.friend) &&
  (task.kind === "followup" || task.kind === (target.startsWith("@") ? "group" : "direct"));

export const sameSession = (a: Task, b: Task) =>
  a.agentId === b.agentId && a.host === b.host && a.friend === b.friend && a.target === b.target;

export const savedDiscordTurn = (id: number, requestId: string) =>
  Ledger.use((ledger) =>
    Effect.gen(function* () {
      if ((yield* discordRequestTask(ledger, requestId))?.id !== id) return null;
      const conversation = yield* ledger.conversation(id);
      const task = conversation.tasks.find((entry) => entry.id === id);
      if (!task) return null;
      const evidence = yield* discordTaskEvidence(ledger, task);
      return evidence && { ...conversation, ...evidence };
    }),
  );

export const completedDiscordEvidence = (tasks: readonly Task[]) =>
  Ledger.use((ledger) =>
    Effect.gen(function* () {
      const first = tasks[0];
      if (first) yield* ledger.conversation(first.id);
      for (const expected of tasks) {
        const task = yield* ledger.getTask(expected.id);
        if (
          !sameSession(task, expected) ||
          task.kind !== expected.kind ||
          task.parentId !== expected.parentId ||
          task.requestId !== expected.requestId ||
          task.requestScope !== expected.requestScope ||
          task.status !== "completed" ||
          task.result !== expected.result ||
          !(yield* discordTaskEvidence(ledger, task))
        )
          return false;
      }
      return true;
    }),
  );

// A worker or synthesis belongs to the Slack turn that dispatched it.
// Validate the original message against the ledger before posting any metadata.
export async function announceStall(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "post" | "ephemeral">,
  execute: Execute,
  alert: Blocker,
) {
  if (
    s.db
      .query("SELECT 1 FROM notices WHERE pairing=? AND task=? AND at=?")
      .get(p.id, alert.task, alert.at)
  )
    return;
  if (
    !s.db
      .query("SELECT 1 FROM messages WHERE pairing=? AND state IN ('waiting','attention') LIMIT 1")
      .get(p.id)
  )
    return;
  const work = await execute(Ledger.use((l) => l.conversation(alert.task))).catch(() => null);
  const task = work?.tasks.find((t) => t.id === alert.task);
  if (
    !task ||
    task.host !== alert.host ||
    task.agentId !== alert.agent ||
    task.friend !== alert.friend
  )
    return;
  const turn =
    task.kind === "delegated" || task.kind === "synthesis"
      ? work?.tasks.find((t) => t.id === task.parentId)
      : task;
  if (!turn) return;
  const m = s.db
    .query<Message, [string, number]>(
      "SELECT * FROM messages WHERE pairing=? AND task=? AND state IN ('waiting','attention')",
    )
    .get(p.id, turn.id);
  if (
    !m ||
    m.discord_thread ||
    m.discord_chat ||
    s.thread(m.root) ||
    turn.requestId !== key(s, p, m) ||
    turn.target !== m.target ||
    s.taskStopped(p.id, turn.id) ||
    !(s.network === "discord"
      ? s.discordRoute(p, m).state === "active" &&
        ownsDiscordTask(p, turn, m.target, key(s, p, m)) &&
        !nameProblem("friend", alert.friend)
      : active(s, p, m))
  )
    return;
  s.db.run("INSERT OR REPLACE INTO notices VALUES(?,?,?,?)", [
    p.id,
    alert.task,
    alert.at,
    m.channel,
  ]);
  const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
  const text =
    "[" +
    alert.friend +
    "] #" +
    alert.task +
    " has no reported progress. Inspect the session in " +
    label +
    ".";
  const authorized = () =>
    !s.taskStopped(p.id, turn.id) &&
    (s.network === "discord" ? s.discordRoute(p, m).state === "active" : active(s, p, m));
  const identity =
    s.network === "slack" ? await resolveSlackIdentity(execute, alert.friend) : undefined;
  if (privateSlackSlash(s, p, m)) {
    await client.ephemeral?.(
      m.channel,
      p.owner,
      text,
      authorized,
      m.command?.startsWith("native-prompt:") ? undefined : m.root,
      false,
      identity,
    );
  } else {
    await client.post(
      m.channel,
      text,
      authorized,
      m.command?.startsWith("native-prompt:") ? (m.anchor ?? undefined) : m.root,
      undefined,
      false,
      identity,
    );
  }
}

export function receive(
  s: Store,
  p: Pairing,
  body: Record<string, unknown>,
  control: (
    channel: string,
    stamp: string,
    prompt: string,
    addressed: boolean,
    controlAddressed?: boolean,
  ) => boolean,
) {
  const event = body["event"];
  if (
    body["type"] !== "event_callback" ||
    body["team_id"] !== p.team ||
    body["is_ext_shared_channel"] ||
    !event ||
    typeof event !== "object" ||
    s.current()?.id !== p.id
  )
    return;
  const permissions = body["authorizations"];
  if (
    !Array.isArray(permissions) ||
    !permissions.some((a) => a?.user_id === p.bot && a.is_bot === true && a.team_id === p.team)
  )
    return;
  const e = event as Record<string, unknown>;
  const { channel, text, ts, thread_ts: thread, user, type } = e;
  if (
    (type !== "message" && type !== "app_mention") ||
    user !== p.owner ||
    user === p.bot ||
    e["bot_id"] ||
    e["subtype"] ||
    e["app_id"] ||
    (e["team"] !== undefined && e["team"] !== p.team) ||
    typeof text !== "string" ||
    typeof channel !== "string" ||
    !/^[DCG][A-Z0-9]+$/.test(channel) ||
    typeof ts !== "string" ||
    !stampPattern.test(ts) ||
    (thread !== undefined && (typeof thread !== "string" || !stampPattern.test(thread)))
  )
    return;
  const dm = channel.startsWith("D");
  if (dm && thread === undefined && isPairingCodeDmText(text)) return;
  const trimmed = text.trim();
  const leadingMention = new RegExp("^<@" + escapeRegExp(p.bot) + "(?:\\|[^<>]*)?>(?:\\s+|$)").exec(
    trimmed,
  );
  const scanned = dm ? null : scanSlackMention(text, p.bot);
  const addressed = dm ? !!leadingMention : scanned!.addressed;
  const controlAddressed = !!leadingMention;
  const root =
    typeof thread === "string" && dm
      ? (s.db
          .query<{ root: string }, [string, string, string]>(
            "SELECT root FROM messages WHERE pairing=? AND channel=? AND previous IS NULL AND anchor=? AND command LIKE 'native-prompt:%'",
          )
          .get(p.id, channel, thread)?.root ?? thread)
      : (thread ?? ts);
  const prompt = dm
    ? leadingMention
      ? trimmed.slice(leadingMention[0].length)
      : trimmed
    : scanned!.prompt;
  const controlText = leadingMention ? trimmed.slice(leadingMention[0].length) : trimmed;
  if (thread === undefined && control(channel, ts, controlText, addressed, controlAddressed))
    return;
  return enqueue(s, p, channel, ts, root, prompt, addressed);
}

function latestDmConversation(
  s: Store,
  p: Pairing,
  channel: string,
  revision: string,
): Message | null {
  const rows = s.db
    .query<Message, [string, string, string]>(
      "SELECT * FROM messages WHERE pairing=? AND channel=? AND revision=? ORDER BY id DESC",
    )
    .all(p.id, channel, revision);
  for (const row of rows) {
    if (row.command === "new") return null;
    if (
      row.state === "info" ||
      row.state === "posting" ||
      (row.state === "blocked" && row.task === null && row.previous === null) ||
      (row.state === "queued" &&
        (isInstantStoredCommand(row.command) ||
          row.command === "suggest" ||
          row.command === "invalid" ||
          !!pendingSlash(row.command)))
    )
      continue;
    return row;
  }
  return null;
}

// Every transport authenticates its own envelope before entering the shared queue.
type DiscordIngress = {
  guild: string;
  thread: boolean;
  chat?: string | undefined;
  reference?: { stamp: string; via: DiscordReplyRoute["via"] } | undefined;
  verifiedDM?: string | undefined;
};
export function enqueue(
  s: Store,
  p: Pairing,
  channel: string,
  ts: string,
  root: string,
  text: string,
  addressed: boolean,
  discord?: DiscordIngress,
  native?: { name: string; args: string; revision: string },
  midThreadSummon = false,
) {
  return s.db
    .transaction(() => {
      const paired = chatPairing(s, p);
      if (!paired) return;
      if (
        s.db
          .query("SELECT 1 FROM retired WHERE team=? AND channel=? AND stamp=?")
          .get(p.team, channel, ts)
      )
        return;
      const dm = channel.startsWith("D");
      const access = chatAccess(s, p, channel, native?.revision);
      if (!access) return;
      const binding = "binding" in access ? access.binding : undefined;
      if (dm && s.damagedDM(p)) return;
      if (
        discord &&
        (dm
          ? !discordId(channel.slice(1)) ||
            (discord.verifiedDM !== undefined && discord.verifiedDM !== channel.slice(1)) ||
            !!discord.guild ||
            !!discord.chat ||
            !!s.binding("C" + channel.slice(1)) ||
            !!s.thread(channel.slice(1))
          : !discordId(discord.guild) ||
            !binding ||
            (discord.chat !== undefined && (!discordId(discord.chat) || discord.thread)))
      )
        return;
      let prompt = text.trim();
      if (!prompt && !native) return;
      const revision = access.revision;
      let previous = s.db
        .query<Message, [string, string, string]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
        )
        .get(p.id, channel, root);
      if (previous && (previous.state === "stopped" || s.turn(previous.id)?.stop_requested === 1)) {
        if (
          dm ||
          !addressed ||
          native ||
          (s.network === "slack" ? p.friend !== undefined : root !== ts)
        )
          return;
        previous = null;
      }
      let target = previous?.target;
      let command = previous?.command ?? null;
      let implicit = false;
      let dmContinue = false;
      let midThread = false;
      const autoContinueDm = dm && (s.network === "discord" || s.network === "telegram");
      if (previous) {
        // Process distinct replies in arrival order. Slack may redeliver an
        // older event after a newer one. The unique message key handles repeats.
        if (
          previous.revision !== revision ||
          (discord &&
            ((previous.discord_chat ?? undefined) !== discord.chat ||
              (previous.discord_guild != null &&
                previous.discord_guild !== (dm ? null : discord.guild)) ||
              s.discordRoute(p, previous).state !== "active"))
        )
          return;
      } else {
        // A reply in an unrelated thread must never start a new task unless explicitly summoned.
        midThread =
          !dm &&
          addressed &&
          p.friend === undefined &&
          !native &&
          (s.network === "slack" ? root !== ts : midThreadSummon && root === ts);
        if ((root !== ts && !midThread) || (!dm && !addressed)) return;
        const freshDm = autoContinueDm && !native ? parseFreshDm(prompt) : null;
        if (freshDm) {
          if (!freshDm.prompt) {
            command = "new";
            prompt = "";
            target = p.friend ?? "";
          } else {
            prompt = freshDm.prompt;
            if (p.friend !== undefined) {
              target = p.friend;
            } else {
              const explicit = parseChatTargetPrefix(prompt);
              if (explicit) {
                command = "address";
                const label = explicit[1]!.toLowerCase();
                if (validTarget(label)) {
                  target = label;
                  prompt = explicit[2]!.trim();
                }
              } else {
                if (discord && !readableSuggestions(paired.suggestions)) return;
                target = paired.dm ?? "";
              }
            }
          }
        } else {
          const invocation =
            !midThread && p.friend === undefined ? (native ?? chatInvocation(prompt, dm)) : null;
          const parsed =
            !midThread && !invocation && p.friend === undefined
              ? parseCommand(prompt, dm, s.network === "slack")
              : null;
          if (invocation && p.friend === undefined) {
            target = binding?.target;
            command = (native ? "native:" : "slash:") + invocation.name;
            prompt = invocation.args;
          } else if (parsed) {
            if (!dm) return;
            command = parsed.command;
            prompt = parsed.prompt;
          } else if (dm) {
            const explicit = p.friend === undefined ? parseChatTargetPrefix(prompt) : null;
            if (explicit) {
              command = "address";
              const label = explicit[1]!.toLowerCase();
              if (validTarget(label)) {
                target = label;
                prompt = explicit[2]!.trim();
              }
            } else {
              if (p.friend === undefined && discord && !readableSuggestions(paired.suggestions))
                return;
              if (p.friend === undefined && paired.suggestions === 1) {
                implicit = true;
                command = "suggest";
              } else if (autoContinueDm) {
                const current = latestDmConversation(s, p, channel, revision);
                if (current) {
                  if (
                    current.state === "damaged" ||
                    (discord && s.discordRoute(p, current).state !== "active")
                  )
                    return;
                  root = current.root;
                  previous = current;
                  target = current.target;
                  command = current.command;
                  dmContinue = true;
                } else if (p.friend !== undefined) {
                  target = p.friend;
                } else {
                  implicit = true;
                  target = paired.dm ?? "";
                }
              } else if (p.friend !== undefined) {
                target = p.friend;
              } else {
                implicit = true;
                target = paired.dm ?? "";
              }
            }
          } else if (p.friend !== undefined) {
            target = p.friend;
          } else {
            target = binding!.target;
            if (p.friend === undefined && parseChatTargetPrefix(prompt))
              command = "channel-address";
          }
        }
      }
      const thread =
        !!discord && !dm && !discord.chat && !!target?.startsWith("@") && !previous && !command;
      if (discord?.thread && (!previous || previous.discord_thread !== 1)) return;
      const args = [
        p.id,
        channel,
        ts,
        root,
        target ?? "",
        revision,
        prompt,
        previous?.id ?? null,
        command,
        previous?.anchor ?? null,
      ];
      if (!discord) {
        const inserted = s.db.run(
          `INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,previous,command,anchor)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pairing,channel,stamp) DO NOTHING`,
          args,
        );
        if (!inserted.changes) return false;
        if (midThread)
          s.db.run("INSERT INTO chat_turns(message,mid_thread) VALUES(?,1)", [
            Number(inserted.lastInsertRowid),
          ]);
        return true;
      }
      if (!s.db.run("INSERT OR IGNORE INTO discord_events VALUES(?)", [ts]).changes) return;
      const discordChat = discord.chat ?? previous?.discord_chat ?? null;
      const discordGuild = dm
        ? null
        : previous
          ? (previous.discord_guild ?? null)
          : discord.guild || null;
      const id = s.nextDiscordMessageId();
      const queued = s.db.run(
        `INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,previous,command,anchor,discord_thread,discord_via,discord_ref,discord_dm,discord_chat,discord_guild)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pairing,channel,stamp) DO NOTHING`,
        [
          id,
          ...args,
          Number(thread || discord.thread),
          discord.reference?.via ??
            (dmContinue
              ? "dm-continue"
              : discord.thread
                ? "thread"
                : discordChat && previous
                  ? "chat-thread"
                  : implicit
                    ? "implicit"
                    : "direct"),
          discord.reference?.stamp ?? null,
          discord.verifiedDM ?? null,
          discordChat,
          discordGuild,
        ],
      );
      if (queued.changes) s.rememberDiscordIntent(id);
      if (midThread && queued.changes)
        s.db.run("INSERT INTO chat_turns(message,mid_thread) VALUES(?,1)", [id]);
      if (thread && queued.changes)
        s.db.run(
          "INSERT INTO discord_threads(root,pairing,channel,guild,revision,activity) VALUES(?,?,?,?,?,?)",
          [root, p.id, channel, discord.guild, revision, binding!.activity!],
        );
      return queued.changes > 0;
    })
    .immediate();
}

export const privateSlackSlash = (
  s: Store,
  p: Pairing,
  m: Pick<Message, "channel" | "revision" | "command">,
) =>
  s.network === "slack" &&
  !m.channel.startsWith("D") &&
  !!(pendingSlash(m.command) || promptSlash(m.command) || m.command?.startsWith("view:")) &&
  chatAccess(s, p, m.channel, m.revision)?.share !== true;

export const nextChatMessage = (s: Store, p: Pairing) =>
  s.db
    .query<Message, [string, number]>(`SELECT * FROM messages WHERE pairing=? AND due<=?
    AND state IN ('queued','waiting','attention','following') ORDER BY due,id LIMIT 1`)
    .get(p.id, Date.now());
