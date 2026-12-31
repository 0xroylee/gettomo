import { chatDmRequired } from "./control.ts";
import { runMonitorCommand } from "./slack-monitors.ts";
import {
  AgentRuntime,
  resolveChannelTarget,
  resolveChatTarget,
  expandCommandPrompt,
  chatCommands,
  Friends,
  FriendsError,
  Ledger,
  nameProblem,
  runtimeLabel,
  turnReportFromPlan,
  type TurnReport,
  type Task,
  type Blocker,
} from "@gettomo/core";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { formatChat, splitChat } from "./format.ts";
import { Effect } from "effect";
import {
  parseCommand,
  isMonitorCommand,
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
import { chatAccess } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import type { SlackIdentity, Transport } from "./socket.ts";
import type { Message, Pairing, Store } from "./state.ts";
import { discordId, readableBinding, validThread } from "./state.ts";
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
import { discordRequestTask, withDiscordEvidence } from "./discord-evidence.ts";
import {
  renderChecklist,
  resolvePhaseReaction,
  sharedTurnAnswer,
  type TurnPhase,
} from "./turn-ux.ts";
import {
  active,
  completedDiscordEvidence,
  enqueue,
  key,
  nextChatMessage,
  ownsDiscordTask,
  privateSlackSlash,
  receive,
  resolveSlackIdentity,
  sameSession,
  savedDiscordTurn,
  scanSlackMention,
  stampPattern,
} from "./bridge-ingress.ts";
import {
  channelGone,
  dmStatus,
  notPosted,
  renderSlackChecklist,
  retryChecklist,
  updateChecklist,
  type LiveStatuses,
} from "./bridge-checklist.ts";

export {
  enqueue,
  nextChatMessage,
  privateSlackSlash,
  receive,
  renderSlackChecklist,
  resolveSlackIdentity,
  scanSlackMention,
  type LiveStatuses,
};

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

// Only the daemon holding the coordinator lock drains this queue. Persist before
// posting. An ambiguous Slack post never replays a coding task or posts twice.
export async function drain(
  s: Store,
  p: Pairing,
  client: Pick<
    Transport,
    "post" | "edit" | "ephemeral" | "channelPrivate" | "channelAccessState" | "threadReplies"
  > &
    Partial<Pick<Transport, "resolveCard" | "react" | "monitorText" | "ownerDmChannel">>,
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
    // Unlike ordinary channel turns, slash answers use this delivery path. Only a
    // confirmed, public answer can supply a channel thread for a linked monitor.
    const publicSlash =
      s.network === "slack" &&
      !dm &&
      slash &&
      !privateSlash &&
      state === "done" &&
      task !== null &&
      sharing();
    if (publicSlash)
      s.db.run(
        "INSERT INTO chat_turns(message,final_state) VALUES(?,'posting') ON CONFLICT(message) DO UPDATE SET final_state='posting'",
        [m.id],
      );
    if (!claimedInstant) setState(state, task);
    if (!text) return;
    if (thread) return postThread(state, text, false, verifyCompleted);
    // Discord splits full channel answers at the transport limit and rechecks the binding per post.
    const fullDiscord = s.network === "discord" && !dm && sharing();
    const limit = s.network === "slack" ? 3500 : 1900;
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
        if (
          i === 0 &&
          publicSlash &&
          posted?.channel === m.channel &&
          stampPattern.test(posted.stamp) &&
          sharing()
        ) {
          if (native)
            s.db.run("UPDATE messages SET anchor=? WHERE pairing=? AND id=?", [
              posted.stamp,
              p.id,
              m.id,
            ]);
          s.db.run("UPDATE chat_turns SET final_state='sent' WHERE message=?", [m.id]);
        }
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
      if (s.network === "slack" && !dm && slash && args[0] === "done")
        s.db.run(
          "UPDATE chat_turns SET final_state='ambiguous' WHERE message=? AND final_state='posting'",
          [m.id],
        );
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
    if (s.network === "slack" && isMonitorCommand(m.command)) {
      try {
        const verified = await client.ownerDmChannel?.(p.owner).catch(() => null);
        if (!live()) return;
        if (verified !== m.channel) {
          await client.ephemeral?.(m.channel, p.owner, chatDmRequired, live).catch(() => undefined);
          return;
        }
        const reply = await runMonitorCommand(s, p, m, execute);
        if (reply)
          await client
            .monitorText?.(m.channel, reply, live, { thread: m.root })
            .catch(() => undefined);
      } finally {
        await finish("info", "");
      }
      return;
    }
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
      const detail = dm || sharing() || privateSlash;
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
      dm && s.network === "discord"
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
              "SELECT token,task,channel,stamp,state FROM cards WHERE pairing=? AND task=? AND state IN ('issuing','pending','allow','deny','expired','refresh')",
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
      const limit = s.network === "slack" ? 3500 : 1900;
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
}
