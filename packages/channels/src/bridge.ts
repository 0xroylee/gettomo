import {
  AgentRuntime,
  chatName,
  resolveChatTarget,
  expandCommandPrompt,
  parseChatTargetPrefix,
  chatCommands,
  chatRole,
  ASSIGNMENT_FENCE,
  FriendRegistry,
  Friends,
  FriendsError,
  Ledger,
  nameProblem,
  resolveFriendAvatar,
  runtimeLabel,
  type TurnReport,
  type Task,
  type Blocker,
} from "@gettomo/core";
import { setTimeout as sleep } from "node:timers/promises";
import { isPairingCodeDmText } from "./pairing-code.ts";
import { formatChat, splitChat } from "./format.ts";
import { Effect } from "effect";
import {
  parseCommand,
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
import { BotRequestError, DiscordDMUnavailable, discordDMRetryMs, type api } from "./bot-api.ts";
import { prepareThread, teamAnswer, teamUpdate, threadUpdate } from "./discord-turn.ts";
import {
  discordRequestTask,
  discordTaskEvidence,
  withDiscordEvidence,
} from "./discord-evidence.ts";

const stampPattern = /^\d{1,16}\.\d{1,9}$/;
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
  const icon = resolveFriendAvatar(friend, profile?.preset, profile?.avatar);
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
    s.thread(m.root) ||
    turn.requestId !== key(s, p, m) ||
    turn.target !== m.target ||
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
    s.network === "discord" ? s.discordRoute(p, m).state === "active" : active(s, p, m);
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
  control: (channel: string, stamp: string, prompt: string, addressed: boolean) => boolean,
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
  if (channel.startsWith("D") && thread === undefined && isPairingCodeDmText(text)) return;
  const mention = "<@" + p.bot + ">";
  const trimmed = text.trim();
  const addressed = trimmed.startsWith(mention);
  const root =
    typeof thread === "string" && channel.startsWith("D")
      ? (s.db
          .query<{ root: string }, [string, string, string]>(
            "SELECT root FROM messages WHERE pairing=? AND channel=? AND previous IS NULL AND anchor=? AND command LIKE 'native-prompt:%'",
          )
          .get(p.id, channel, thread)?.root ?? thread)
      : (thread ?? ts);
  const prompt = addressed ? trimmed.slice(mention.length) : trimmed;
  if (thread === undefined && control(channel, ts, prompt, addressed)) return;
  return enqueue(s, p, channel, ts, root, prompt, addressed);
}

// Every transport authenticates its own envelope before entering the shared queue.
type DiscordIngress = {
  guild: string;
  thread: boolean;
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
) {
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
        !!s.binding("C" + channel.slice(1)) ||
        !!s.thread(channel.slice(1))
      : !discordId(discord.guild) || !binding)
  )
    return;
  let prompt = text.trim();
  if (!prompt && !native) return;
  const revision = access.revision;
  const previous = s.db
    .query<Message, [string, string, string]>(
      "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
    )
    .get(p.id, channel, root);
  let target = previous?.target;
  let command = previous?.command ?? null;
  let implicit = false;
  if (previous) {
    // Process distinct replies in arrival order. Slack may redeliver an
    // older event after a newer one. The unique message key handles repeats.
    if (
      previous.revision !== revision ||
      (discord && s.discordRoute(p, previous).state !== "active")
    )
      return;
  } else {
    // A reply in an unrelated thread must never start a new task.
    if (root !== ts || (!dm && !addressed)) return;
    const invocation = p.friend === undefined ? (native ?? chatInvocation(prompt, dm)) : null;
    const parsed =
      !invocation && p.friend === undefined
        ? parseCommand(prompt, dm, s.network === "slack")
        : null;
    if (invocation && p.friend === undefined) {
      target = binding?.target;
      command = (native ? "native:" : "slash:") + invocation.name;
      prompt = invocation.args;
    } else if (p.friend !== undefined) {
      target = p.friend;
    } else if (parsed) {
      if (!dm) return;
      command = parsed.command;
      prompt = parsed.prompt;
    } else if (dm) {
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
        implicit = true;
        if (paired.suggestions === 1) command = "suggest";
        else target = paired.dm ?? "";
      }
    } else target = binding!.target;
  }
  const thread = !!discord && !dm && !!target?.startsWith("@") && !previous && !command;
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
    return (
      s.db.run(
        `INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,previous,command,anchor)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pairing,channel,stamp) DO NOTHING`,
        args,
      ).changes > 0
    );
  }
  return s.db
    .transaction(() => {
      if (!s.db.run("INSERT OR IGNORE INTO discord_events VALUES(?)", [ts]).changes) return;
      const id = s.nextDiscordMessageId();
      const queued = s.db.run(
        `INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,previous,command,anchor,discord_thread,discord_via,discord_ref,discord_dm)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pairing,channel,stamp) DO NOTHING`,
        [
          id,
          ...args,
          Number(thread || discord.thread),
          discord.reference?.via ?? (discord.thread ? "thread" : implicit ? "implicit" : "direct"),
          discord.reference?.stamp ?? null,
          discord.verifiedDM ?? null,
        ],
      );
      if (queued.changes) s.rememberDiscordIntent(id);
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
      .map((t) => t.result?.split("```" + ASSIGNMENT_FENCE)[0]?.trim())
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

/** Slack answered and refused the request, so the message was definitely not posted. */
const notPosted = (error: unknown) => {
  const detail = error as { code?: unknown; data?: { error?: unknown } } | null;
  if (detail?.code === "slack_webapi_rate_limited_error") return true;
  // A server error can arrive after Slack accepted the message.
  if (detail?.code !== "slack_webapi_platform_error") return false;
  const reason = detail.data?.error;
  return reason === "channel_not_found" || reason === "not_in_channel" || reason === "ratelimited";
};

// Only the daemon holding the coordinator lock drains this queue. Persist before
// posting. An ambiguous Slack post never replays a coding task or posts twice.
export async function drain(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "post" | "edit" | "ephemeral" | "channelPrivate">,
  run: Execute,
  connection?: { call: ReturnType<typeof api>; dmChannel: () => Promise<string> },
  statuses?: LiveStatuses,
  blockers: readonly Blocker[] = [],
  selected?: Message,
) {
  const m = selected ?? nextChatMessage(s, p);
  if (!m) return;
  const discord = connection?.call;
  if (discord && !s.paired(p)) return;
  const dm = m.channel.startsWith("D");
  const queuedSlash = pendingSlash(m.command);
  const custom = promptSlash(m.command);
  const address = m.command === "address";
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
      ((!m.command || custom || address) && row.target !== m.target) ||
      row.discord_thread !== m.discord_thread ||
      row.discord_ref !== m.discord_ref ||
      row.discord_dm !== m.discord_dm ||
      row.discord_via !== m.discord_via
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
      binding.target === row.target &&
      binding.revision === now.revision &&
      binding.activity === now.activity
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
        const posted = await client.post(
          m.channel,
          part,
          allowed,
          reference,
          verifyCompleted ? { verify: verifyCompleted } : undefined,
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
  if (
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
    (!!custom && (!m.target || (m.state === "queued" && !m.prompt.trim()))) ||
    (dm && s.damagedDM(p)) ||
    (storedBinding && !readableBinding(storedBinding, s.network)) ||
    (m.stamp === m.root) !== (m.previous === null) ||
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
        (m.command && !custom && !address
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
  if (
    slash &&
    !dm &&
    s.network === "slack" &&
    !(await client.channelPrivate?.(m.channel).catch(() => false))
  )
    return finish("blocked", "");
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
  const pinRouting = (target: string, prompt: string, command: string | null) => {
    if (
      !live() ||
      (recovered && (!address || target !== recovered.target || prompt !== recovered.prompt))
    )
      return false;
    return s.db
      .transaction(() => {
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
        for (const row of valid) {
          s.db.run("UPDATE messages SET target=?,command=?,prompt=? WHERE id=? AND pairing=?", [
            target,
            command,
            row.id === m.id ? prompt : row.prompt,
            row.id,
            p.id,
          ]);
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
      "Previous turn blocked. Check GetTomo locally and start a new thread.",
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
    if (discord && (!base.command || custom)) {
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
  let expectedSession = baseTask;
  let report: TurnReport;
  try {
    const team = !!discord && m.target.startsWith("@");
    const synthesize = team || custom ? true : undefined;
    if (thread && discord) {
      if (!(await prepareThread(s, p, thread, discord, live))) return finish("blocked", "");
      if (m.previous === null && m.task === null)
        await postThread("start", "Team request queued · " + thread.activity + " activity.");
    }
    if (!live()) return finish("blocked", "");
    if (thread && !authorized()) return finish("blocked", "");
    if (m.command && !custom) {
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
      } else
        report = await execute(
          previous?.task
            ? Friends.resume({ ...options, taskId: previous.task })
            : Friends.ask({ ...options, target: m.target }),
        );
    }
  } catch (error) {
    if (discord && error instanceof FriendsError && error.code === "blocked") return damaged();
    return finish(
      "blocked",
      "Could not confirm this turn. Check gettomo tasks and " + label + " before retrying.",
    );
  }
  if (discord) {
    const task = report.task;
    const target = m.command && !custom ? (readMessage()?.target ?? "") : m.target;
    const final = report.synthesis?.task;
    if (
      !ownsDiscordTask(p, task, target, requestId) ||
      ((!m.command || custom) &&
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
  const members = team
    ? await execute(Friends.showGroup(report.task.target.slice(1)))
        .then(({ group }) => new Set(group.members.filter((name) => !nameProblem("friend", name))))
        .catch(() => new Set<string>())
    : new Set<string>();
  if (thread) {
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
    localTaskIds.map((id) => "gettomo task " + id).join(", "),
    share,
    verifyCompleted,
    identity,
  );
  const destination = s.network === "slack" && !privateSlash ? s.current()?.notify : undefined;
  if (
    destination &&
    destination !== m.channel &&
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
      () => active(s, p, m) && s.current()?.notify === destination,
      undefined,
      undefined,
      false,
      identity,
    );
  }
}
