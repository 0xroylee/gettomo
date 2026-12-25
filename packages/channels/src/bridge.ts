import {
  AgentRuntime,
  chatName,
  resolveChannelTarget,
  resolveChatTarget,
  expandCommandPrompt,
  parseChatTargetPrefix,
  chatCommands,
  chatRole,
  FriendRegistry,
  Friends,
  FriendsError,
  Ledger,
  nameProblem,
  runtimeLabel,
  stripAssignmentBlocks,
  turnReportFromPlan,
  type TurnReport,
  type Task,
  type Blocker,
} from "@gettomo/core";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isPairingCodeDmText } from "./pairing-code.ts";
import { resolveEffectiveAvatar } from "./avatars.ts";
import { formatChat, splitChat } from "./format.ts";
import { Effect } from "effect";
import {
  parseCommand,
  parseFreshDm,
  chatInvocation,
  resolveCommand,
  instantCommand,
  pendingSlash,
  promptSlash,
  promptReport,
  argumentsRequired,
  inspectCommand,
  instantStoredCommands,
  isInstantStoredCommand,
  validStoredCommand,
  summarize,
  continueCommand,
  commandFailure,
  followRun,
  isRunCommand,
  taskLinkReference,
} from "./commands.ts";
import { chatAccess, chatPairing } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import type { SlackIdentity, Transport } from "./socket.ts";
import type { DiscordReplyRoute, Message, Pairing, Store } from "./state.ts";
import {
  discordId,
  readableBinding,
  readableSuggestions,
  validTarget,
  validThread,
} from "./state.ts";
import {
  BotRequestError,
  DeliveryPrecheckError,
  DiscordDMUnavailable,
  discordDMRetryMs,
  inspectDiscordChannel,
  inspectDiscordThread,
  type api,
} from "./bot-api.ts";
import {
  prepareThread,
  teamAnswer,
  teamUpdate,
  threadUpdate,
  verifyReadyDiscordThread,
} from "./discord-turn.ts";
import {
  discordRequestTask,
  discordTaskEvidence,
  withDiscordEvidence,
} from "./discord-evidence.ts";
import {
  renderChecklist,
  resolvePhaseReaction,
  scanSlackMention,
  sharedTurnAnswer,
  type TurnPhase,
} from "./turn-ux.ts";

export { scanSlackMention };

const stampPattern = /^\d{1,16}\.\d{1,9}$/;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const key = (s: Store, p: Pairing, m: Message) =>
  [s.network, p.team, p.bot, p.owner, m.channel, m.stamp].join(":");
const active = (s: Store, p: Pairing, m: Message) => !!chatAccess(s, p, m.channel, m.revision);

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

const ownsDiscordTask = (p: Pairing, task: Task, target: string, requestId: string) =>
  Number.isSafeInteger(task.id) &&
  task.id > 0 &&
  task.requestId === requestId &&
  task.target === target &&
  !nameProblem("friend", task.friend) &&
  (target.startsWith("@") ? p.friend === undefined : task.friend === target) &&
  (p.friend === undefined || task.friend === p.friend) &&
  (task.kind === "followup" || task.kind === (target.startsWith("@") ? "group" : "direct"));

const sameSession = (a: Task, b: Task) =>
  a.agentId === b.agentId && a.host === b.host && a.friend === b.friend && a.target === b.target;

const savedDiscordTurn = (id: number, requestId: string) =>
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

const completedDiscordEvidence = (tasks: readonly Task[]) =>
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

const nextInstantMessage = (s: Store, p: Pairing) =>
  s.db
    .query<Message, [string, number, ...string[]]>(`SELECT * FROM messages
      WHERE pairing=? AND due<=? AND state='queued' AND previous IS NULL AND task IS NULL
      AND (command IN (${instantStoredCommands.map(() => "?").join(",")}) OR command GLOB 'status #*')
      ORDER BY due,id LIMIT 1`)
    .get(p.id, Date.now(), ...instantStoredCommands);

export async function drainInstant(
  s: Store,
  p: Pairing,
  client: Parameters<typeof drain>[2],
  execute: Execute,
  blockers: readonly Blocker[],
  connected: () => boolean,
  connection?: Parameters<typeof drain>[4],
) {
  while (connected()) {
    const message = nextInstantMessage(s, p);
    if (!message) return;
    await drain(s, p, client, execute, connection, undefined, blockers, message);
    if (!connected() || nextInstantMessage(s, p)?.id === message.id) return;
  }
}

export type LiveStatuses = Map<string, { channel: string; stamp: string; text: string }>;

async function dmStatus(report: TurnReport, state: string, label: string, execute: Execute) {
  const { task } = report;
  const name = chatName(task.friend);
  const role = await execute(chatRole(task.friend, task.target)).catch(() => "teammate");
  const footer = [
    name,
    ...(task.target.startsWith("@") ? [task.target] : []),
    "task #" + task.id + ", reply to continue",
  ].join(" · ");
  if (state === "done") {
    const primary = report.synthesis?.task ?? task;
    const results = report.synthesis
      ? [primary]
      : [primary, ...report.assignments.flatMap((a) => (a.child ? [a.child.task] : []))];
    const answer = results
      .map((t) => (t.result ? stripAssignmentBlocks(t.result) : ""))
      .filter(Boolean)
      .join("\n\n");
    return [answer, footer].filter(Boolean).join("\n\n");
  }
  if (state === "blocked")
    return (
      name +
      " needs attention in GetTomo · task #" +
      task.id +
      " (" +
      (task.status === "completed" ? "blocked" : task.status) +
      ")"
    );
  const assignments = report.assignments.flatMap((a) =>
    a.child
      ? [chatName(a.child.task.friend) + " (#" + a.child.task.id + " " + a.child.task.status + ")"]
      : [],
  );
  const progress =
    state === "attention"
      ? "needs permission in " + label
      : assignments.length
        ? "assigned " + assignments.join(", ")
        : "is looking into this";
  return name + ", " + role + ", " + progress + " · task #" + task.id;
}

export function renderSlackChecklist(
  report: TurnReport,
  state: string,
  members: ReadonlySet<string>,
  label: string,
  approvalsEnabled: boolean,
): string {
  return renderChecklist(report, state, members, label, {
    approvalsEnabled,
    detailed: true,
    network: "slack",
  });
}

/** Platform answered and refused the request before posting, so no message was delivered. */
const notPosted = (error: unknown) => {
  if (error instanceof DeliveryPrecheckError) return error.kind === "transient";
  if (error instanceof BotRequestError) return error.status === 429;
  const detail = error as { code?: unknown; data?: { error?: unknown } } | null;
  if (detail?.code === "slack_webapi_rate_limited_error") return true;
  // A server error can arrive after Slack accepted the message.
  if (detail?.code !== "slack_webapi_platform_error") return false;
  const reason = detail.data?.error;
  return reason === "channel_not_found" || reason === "not_in_channel" || reason === "ratelimited";
};

const channelGone = (error: unknown) =>
  (error instanceof DeliveryPrecheckError && error.kind === "blocked") ||
  (error instanceof Error && error.message === "Channel no longer private to workspace") ||
  (error instanceof BotRequestError && (error.status === 403 || error.status === 404));

async function updateChecklist(
  s: Store,
  p: Pairing,
  m: Message,
  client: Pick<Transport, "edit">,
  text: string,
  showStop: boolean,
  digest: string,
  canEdit: () => boolean,
  fallbackChannel = m.channel,
) {
  const turn = s.turn(m.id);
  if (
    turn?.card_state !== "active" ||
    !turn.card_stamp ||
    (s.network === "slack" && turn.card_channel != null && turn.card_channel !== m.channel)
  )
    return;
  const cardChannel =
    turn.card_channel ??
    (m.discord_thread === 1
      ? "C" + m.root
      : m.discord_chat
        ? "C" + m.discord_chat
        : fallbackChannel);
  const authorized = () => canEdit() && (!showStop || s.turn(m.id)?.stop_requested === 0);
  let updated = false;
  try {
    if (authorized())
      updated =
        (await client.edit?.(
          cardChannel,
          turn.card_stamp,
          text,
          authorized,
          true,
          showStop ? m.id : null,
        )) === true;
  } catch (error) {
    const reason = (error as { data?: { error?: unknown } } | null)?.data?.error;
    if (
      showStop ||
      s.network !== "slack" ||
      ![
        "message_not_found",
        "cant_update_message",
        "missing_scope",
        "channel_not_found",
        "not_in_channel",
      ].includes(String(reason))
    )
      return;
  }
  if (updated || !showStop)
    s.db.run("UPDATE chat_turns SET card_state=?,card_digest=?,card_updated=? WHERE message=?", [
      showStop ? "active" : "final",
      digest,
      Date.now(),
      m.id,
    ]);
}

async function retryChecklist(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "edit">,
  discord?: ReturnType<typeof api>,
) {
  if (!client.edit) return;
  const m = s.db
    .query<Message, [string, number]>(`SELECT m.* FROM chat_turns t
    JOIN messages m ON m.id=t.message
    WHERE m.pairing=? AND m.due<=? AND m.state IN ('done','blocked','stopped')
    AND t.card_state='active' ORDER BY m.due,m.id LIMIT 1`)
    .get(p.id, Date.now());
  if (!m) return;
  const text = formatChat(
    (m.state === "done"
      ? "✓ Completed."
      : m.state === "blocked"
        ? "⚠ Blocked."
        : "⏹ Stopped by owner.") +
      (m.task ? " View details with gettomo task " + m.task + "." : ""),
    s.network,
  );
  s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [Date.now() + 2000, m.id, p.id]);
  if (s.network === "discord" && discord && m.discord_thread === 1) {
    const thread = s.thread(m.root);
    if (!thread || thread.state !== "ready") {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
    const threadCheck = await verifyReadyDiscordThread(
      s,
      p,
      thread,
      discord,
      () => s.discordRoute(p, m).state === "active",
    );
    if (threadCheck === "error") return;
    if (threadCheck === "blocked") {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
  } else if (s.network === "discord" && discord && m.discord_chat) {
    const threadState = await inspectDiscordThread(
      discord,
      m.discord_chat,
      m.discord_guild ?? undefined,
    );
    if (threadState.state === "error") return;
    if (threadState.state !== "thread" || threadState.parentId !== m.channel.slice(1)) {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
    const parentState = await inspectDiscordChannel(
      discord,
      threadState.parentId,
      m.discord_guild ?? undefined,
    );
    if (parentState === "error") return;
    if (parentState !== "text") {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
  }
  const digest = createHash("sha256")
    .update(text + "|0")
    .digest("hex");
  const canEdit = () =>
    s.network === "discord" ? s.discordRoute(p, m).state === "active" : active(s, p, m);
  await updateChecklist(s, p, m, client, text, false, digest, canEdit);
}

// Only the daemon holding the coordinator lock drains this queue. Persist before
// posting. An ambiguous Slack post never replays a coding task or posts twice.
export async function drain(
  s: Store,
  p: Pairing,
  client: Pick<
    Transport,
    "post" | "edit" | "ephemeral" | "channelPrivate" | "channelAccessState" | "threadReplies"
  > &
    Partial<Pick<Transport, "resolveCard" | "react">>,
  run: Execute,
  connection?: { call: ReturnType<typeof api>; dmChannel: () => Promise<string> },
  statuses?: LiveStatuses,
  blockers: readonly Blocker[] = [],
  selected?: Message,
) {
  if (!selected) await retryChecklist(s, p, client, connection?.call);
  const m = selected ?? nextChatMessage(s, p);
  if (!m) return;
  const discord = connection?.call;
  if (discord && !s.paired(p)) return;
  const dm = m.channel.startsWith("D");
  const queuedSlash = pendingSlash(m.command);
  const custom = promptSlash(m.command);
  const address = m.command === "address";
  const channelAddress = m.command === "channel-address";
  const channelOverride = m.command === "channel-override";
  const native = custom?.[1] === "native" || queuedSlash?.[1] === "native";
  const slash = !!queuedSlash || !!custom || m.command?.startsWith("view:") === true;
  const requestId = key(s, p, m);
  const execute = discord ? withDiscordEvidence(run, requestId) : run;
  const thread = discord ? s.thread(m.root) : null;
  const readMessage = () =>
    s.db
      .query<Message, [number, string]>("SELECT * FROM messages WHERE id=? AND pairing=?")
      .get(m.id, p.id);
  const route = () => {
    const row = readMessage();
    if (!row) return { state: "revoked" as const, share: false };
    if (
      row.channel !== m.channel ||
      row.stamp !== m.stamp ||
      row.root !== m.root ||
      row.revision !== m.revision ||
      row.previous !== m.previous ||
      row.command !== m.command ||
      ((!m.command || channelOverride || custom || address) && row.target !== m.target) ||
      row.discord_thread !== m.discord_thread ||
      row.discord_ref !== m.discord_ref ||
      row.discord_dm !== m.discord_dm ||
      row.discord_via !== m.discord_via ||
      (row.discord_chat ?? null) !== (m.discord_chat ?? null) ||
      (row.discord_guild ?? null) !== (m.discord_guild ?? null)
    )
      return { state: "damaged" as const, share: false };
    return s.discordRoute(p, row);
  };
  const live = () =>
    active(s, p, m) && (!dm || !s.damagedDM(p)) && (!discord || route().state === "active");
  const sharing = () => live() && chatAccess(s, p, m.channel, m.revision)?.share === true;
  const privateSlash = privateSlackSlash(s, p, m);
  const storedBinding = dm ? null : s.binding(m.channel);
  const threadStamp = () =>
    native
      ? (s.db
          .query<{ anchor: string | null }, [string, string, string]>(
            "SELECT anchor FROM messages WHERE pairing=? AND channel=? AND stamp=?",
          )
          .get(p.id, m.channel, m.root)?.anchor ?? undefined)
      : m.root;
  // A fixed refusal needs a verified destination, even after the work itself
  // becomes unreadable. Keep this narrower than authorization to post results.
  const threadDestination = () => {
    if (!thread || !s.paired(p)) return false;
    const row = readMessage();
    const now = s.thread(m.root);
    const binding = s.binding(m.channel);
    return (
      !!row &&
      row.stamp === m.stamp &&
      row.root === m.root &&
      row.channel === m.channel &&
      row.revision === m.revision &&
      row.previous === m.previous &&
      row.discord_thread === 1 &&
      (row.previous === null
        ? row.stamp === row.root
        : s.predecessor(p, row)?.id === row.previous) &&
      !!now &&
      validThread(now, row, p) &&
      now.state === "ready" &&
      now.guild === thread.guild &&
      now.activity === thread.activity &&
      !!binding &&
      readableBinding(binding) &&
      (row.command === "channel-override" || binding.target === row.target) &&
      binding.revision === now.revision &&
      (binding.activity ?? "detailed") === now.activity
    );
  };
  const authorized = () => live() && (!thread || threadDestination());
  const postThread = (
    event: string,
    text: string,
    share = false,
    verifyCompleted?: () => Promise<boolean>,
  ) => {
    if (!thread || !discord) return;
    return threadUpdate(
      s,
      p,
      m,
      thread,
      discord,
      client,
      () => authorized() && (!share || sharing()),
      event,
      text,
      verifyCompleted,
    );
  };
  const setState = (state: string, task: number | null) => {
    const delay = state === "attention" ? 5000 : state === "following" ? 2000 : 1000;
    s.db.run("UPDATE messages SET state=?,due=?,task=?,prompt='' WHERE id=? AND pairing=?", [
      state,
      Date.now() + delay,
      task,
      m.id,
      p.id,
    ]);
  };
  let claimedInstant = false;
  const deliver = async (
    state: string,
    text: string,
    task = m.task,
    commands = "",
    sharesResult = false,
    verifyCompleted?: () => Promise<boolean>,
    identity?: SlackIdentity,
  ) => {
    if (discord && !s.paired(p)) return;
    if (discord && route().state === "damaged") return damaged();
    if (text && !live()) return;
    if (!claimedInstant) setState(state, task);
    if (!text) return;
    if (thread) return postThread(state, text, false, verifyCompleted);
    // Discord splits full channel answers at the transport limit and rechecks the binding per post.
    const fullDiscord = s.network === "discord" && !dm && sharing();
    const limit = s.network === "slack" ? 3500 : s.network === "telegram" ? 2000 : 1900;
    const parts = fullDiscord
      ? [text]
      : splitChat(
          formatChat(text, s.network),
          limit,
          dm || privateSlash ? 3 : 1,
          "… Full output locally: " + commands.slice(0, 500),
        );
    // A Slack edit retains the original message's author. Post a fresh blocked reply.
    const status =
      dm && !(s.network === "slack" && state === "blocked") ? statuses?.get(requestId) : undefined;
    const updating = state === "waiting" || state === "attention";
    if (!updating) statuses?.delete(requestId);
    const allowed = () => live() && (!sharesResult || sharing() || privateSlash);
    for (const [i, part] of parts.entries()) {
      if (i) await sleep(1000);
      if (!live()) return;
      try {
        if (i === 0 && status && client.edit) {
          if (status.text === part && updating) return;
          if (verifyCompleted && !(await verifyCompleted())) return;
          if (!allowed()) return;
          if (
            await client.edit(status.channel, status.stamp, part, allowed, true).catch(() => false)
          ) {
            if (updating) statuses?.set(requestId, { ...status, text: part });
            continue;
          }
          statuses?.delete(requestId);
        }
        if (privateSlash) {
          await client.ephemeral?.(
            m.channel,
            p.owner,
            part,
            allowed,
            threadStamp(),
            true,
            identity,
          );
          continue;
        }
        const reference = threadStamp();
        const targetChannel = m.discord_chat ? "C" + m.discord_chat : m.channel;
        const posted = await client.post(
          targetChannel,
          part,
          allowed,
          reference,
          verifyCompleted
            ? { ...(m.discord_chat ? { threadRoot: m.root } : {}), verify: verifyCompleted }
            : m.discord_chat
              ? { threadRoot: m.root, verify: async () => true }
              : undefined,
          !fullDiscord,
          identity,
        );
        if (i === 0 && dm && posted?.channel === m.channel) {
          if (updating) statuses?.set(requestId, { ...posted, text: part });
          if (native && !reference && stampPattern.test(posted.stamp))
            s.db.run(
              "UPDATE messages SET anchor=? WHERE pairing=? AND channel=? AND root=? AND anchor IS NULL",
              [posted.stamp, p.id, m.channel, m.root],
            );
        }
      } catch (error) {
        if (
          !discord ||
          !m.channel.startsWith("D") ||
          !(error instanceof DiscordDMUnavailable || error instanceof BotRequestError)
        )
          throw error;
        s.db.run("UPDATE messages SET discord_dm_delivery_failed=1 WHERE pairing=? AND id=?", [
          p.id,
          m.id,
        ]);
        return;
      }
    }
  };
  const finish: typeof deliver = async (...args) => {
    try {
      await deliver(...args);
    } finally {
      if (claimedInstant)
        s.db.run(
          "UPDATE messages SET state='info',prompt='' WHERE id=? AND pairing=? AND state='posting'",
          [m.id, p.id],
        );
    }
  };
  const deferDM = () => {
    s.db.run("UPDATE messages SET due=?,discord_dm_blocked=1 WHERE pairing=? AND id=?", [
      Date.now() + discordDMRetryMs,
      p.id,
      m.id,
    ]);
  };
  const damaged = async () => {
    statuses?.delete(requestId);
    if (discord && !s.paired(p)) return;
    const marked = s.db.run(
      "UPDATE messages SET state='damaged' WHERE pairing=? AND id=? AND state<>'damaged'",
      [p.id, m.id],
    );
    if (marked.changes && thread && discord)
      await threadUpdate(
        s,
        p,
        m,
        thread,
        discord,
        client,
        threadDestination,
        "unreadable",
        "Task blocked by unreadable saved data. Inspect Discord status in GetTomo.",
      ).catch(() => undefined);
  };
  // A followed run is a top-level Slack `run #N` DM with no task of its own.
  const following = m.state === "following";
  const validCardStamp = (stamp: string) =>
    s.network === "slack" ? stampPattern.test(stamp) : discordId(stamp);
  const turnMeta = s.turn(m.id);
  const validMidThread =
    !dm &&
    m.previous === null &&
    (s.network === "slack" ? m.stamp !== m.root : m.stamp === m.root) &&
    (m.command === null || channelAddress || channelOverride) &&
    turnMeta?.mid_thread === 1;
  const validSlackMidThread = s.network === "slack" && validMidThread;
  if (
    (turnMeta &&
      ((turnMeta.mid_thread !== 0 && turnMeta.mid_thread !== 1) ||
        (turnMeta.mid_thread === 1 && !validMidThread) ||
        (turnMeta.stop_requested !== 0 && turnMeta.stop_requested !== 1) ||
        (turnMeta.card_stamp !== null && !validCardStamp(turnMeta.card_stamp)) ||
        !Number.isSafeInteger(turnMeta.card_updated) ||
        turnMeta.card_updated < 0)) ||
    (following &&
      (s.network !== "slack" ||
        !/^run #\d+$/.test(m.command ?? "") ||
        m.previous !== null ||
        m.task !== null ||
        !m.channel.startsWith("D"))) ||
    (m.anchor !== null && !m.command) ||
    (!validStoredCommand(m.command, dm, s.network) &&
      !/^(view:)(whats-going-on|daily-review|team|tasks|help)$/.test(m.command ?? "")) ||
    (!!queuedSlash && m.state !== "queued") ||
    (channelAddress && (m.state !== "queued" || !m.prompt.trim())) ||
    (!!custom && (!m.target || (m.state === "queued" && !m.prompt.trim()))) ||
    (dm && s.damagedDM(p)) ||
    (storedBinding && !readableBinding(storedBinding, s.network)) ||
    (!validSlackMidThread && (m.stamp === m.root) !== (m.previous === null)) ||
    (!following && (m.task === null) !== (m.state === "queued")) ||
    (m.task !== null && (!Number.isSafeInteger(m.task) || m.task < 1)) ||
    (discord && route().state === "damaged")
  )
    return damaged();
  const previous = m.previous === null ? null : s.predecessor(p, m);
  const scope = previous?.task ? Friends.resumeScope(previous.task) : "ask:" + m.target;
  let recovered: Task | null = null;
  if (discord && m.state === "queued") {
    try {
      recovered = await execute(Ledger.use((ledger) => discordRequestTask(ledger, requestId)));
    } catch (error) {
      if (error instanceof FriendsError && error.code === "blocked") return damaged();
      throw error;
    }
    if (recovered) {
      const reference = taskLinkReference(m.command);
      const parentId = previous?.task ?? reference?.id ?? null;
      if (
        !ownsDiscordTask(p, recovered, m.target, requestId) ||
        recovered.prompt !== m.prompt ||
        recovered.parentId !== parentId ||
        (m.command && !custom && !address && !channelOverride
          ? !m.anchor ||
            !parentId ||
            (m.previous === null && reference?.kind === "link") ||
            recovered.requestScope !== Friends.resumeScope(parentId)
          : recovered.requestScope !== scope)
      )
        return damaged();
    }
  }
  if (!live()) return finish("blocked", "");
  if (connection && m.channel.startsWith("D")) {
    let channel: string;
    try {
      channel = await connection.dmChannel();
    } catch {
      deferDM();
      return;
    }
    if (!discordId(channel)) {
      deferDM();
      return;
    }
    if (!live()) return finish("blocked", "");
    if (m.channel !== "D" + channel) {
      if (m.discord_dm !== null || m.discord_via === "legacy" || m.state !== "queued")
        return damaged();
      if (recovered) return damaged();
      if (s.db.query("SELECT 1 FROM messages WHERE pairing=? AND previous=?").get(p.id, m.id))
        return finish("blocked", "");
      // Discard a rejected ingress candidate while retaining its replay reservation.
      s.db
        .transaction(() => {
          s.db.run("DELETE FROM discord_intents WHERE message=?", [m.id]);
          s.db.run("DELETE FROM messages WHERE pairing=? AND id=?", [p.id, m.id]);
        })
        .immediate();
      return;
    }
    s.db.run(
      "UPDATE messages SET discord_dm_blocked=0 WHERE pairing=? AND id=? AND discord_dm_blocked=1",
      [p.id, m.id],
    );
  }
  if (m.state === "queued" && !previous && isInstantStoredCommand(m.command)) {
    if (!live() || recovered) return damaged();
    claimedInstant =
      s.db.run(
        "UPDATE messages SET state='posting' WHERE id=? AND pairing=? AND state='queued' AND command=? AND prompt=?",
        [m.id, p.id, m.command, m.prompt],
      ).changes === 1;
    if (!claimedInstant) return;
    if (!queuedSlash) {
      const text = await inspectCommand(m.command!, m.prompt, execute).catch(() => commandFailure);
      return finish("info", text ?? commandFailure);
    }
  }
  const slackChannelAccess = async (): Promise<"private" | "non-private" | "error"> =>
    client.channelAccessState
      ? client.channelAccessState(m.channel)
      : client.channelPrivate
        ? client.channelPrivate(m.channel).then(
            (allowed) => (allowed ? ("private" as const) : ("non-private" as const)),
            () => "error" as const,
          )
        : "error";
  if (slash && !dm && s.network === "slack") {
    const access = await slackChannelAccess();
    if (access === "non-private") return finish("blocked", "");
    if (access === "error") {
      if (claimedInstant) {
        s.db.run(
          "UPDATE messages SET state='queued',due=? WHERE id=? AND pairing=? AND state='posting'",
          [Date.now() + 2000, m.id, p.id],
        );
        claimedInstant = false;
      } else {
        s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [
          Date.now() + 2000,
          m.id,
          p.id,
        ]);
      }
      return;
    }
  }
  if (following) {
    // One final reply in the same owner thread, then the follow ends.
    const text = await followRun(m.command!, execute).catch(() => undefined);
    if (text === null) {
      s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [
        Date.now() + 2000,
        m.id,
        p.id,
      ]);
      return;
    }
    const reply = text ?? "Cannot read this run. Check it locally with gettomo run show.";
    // Record the attempt first: a restart during the post never posts again.
    s.db.run(
      "UPDATE messages SET state='posting',prompt='' WHERE id=? AND pairing=? AND state='following'",
      [m.id, p.id],
    );
    try {
      await client.post(m.channel, reply, () => active(s, p, m), m.root);
      s.db.run("UPDATE messages SET state='info' WHERE id=? AND pairing=?", [m.id, p.id]);
    } catch (error) {
      // Only a refusal Slack reported (ok:false or rate limited) proves nothing was posted;
      // that reply is tried again later. Any other failure may have posted: it is not retried.
      s.db.run("UPDATE messages SET state=?,due=? WHERE id=? AND pairing=?", [
        notPosted(error) ? "following" : "info",
        Date.now() + 2000,
        m.id,
        p.id,
      ]);
    }
    return;
  }
  // A queued top-level request can be resolved exactly once before any runtime call.
  const pinRouting = (
    target: string,
    prompt: string,
    command: string | null,
    promoteDiscordThread = false,
  ) => {
    if (
      !live() ||
      (recovered && (!address || target !== recovered.target || prompt !== recovered.prompt))
    )
      return false;
    return s.db
      .transaction(() => {
        if (!live()) return false;
        const rows = s.db
          .query<Message, [string, string, string]>(
            "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id",
          )
          .all(p.id, m.channel, m.root);
        const valid = rows.filter(
          (row) =>
            row.state === "queued" &&
            row.target === m.target &&
            row.command === m.command &&
            row.revision === m.revision &&
            (!discord || s.discordRoute(p, row).state === "active"),
        );
        if (!valid.some((row) => row.id === m.id && row.prompt === m.prompt)) return false;
        if (promoteDiscordThread) {
          if (!storedBinding || !discordId(m.discord_guild)) return false;
          s.db.run(
            "INSERT OR IGNORE INTO discord_threads(root,pairing,channel,guild,revision,activity) VALUES(?,?,?,?,?,?)",
            [
              m.root,
              p.id,
              m.channel,
              m.discord_guild,
              m.revision,
              storedBinding.activity ?? "detailed",
            ],
          );
        }
        for (const row of valid) {
          if (promoteDiscordThread) {
            s.db.run(
              "UPDATE messages SET target=?,command=?,prompt=?,discord_thread=1 WHERE id=? AND pairing=?",
              [target, command, row.id === m.id ? prompt : row.prompt, row.id, p.id],
            );
          } else {
            s.db.run("UPDATE messages SET target=?,command=?,prompt=? WHERE id=? AND pairing=?", [
              target,
              command,
              row.id === m.id ? prompt : row.prompt,
              row.id,
              p.id,
            ]);
          }
          if (discord) s.rememberDiscordIntent(row.id, true);
        }
        return true;
      })
      .immediate();
  };
  if (!previous && (queuedSlash || m.command?.startsWith("view:"))) {
    if (m.command?.startsWith("view:") && m.prompt !== "") return damaged();
    const name = queuedSlash?.[2] ?? m.command!.slice(5);
    const resolved = await resolveCommand(execute, { name, args: m.prompt });
    if (!live()) return claimedInstant ? finish("info", "") : undefined;
    if ("text" in resolved) {
      const legacy =
        "missing" in resolved &&
        dm &&
        queuedSlash?.[1] === "slash" &&
        parseCommand([name, m.prompt].filter(Boolean).join(" "), true, s.network === "slack");
      if (legacy && pinRouting(m.target, legacy.prompt, legacy.command))
        return drain(s, p, client, run, connection, statuses, blockers);
      return finish("info", resolved.text);
    }
    if (resolved.command.kind === "builtin") {
      const detail = dm || (s.network !== "telegram" && (sharing() || privateSlash));
      const text = await instantCommand(execute, resolved.command, s.network, detail, blockers);
      return finish("info", text, null, "", detail);
    }
    if (m.command?.startsWith("view:")) return damaged();
    const prompt = expandCommandPrompt(resolved.command.prompt, resolved.args);
    if (!prompt.trim()) return finish("info", argumentsRequired(resolved.command.name));
    const command = queuedSlash?.[1] + "-prompt:" + resolved.command.name;
    if (!pinRouting(resolved.command.target, prompt, command)) return damaged();
    return drain(s, p, client, run, connection, statuses, blockers);
  }
  if (custom && m.state === "queued" && !previous) {
    const configured = await execute(chatCommands).catch(() => null);
    const command = configured?.find((entry) => entry.name === custom[2]);
    if (command?.kind !== "prompt" || command.target !== m.target) return damaged();
    if (!command.enabled && !recovered)
      return finish("info", "Command /" + command.name + " is disabled.");
  }
  const verifyChannelDestination = async (): Promise<"ok" | "blocked" | "error"> => {
    if (s.network === "slack") {
      const access = await slackChannelAccess();
      return access === "private" ? "ok" : access === "non-private" ? "blocked" : "error";
    }
    if (discord && m.discord_chat) {
      const threadState = await inspectDiscordThread(
        discord,
        m.discord_chat,
        m.discord_guild ?? undefined,
      );
      if (threadState.state !== "thread")
        return threadState.state === "error" ? "error" : "blocked";
      if (threadState.parentId !== m.channel.slice(1)) return "blocked";
      const parentState = await inspectDiscordChannel(
        discord,
        threadState.parentId,
        m.discord_guild ?? undefined,
      );
      return parentState === "text" ? "ok" : parentState === "non-text" ? "blocked" : "error";
    }
    return "ok";
  };
  if (!previous && !dm && channelAddress) {
    if (m.state !== "queued" || !storedBinding || p.friend !== undefined) return damaged();
    const resolved = await execute(resolveChannelTarget(m.prompt, storedBinding.target));
    if (!live()) return;
    if ("text" in resolved) {
      const dest = await verifyChannelDestination();
      if (!live() || dest === "blocked") return finish("blocked", "");
      if (dest === "error") {
        s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [
          Date.now() + 2000,
          m.id,
          p.id,
        ]);
        return;
      }
      return finish("blocked", resolved.text);
    }
    const nextCommand = resolved.target === storedBinding.target ? null : "channel-override";
    const promoteDiscordThread = !!discord && !m.discord_chat && resolved.target.startsWith("@");
    if (promoteDiscordThread && !discordId(m.discord_guild)) return damaged();
    if (!pinRouting(resolved.target, resolved.prompt, nextCommand, promoteDiscordThread))
      return damaged();
    return drain(s, p, client, run, connection, statuses, blockers);
  }
  if (!previous && dm && (address || (!m.target && !m.command))) {
    if (m.state !== "queued") return damaged();
    const input = address && m.target ? m.target + ": " + m.prompt : m.prompt;
    const resolved =
      recovered && address
        ? { target: m.target, prompt: m.prompt }
        : await execute(resolveChatTarget(input, s.paired(p)?.dm ?? null));
    if (!live()) return claimedInstant ? finish("info", "") : undefined;
    if ("text" in resolved) return finish("blocked", resolved.text);
    if (!pinRouting(resolved.target, resolved.prompt, null)) return damaged();
    return drain(s, p, client, run, connection, statuses, blockers);
  }

  if (
    m.previous !== null &&
    (!previous ||
      previous.id !== m.previous ||
      previous.revision !== m.revision ||
      previous.target !== m.target ||
      previous.command !== m.command ||
      previous.anchor !== m.anchor ||
      previous.discord_thread !== m.discord_thread ||
      previous.state === "damaged")
  )
    return damaged();
  if (previous && ["waiting", "queued", "attention"].includes(previous.state)) {
    s.db.run("UPDATE messages SET due=? WHERE id=?", [Date.now() + 1500, m.id]);
    return;
  }
  if (previous?.state === "done" && !previous.task) return damaged();
  if (previous?.state === "info" || previous?.state === "following")
    return finish("info", "Start a new DM with link #12 or resume #12 <prompt>.");
  if (previous?.state === "linked" && previous.task !== null) return damaged();
  if (previous && (previous.state === "stopped" || s.turn(previous.id)?.stop_requested === 1))
    return finish(
      "blocked",
      "Previous turn was stopped. Start a fresh session with /new or new: <request>.",
    );
  if (
    previous &&
    previous.state !== "done" &&
    !(
      previous.state === "linked" &&
      previous.previous === null &&
      previous.command?.startsWith("link #")
    )
  )
    return finish(
      "blocked",
      dm && (s.network === "discord" || s.network === "telegram")
        ? "Previous turn blocked. Check GetTomo locally, or start a fresh session with /new or new: <request>."
        : "Previous turn blocked. Check GetTomo locally and start a new thread.",
    );
  const base = m.task ? m : previous;
  let baseTask: Task | undefined;
  if (base?.task) {
    const id = base.task;
    const conversation = await execute(
      discord
        ? savedDiscordTurn(id, key(s, p, base))
        : Ledger.use((ledger) => ledger.conversation(id)),
    ).catch(() => null);
    const task = conversation?.tasks.find((t) => t.id === id);
    if (
      !task ||
      task.requestId !== key(s, p, base) ||
      task.target !== m.target ||
      (discord &&
        (!ownsDiscordTask(p, task, m.target, key(s, p, base)) ||
          (base === previous && task.status !== "completed")))
    )
      return damaged();
    if (discord && (!base.command || base.command === "channel-override" || custom)) {
      const parentId = (base === m ? previous : s.predecessor(p, base))?.task ?? null;
      const parent = conversation?.tasks.find((entry) => entry.id === parentId);
      const baseScope = parentId === null ? "ask:" + m.target : Friends.resumeScope(parentId);
      const linked =
        conversation && "linkedReplacement" in conversation && conversation.linkedReplacement;
      if (
        task.parentId !== parentId ||
        task.requestScope !== baseScope ||
        (parentId !== null && (!parent || (!sameSession(parent, task) && !linked)))
      )
        return damaged();
    }
    baseTask = task;
  }
  const label = runtimeLabel(
    (await execute(AgentRuntime.use(Effect.succeed)).catch(() => ({ name: "" }))).name,
  );
  const cardTurn =
    !dm &&
    !slash &&
    (m.command === null || channelOverride) &&
    (s.network === "slack" || !!client.edit);
  const reactionChannel =
    thread !== null
      ? m.previous === null
        ? m.channel
        : "C" + thread.root
      : m.discord_chat
        ? "C" + m.discord_chat
        : m.channel;
  const deliveryChannel =
    thread !== null ? "C" + thread.root : m.discord_chat ? "C" + m.discord_chat : m.channel;
  const deliveryThread = thread !== null ? undefined : m.root;
  const markDiscordThreadBlocked = () => {
    if (thread)
      s.db.run(
        "UPDATE discord_threads SET state='blocked' WHERE root=? AND pairing=? AND revision=?",
        [thread.root, thread.pairing, thread.revision],
      );
  };
  const makeDiscordDelivery = (verifyCompleted?: () => Promise<boolean>) => {
    if (!discord) return undefined;
    if (thread) {
      return {
        threadRoot: thread.root,
        verify: async () => {
          const current = s.thread(thread.root);
          if (!current || current.state !== "ready") throw new DeliveryPrecheckError("blocked");
          const check = await verifyReadyDiscordThread(s, p, current, discord, authorized);
          if (check === "error") throw new DeliveryPrecheckError("transient");
          if (check === "blocked") throw new DeliveryPrecheckError("blocked");
          return !verifyCompleted || (await verifyCompleted());
        },
      };
    }
    if (m.discord_chat) {
      return {
        threadRoot: m.root,
        verify: async () => {
          const dest = await verifyChannelDestination();
          if (dest === "error") throw new DeliveryPrecheckError("transient");
          if (dest === "blocked") throw new DeliveryPrecheckError("blocked");
          return !verifyCompleted || (await verifyCompleted());
        },
      };
    }
    return verifyCompleted ? { threadRoot: m.root, verify: verifyCompleted } : undefined;
  };
  const stopRequested = () => cardTurn && s.turn(m.id)?.stop_requested === 1;
  const syncReaction = async (phase: TurnPhase) => {
    if (!cardTurn || !client.react || !live()) return;
    const desired = resolvePhaseReaction(phase, s.network);
    const prev = s.turn(m.id)?.reaction ?? null;
    if (prev === desired) return;
    s.db.run("UPDATE chat_turns SET reaction=? WHERE message=?", [desired, m.id]);
    await client.react(reactionChannel, m.stamp, desired, prev, authorized);
  };
  const syncChecklistCard = async (
    formattedChecklist: string,
    showStop: boolean,
    digest: string,
    identity?: SlackIdentity,
    verifyCompleted?: () => Promise<boolean>,
  ) => {
    const turn = s.turn(m.id);
    if (!turn || !live()) return;
    if (verifyCompleted && !(await verifyCompleted())) return;
    if (turn.card_state === null) {
      const claimed = s.db.run(
        "UPDATE chat_turns SET card_state='posting' WHERE message=? AND card_state IS NULL",
        [m.id],
      );
      if (!claimed.changes) return;
      try {
        const posted = await client.post(
          deliveryChannel,
          formattedChecklist,
          () => authorized() && (!showStop || !stopRequested()),
          deliveryThread,
          makeDiscordDelivery(verifyCompleted),
          true,
          identity,
          showStop ? m.id : null,
        );
        if (posted?.stamp && validCardStamp(posted.stamp)) {
          const hasButton =
            showStop &&
            (s.network !== "slack" || (typeof posted.app === "string" && posted.app.length > 0));
          if (showStop && !hasButton) {
            await client
              .edit?.(deliveryChannel, posted.stamp, formattedChecklist, authorized, true, null)
              .catch(() => false);
          }
          s.db.run(
            "UPDATE chat_turns SET card_state=?,card_channel=?,card_stamp=?,card_app=?,card_digest=?,card_updated=? WHERE message=?",
            [
              hasButton ? "active" : "final",
              deliveryChannel,
              posted.stamp,
              posted.app ?? null,
              digest,
              Date.now(),
              m.id,
            ],
          );
        } else {
          s.db.run("UPDATE chat_turns SET card_state='ambiguous' WHERE message=?", [m.id]);
        }
      } catch (error) {
        if (thread && channelGone(error) && authorized()) markDiscordThreadBlocked();
        s.db.run("UPDATE chat_turns SET card_state=? WHERE message=? AND card_state='posting'", [
          notPosted(error) || channelGone(error) ? null : "ambiguous",
          m.id,
        ]);
      }
      return;
    }
    if (turn.card_state !== "active" || !turn.card_stamp) return;
    if (turn.card_digest === digest) {
      if (!showStop) s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
    if (showStop && Date.now() - turn.card_updated < 1500) {
      const nextDue = turn.card_updated + 1500;
      s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=? AND due>?", [
        nextDue,
        m.id,
        p.id,
        nextDue,
      ]);
      return;
    }
    if (thread && discord) {
      const current = s.thread(thread.root);
      if (!current || current.state !== "ready") {
        if (authorized()) markDiscordThreadBlocked();
        return;
      }
      if ((await verifyReadyDiscordThread(s, p, current, discord, authorized)) !== "ok") return;
    } else if (m.discord_chat && (await verifyChannelDestination()) !== "ok") {
      return;
    }
    await updateChecklist(
      s,
      p,
      m,
      client,
      formattedChecklist,
      showStop,
      digest,
      authorized,
      deliveryChannel,
    );
  };
  const finalizeStop = async (stoppedReport?: TurnReport) => {
    const leadTaskId = stoppedReport?.task.id ?? m.task;
    if (leadTaskId !== null && m.target.startsWith("@"))
      await execute(Friends.cancelPlan(leadTaskId)).catch(() => null);
    const conv =
      leadTaskId !== null
        ? await execute(Ledger.use((l) => l.conversation(leadTaskId))).catch(() => null)
        : null;
    const turnTasks = conv
      ? conv.tasks.filter((t) => t.id === leadTaskId || t.parentId === leadTaskId)
      : stoppedReport
        ? [stoppedReport.task]
        : [];
    const turnTaskIds = turnTasks.map((t) => t.id);
    const revokedCards = s.db
      .transaction(() => {
        s.db.run(
          "UPDATE messages SET state='stopped',due=?,task=?,prompt='' WHERE id=? AND pairing=?",
          [Date.now(), leadTaskId, m.id, p.id],
        );
        const revoked: Array<{ task: number; channel: string; stamp: string }> = [];
        for (const taskId of turnTaskIds) {
          const cards = s.db
            .query<
              {
                token: string;
                task: number;
                channel: string | null;
                stamp: string | null;
                state: string;
              },
              [string, number]
            >(
              "SELECT token,task,channel,stamp,state FROM cards WHERE pairing=? AND task=? AND state IN ('issuing','pending','allow','deny')",
            )
            .all(p.id, taskId);
          for (const card of cards) {
            s.db.run("UPDATE cards SET state='revoked' WHERE token=?", [card.token]);
            if (card.channel && card.stamp)
              revoked.push({ task: card.task, channel: card.channel, stamp: card.stamp });
          }
        }
        return revoked;
      })
      .immediate();
    for (const card of revokedCards) {
      await client
        .resolveCard?.(
          card.channel,
          card.stamp,
          "Task #" + card.task + " · Stopped from Slack thread.",
        )
        .catch(() => undefined);
    }
    const turn = s.turn(m.id);
    if (turn?.card_state === "active" && turn.card_stamp && live()) {
      const stopMembers = m.target.startsWith("@")
        ? await execute(Friends.showGroup(m.target.slice(1)))
            .then(
              ({ group }) => new Set(group.members.filter((name) => !nameProblem("friend", name))),
            )
            .catch(() => new Set<string>())
        : new Set([m.target].filter((name) => !nameProblem("friend", name)));
      const refreshedReport =
        leadTaskId !== null && m.target.startsWith("@")
          ? await execute(Friends.planView(leadTaskId))
              .then((plan) => turnReportFromPlan(plan, turnTasks))
              .catch(() => stoppedReport)
          : stoppedReport;
      const runningIds = turnTasks
        .filter((t) => t.status === "running" || t.status === "needs-attention")
        .map((t) => "#" + t.id);
      const detachedNote = runningIds.length
        ? "\nRunning turn " + runningIds.join(", ") + " detached from this thread."
        : "";
      const detailed = thread
        ? thread.activity === "detailed"
        : storedBinding?.activity !== "summary";
      const baseText = refreshedReport
        ? renderChecklist(refreshedReport, "stopped", stopMembers, label, {
            approvalsEnabled: s.network === "slack" && p.approvals === 1,
            detailed,
            network: s.network,
          })
        : "⏹ Stopped by owner.";
      const formatted = formatChat(baseText + detachedNote, s.network);
      const digest = createHash("sha256")
        .update(formatted + "|0")
        .digest("hex");
      await syncChecklistCard(formatted, false, digest);
    }
    await syncReaction("stopped");
  };
  if (cardTurn) {
    s.db.run("INSERT OR IGNORE INTO chat_turns(message) VALUES(?)", [m.id]);
    if (stopRequested()) return finalizeStop();
  }
  const postFinal = async (
    state: "done" | "blocked",
    task: number | null,
    text: string,
    sharesFinal: boolean,
    identity?: SlackIdentity,
    formatted = true,
    verifyCompleted?: () => Promise<boolean>,
    alreadyClaimed = false,
  ) => {
    const saved = s.turn(m.id);
    if (!saved || saved.stop_requested === 1) return false;
    if (!alreadyClaimed && saved.final_state !== null) {
      if (saved.final_state === "posting")
        s.db.run("UPDATE chat_turns SET final_state='ambiguous' WHERE message=?", [m.id]);
      if (readMessage()?.state !== "damaged") setState(state, task);
      return true;
    }
    let claimed = alreadyClaimed;
    const claim = () => {
      if (stopRequested() || !authorized() || (sharesFinal && !sharing())) return false;
      claimed ||=
        s.db.run(
          "UPDATE chat_turns SET final_state='posting' WHERE message=? AND final_state IS NULL AND stop_requested=0",
          [m.id],
        ).changes === 1;
      return claimed;
    };
    try {
      const posted = await client.post(
        deliveryChannel,
        text,
        claim,
        deliveryThread,
        makeDiscordDelivery(verifyCompleted),
        formatted,
        identity,
      );
      if (stopRequested()) return false;
      if (claimed)
        s.db.run("UPDATE chat_turns SET final_state=? WHERE message=?", [
          posted ? "sent" : "ambiguous",
          m.id,
        ]);
    } catch (error) {
      if (stopRequested()) return false;
      if (thread && channelGone(error) && authorized()) markDiscordThreadBlocked();
      if (!claimed) {
        if (channelGone(error)) {
          setState(thread ? state : "blocked", task);
          return !!thread;
        }
        if (task !== null) {
          setState("waiting", task);
          return false;
        }
      }
      if (claimed && channelGone(error)) {
        if (thread && alreadyClaimed) {
          s.db.run("UPDATE chat_turns SET final_state='ambiguous' WHERE message=?", [m.id]);
          if (readMessage()?.state !== "damaged") setState(state, task);
          return true;
        }
        s.db.run("UPDATE chat_turns SET final_state=NULL WHERE message=?", [m.id]);
        setState("blocked", task);
        return false;
      }
      if (claimed && notPosted(error) && task !== null) {
        s.db.run("UPDATE chat_turns SET final_state=NULL WHERE message=?", [m.id]);
        setState("waiting", task);
        return false;
      }
      if (claimed)
        s.db.run("UPDATE chat_turns SET final_state='ambiguous' WHERE message=?", [m.id]);
    }
    if (readMessage()?.state !== "damaged") setState(state, task);
    return true;
  };
  let expectedSession = baseTask;
  let report: TurnReport;
  try {
    const synthesize = (!dm && m.target.startsWith("@")) || custom ? true : undefined;
    if (thread && discord) {
      if (!(await prepareThread(s, p, thread, discord, live))) return finish("blocked", "");
      if (!cardTurn && m.previous === null && m.task === null)
        await postThread("start", "Team request queued · " + thread.activity + " activity.");
    }
    if (!live()) return finish("blocked", "");
    if (thread && !authorized()) return finish("blocked", "");
    if (cardTurn) {
      const dest = await verifyChannelDestination();
      if (stopRequested()) return finalizeStop();
      if (!authorized() || dest === "blocked") return finish("blocked", "");
      if (dest === "error") {
        s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [
          Date.now() + 2000,
          m.id,
          p.id,
        ]);
        return;
      }
      if (m.state === "queued") await syncReaction("running");
      if (stopRequested()) return finalizeStop();
      if (!authorized()) return finish("blocked", "");
    }
    if (m.command && !custom && !channelOverride) {
      if (!m.channel.startsWith("D")) return damaged();
      const command = continueCommand(s, p, m, previous, execute, requestId, live);
      const outcome = await (discord ? command : command.catch(() => null));
      if (!outcome) return finish("blocked", commandFailure);
      if (!outcome.report)
        return finish(
          "follow" in outcome && outcome.follow && isRunCommand(m.command)
            ? "following"
            : outcome.linked
              ? "linked"
              : "info",
          outcome.text,
        );
      report = outcome.report;
    } else if (m.task) {
      report = await execute(
        Friends.resume({ taskId: m.task, wait: true, timeoutMs: 250, synthesize }),
      );
    } else {
      const options = { prompt: m.prompt, requestId, wait: false, timeoutMs: 1000, synthesize };
      // A restart may leave a queued envelope after the runtime accepted it.
      // Reconcile that exact receipt instead of retrying a failed delivery.
      if (!authorized()) return finish("blocked", "");
      if (recovered) {
        const id = recovered.id;
        const conversation = await execute(savedDiscordTurn(id, requestId));
        const task = conversation?.tasks.find((t) => t.id === id);
        if (
          !task ||
          !ownsDiscordTask(p, task, m.target, requestId) ||
          task.requestScope !== scope ||
          task.parentId !== (previous?.task ?? null) ||
          (baseTask && !sameSession(baseTask, task) && !conversation?.linkedReplacement) ||
          task.prompt !== m.prompt
        )
          return damaged();
        if (!authorized()) return finish("blocked", "");
        expectedSession = task;
        report = await execute(
          Friends.resume({ taskId: task.id, wait: true, timeoutMs: 250, synthesize }),
        );
      } else {
        const threadContext = validMidThread
          ? await client.threadReplies?.(
              m.discord_chat ? "C" + m.discord_chat : m.channel,
              m.root,
              m.stamp,
              p.owner,
              p.bot,
            )
          : undefined;
        if (stopRequested()) return finalizeStop();
        if (!authorized()) return finish("blocked", "");
        report = await execute(
          previous?.task
            ? Friends.resume({ ...options, taskId: previous.task })
            : Friends.ask({
                ...options,
                target: m.target,
                ...(threadContext?.length ? { threadContext } : {}),
              }),
        );
      }
    }
  } catch (error) {
    if (stopRequested()) return finalizeStop();
    if (discord && error instanceof FriendsError && error.code === "blocked") return damaged();
    if (cardTurn) {
      const failureText =
        "Could not confirm this turn. Check gettomo tasks and " + label + " before retrying.";
      const formattedFailure = formatChat(failureText, s.network);
      const digest = createHash("sha256")
        .update(formattedFailure + "|0")
        .digest("hex");
      if (await postFinal("blocked", m.task, formattedFailure, false)) {
        if (s.turn(m.id)?.card_state === "active")
          await syncChecklistCard(formattedFailure, false, digest);
        await syncReaction("blocked");
      } else if (stopRequested()) return finalizeStop();
      return;
    }
    return finish(
      "blocked",
      "Could not confirm this turn. Check gettomo tasks and " + label + " before retrying.",
    );
  }
  if (stopRequested()) {
    return finalizeStop(report);
  }
  if (discord) {
    const task = report.task;
    const target =
      m.command && !custom && !channelOverride ? (readMessage()?.target ?? "") : m.target;
    const final = report.synthesis?.task;
    if (
      !ownsDiscordTask(p, task, target, requestId) ||
      ((!m.command || channelOverride || custom) &&
        (task.requestScope !== scope || task.parentId !== (previous?.task ?? null))) ||
      (m.task !== null && task.id !== m.task) ||
      (expectedSession && !sameSession(expectedSession, task)) ||
      (!target.startsWith("@") && (report.assignments.length > 0 || !!final)) ||
      (final &&
        (!sameSession(task, final) ||
          final.kind !== "synthesis" ||
          final.parentId !== task.id ||
          final.requestScope !== "synthesis:" + task.id ||
          final.requestId !== "final"))
    )
      return damaged();
    if (!live()) return finish("blocked", "", task.id);
  }
  const team = !!discord && report.task.target.startsWith("@");
  const share = sharing() || privateSlash;
  const { state, text, tasks } = summarize(
    report,
    share && !team,
    label,
    !dm ? s.network : undefined,
  );
  const completed = discord ? tasks.filter((task) => task.status === "completed") : [];
  const verifyCompleted = completed.length
    ? async () => {
        const verified = await execute(completedDiscordEvidence(completed)).catch(() => false);
        if (!verified) await damaged();
        return verified;
      }
    : undefined;
  const members =
    team || (cardTurn && report.task.target.startsWith("@"))
      ? await execute(Friends.showGroup(report.task.target.slice(1)))
          .then(
            ({ group }) => new Set(group.members.filter((name) => !nameProblem("friend", name))),
          )
          .catch(() => new Set<string>())
      : cardTurn
        ? new Set([report.task.friend].filter((name) => !nameProblem("friend", name)))
        : new Set<string>();
  if (thread && !cardTurn) {
    if (!live()) return finish("blocked", "", report.task.id);
    // Persist the runtime task first, then attempt updates. On restart a
    // settled task can reproduce its report without re-dispatching its prompt.
    setState(state === "attention" ? "attention" : "waiting", report.task.id);
    const update = teamUpdate(report, state, thread.activity === "detailed", members, label);
    await postThread(update, update, false, verifyCompleted);
    if (state === "done" && share)
      await postThread("final", teamAnswer(report), true, verifyCompleted);
    if (readMessage()?.state !== "damaged") setState(state, report.task.id);
    return;
  }
  const teamText = team
    ? [
        teamUpdate(report, state, true, members, label),
        state === "done" && share ? teamAnswer(report) : "",
      ]
        .filter(Boolean)
        .join("\n")
    : text;
  const identity =
    s.network === "slack" && state !== "blocked"
      ? await resolveSlackIdentity(execute, report.task.friend)
      : undefined;
  const finalTask = report.synthesis?.task ?? report.task;
  const localTaskIds = [
    finalTask.id,
    ...tasks.filter((task) => task.id !== finalTask.id).map((task) => task.id),
  ];
  const commands = localTaskIds.map((id) => "gettomo task " + id).join(", ");
  if (cardTurn) {
    const detailed = thread
      ? thread.activity === "detailed"
      : storedBinding?.activity !== "summary";
    const checklistText = renderChecklist(report, state, members, label, {
      approvalsEnabled: s.network === "slack" && p.approvals === 1,
      detailed,
      network: s.network,
    });
    const formattedChecklist = formatChat(checklistText, s.network);
    const showStop = state === "waiting" || state === "attention";
    const digest = createHash("sha256")
      .update(formattedChecklist + "|" + Number(showStop))
      .digest("hex");
    if (showStop) {
      if (stopRequested()) return finalizeStop(report);
      await syncReaction(state === "attention" ? "attention" : "running");
      if (stopRequested()) return finalizeStop(report);
      setState(state, report.task.id);
      await syncChecklistCard(formattedChecklist, true, digest, identity, verifyCompleted);
    } else if (thread) {
      if (stopRequested()) return finalizeStop(report);
      if (verifyCompleted && !(await verifyCompleted())) return;
      const saved = s.turn(m.id);
      let claimed = false;
      if (saved?.final_state === null) {
        claimed =
          s.db.run(
            "UPDATE chat_turns SET final_state='posting' WHERE message=? AND final_state IS NULL AND stop_requested=0",
            [m.id],
          ).changes === 1;
        if (!claimed && stopRequested()) return finalizeStop(report);
      }
      setState("waiting", report.task.id);
      await syncChecklistCard(formattedChecklist, false, digest, identity, verifyCompleted);
      if (readMessage()?.state === "damaged") return;
      if (state === "done" && share) {
        const answerText = sharedTurnAnswer(report);
        if (answerText) {
          const delivered = await postFinal(
            "done",
            report.task.id,
            answerText,
            true,
            undefined,
            false,
            verifyCompleted,
            claimed,
          );
          if (stopRequested()) return finalizeStop(report);
          if (!delivered) return;
        } else if (claimed) {
          s.db.run("UPDATE chat_turns SET final_state='sent' WHERE message=?", [m.id]);
        }
      } else if (claimed) {
        s.db.run("UPDATE chat_turns SET final_state='sent' WHERE message=?", [m.id]);
      }
      if (readMessage()?.state !== "damaged") setState(state, report.task.id);
      await syncReaction(state === "done" ? "done" : "blocked");
    } else {
      const fullDiscord = s.network === "discord" && share;
      const useSharedAnswer =
        state === "done" && share && (s.network === "slack" || report.task.target.startsWith("@"));
      const rawFinal =
        state === "blocked" ? text : useSharedAnswer ? sharedTurnAnswer(report) : text;
      const limit = s.network === "slack" ? 3500 : s.network === "telegram" ? 2000 : 1900;
      const parts = fullDiscord
        ? [rawFinal]
        : splitChat(
            formatChat(rawFinal, s.network),
            limit,
            1,
            "… Full output locally: " + commands.slice(0, 500),
          );
      const delivered = await postFinal(
        state === "done" ? "done" : "blocked",
        report.task.id,
        parts[0] ?? "",
        state === "done" && share,
        identity,
        !fullDiscord,
        verifyCompleted,
      );
      if (stopRequested()) return finalizeStop(report);
      if (!delivered) return;
      if (readMessage()?.state === "damaged") return;
      const turn = s.turn(m.id);
      if (
        turn?.card_state === "active" ||
        (turn?.card_state === null && state === "done" && report.task.target.startsWith("@"))
      ) {
        await syncChecklistCard(formattedChecklist, false, digest, identity, verifyCompleted);
      }
      await syncReaction(state === "done" ? "done" : "blocked");
    }
  } else {
    await finish(
      state,
      m.channel.startsWith("D") && statuses
        ? await dmStatus(report, state, label, execute)
        : state === m.state
          ? ""
          : custom
            ? promptReport(report, share)
            : teamText,
      report.task.id,
      commands,
      share,
      verifyCompleted,
      identity,
    );
  }
  const destination = s.network === "slack" && !privateSlash ? s.current()?.notify : undefined;
  if (
    destination &&
    destination !== m.channel &&
    !stopRequested() &&
    active(s, p, m) &&
    state !== m.state &&
    state !== "waiting"
  ) {
    const status =
      state === "done"
        ? "completed"
        : state === "attention"
          ? "needs permission in " + label
          : "needs attention in GetTomo";
    await client.post(
      destination,
      "[" + report.task.friend + "] #" + report.task.id + " " + status + ".",
      () => !stopRequested() && active(s, p, m) && s.current()?.notify === destination,
      undefined,
      undefined,
      false,
      identity,
    );
  }
}
