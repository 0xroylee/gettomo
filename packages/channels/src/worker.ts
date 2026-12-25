import {
  chatDmRequired,
  claimControlStamp,
  executeChatControl,
  ingressControl,
  makeControlQueue,
  type ControlQueue,
  parseChatControl,
  unboundChannelHint,
} from "./control.ts";
import {
  AgentRuntime,
  type Blocker,
  dailyBriefing,
  expandCommandPrompt,
  briefingText,
  runtimeLabel,
} from "@gettomo/core";
import { Effect } from "effect";
import { acceptAction, approvalLoop, slackTaskStopCheck } from "./approvals.ts";
import { setTimeout as schedule, clearTimeout as cancel } from "node:timers";
import { createHash } from "node:crypto";
import { chatAccess, chatPairing } from "./chat-access.ts";
import { existsSync } from "node:fs";
import {
  drain,
  drainInstant,
  receive,
  enqueue,
  announceStall,
  nextChatMessage,
  privateSlackSlash,
  resolveSlackIdentity,
  type LiveStatuses,
} from "./bridge.ts";
import { type Execute, socket } from "./config.ts";
import { chatInvocation, instantCommand, resolveCommand, argumentsRequired } from "./commands.ts";
import { formatChat } from "./format.ts";
import type { SlashAck, Transport } from "./socket.ts";
import { openStore, pathFor, type Store, type Pairing, type Message } from "./state.ts";

type NextEvent = (
  cursor: number,
  since: number,
) => { id: number; friend: string; task: number; kind: string } | null;

async function notify(
  s: Store,
  p: Pairing,
  client: Transport,
  execute: Execute,
  next: NextEvent,
  label: string,
) {
  if (!p.notify) return;
  const event = next(p.cursor, p.since);
  if (!event) return;
  const claimed = s.db
    .query("UPDATE pairing SET cursor=? WHERE id=? AND notify=? AND since=? AND cursor=?")
    .run(event.id, p.id, p.notify, p.since, p.cursor);
  if (!claimed.changes) return;
  const turn = s.db
    .query<Pick<Message, "channel" | "revision" | "command" | "state">, [string, number]>(
      "SELECT channel,revision,command,state FROM messages WHERE pairing=? AND task=?",
    )
    .get(p.id, event.task);
  const isStopped = await slackTaskStopCheck(s, p, execute, event.task);
  if (isStopped()) return;
  // Slack tasks announce their confirmed outcome in drain. A directory
  // transition can precede settlement and its action can change twice.
  if (
    turn &&
    (event.kind !== "stalled" || turn.channel === p.notify || privateSlackSlash(s, p, turn))
  )
    return;
  if (
    event.kind === "stalled" &&
    s.db
      .query("SELECT 1 FROM notices WHERE pairing=? AND task=? AND channel=?")
      .get(p.id, event.task, p.notify)
  )
    return;
  const detail =
    event.kind === "stalled"
      ? "has no reported progress. Inspect the session in " + label
      : event.kind === "permission"
        ? "needs permission in " + label
        : event.kind === "idle"
          ? "is idle. Check the reply locally"
          : "needs attention in " + label;
  const identity =
    event.kind === "error" || event.kind === "unavailable" || event.kind === "blocked"
      ? undefined
      : await resolveSlackIdentity(execute, event.friend);
  await client.post(
    p.notify,
    "[" + event.friend + "] #" + event.task + " " + detail + ".",
    () => {
      const now = s.current();
      return !isStopped() && now?.id === p.id && now.notify === p.notify && now.since === p.since;
    },
    undefined,
    undefined,
    false,
    identity,
  );
}

const pad = (n: number) => String(n).padStart(2, "0");

// Use local calendar dates so a repeated hour cannot send twice. Claim before
// posting: after a lost acknowledgement we cannot safely repeat the DM.
export async function sendBriefing(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "direct">,
  execute: Execute,
  stopped: () => boolean,
) {
  if (!p.briefing) return;
  const now = new Date();
  const day = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-");
  if (
    (p.lastBriefing && p.lastBriefing >= day) ||
    pad(now.getHours()) + ":" + pad(now.getMinutes()) < p.briefing
  )
    return;
  const report = await execute(dailyBriefing).catch(() => null);
  if (!report || stopped() || s.current()?.id !== p.id) return;
  const claimed = s.db
    .query(`UPDATE pairing SET lastBriefing=? WHERE id=? AND owner=? AND briefing=?
    AND (lastBriefing IS NULL OR lastBriefing<?)`)
    .run(day, p.id, p.owner, p.briefing, day);
  if (claimed.changes) await client.direct(p.owner, briefingText(report));
}

function formatSlackControl(p: Pairing, text: string) {
  return formatChat(text, "slack").replaceAll("&lt;@" + p.bot + "&gt;", "<@" + p.bot + ">");
}

export async function within<T>(operation: Promise<T>, milliseconds: number) {
  let clear: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<undefined>((resolve) => {
        const timer = schedule(resolve, milliseconds);
        clear = () => cancel(timer);
      }),
    ]);
  } finally {
    clear?.();
  }
}

async function slashCommand(
  s: Store,
  p: Pairing,
  client: Transport,
  execute: Execute,
  blockers: readonly Blocker[],
  body: Record<string, unknown>,
  ack: SlashAck,
  connected: () => boolean,
  wake: () => void,
  enqueueControl: ControlQueue,
) {
  const {
    team_id: team,
    user_id: user,
    channel_id: channel,
    command,
    text,
    trigger_id: trigger,
  } = body;
  if (
    !connected() ||
    !chatPairing(s, p) ||
    team !== p.team ||
    user !== p.owner ||
    typeof channel !== "string" ||
    !/^[DCG][A-Z0-9]+$/.test(channel) ||
    typeof command !== "string" ||
    !command.startsWith("/")
  )
    return ack();
  const ephemeral = (message: string) =>
    ack({ response_type: "ephemeral", text: formatChat(message, "slack") });
  const dm = channel.startsWith("D");
  const args = typeof text === "string" ? text : "";
  const control =
    p.friend === undefined
      ? parseChatControl(command + " " + args, { dm, addressed: true, network: "slack" })
      : null;
  if (control) {
    if (body["is_ext_shared_channel"]) return ack();
    const authorized = () => connected() && !!chatPairing(s, p);
    if (typeof trigger !== "string" || !trigger)
      return ephemeral("Could not identify this command. Please retry.");
    const stamp = "native:" + createHash("sha256").update(trigger).digest("hex");
    if (!claimControlStamp(s, p, channel, stamp)) return ack();
    let verifiedDm = false;
    const operation = enqueueControl(async () => {
      if (!authorized()) return null;
      if (dm) {
        verifiedDm = (await client.ownerDmChannel?.(p.owner).catch(() => null)) === channel;
        if (!verifiedDm) return chatDmRequired;
      } else if (!(await client.channelPrivate?.(channel).catch(() => false))) return null;
      return executeChatControl(s, p, channel, control, execute, client, authorized);
    }).catch(() => "Could not run this command. Check the bot's connection and permissions.");
    const result = await within(operation, 1500);
    if (result !== undefined)
      return result && authorized()
        ? ack({ response_type: "ephemeral", text: formatSlackControl(p, result) })
        : ack();
    await ack();
    const message = await operation;
    if (!message || !authorized()) return;
    if (verifiedDm)
      await client.post(
        channel,
        formatSlackControl(p, message),
        authorized,
        undefined,
        undefined,
        true,
      );
    else
      await client.ephemeral?.(
        channel,
        p.owner,
        formatSlackControl(p, message),
        authorized,
        undefined,
        true,
      );
    return;
  }
  if (dm && s.damagedDM(p)) return ephemeral("Repair the damaged DM setting locally.");
  const access = chatAccess(s, p, channel);
  const share = access?.share === true;
  const authorized = () => {
    if (!connected() || !access) return false;
    const current = chatAccess(s, p, channel, access.revision);
    return !!current && (!share || current.share);
  };
  if (!dm && !access && s.binding(channel))
    return ephemeral("Repair this channel's unreadable binding locally.");
  const invocation = chatInvocation(command === "/tomo" ? command + " " + args : command, true);
  if (!invocation) return ephemeral("Unknown command. Try /tomo help.");
  const resolved = await resolveCommand(execute, invocation);
  if (!connected() || !chatPairing(s, p)) return ack();
  if ("text" in resolved) return ephemeral(resolved.text);
  if (resolved.command.kind === "builtin") {
    const detail = dm || authorized();
    const privacy = share && !dm ? client.channelPrivate?.(channel).catch(() => false) : undefined;
    const verified = privacy ? within(privacy, 1500) : undefined;
    const content = await instantCommand(execute, resolved.command, "slack", detail, blockers);
    if (!connected() || !chatPairing(s, p)) return ack();
    if (!dm && detail && !authorized())
      return ephemeral("This channel binding changed. Please retry.");
    if (!verified) return ephemeral(content);
    const channelPrivate = await verified;
    if (channelPrivate === false)
      return ephemeral("This channel is no longer private to the workspace.");
    if (!authorized()) return ephemeral("This channel binding changed. Please retry.");
    if (channelPrivate)
      return ack({ response_type: "in_channel", text: formatChat(content, "slack") });
    // The privacy check can finish after Slack's acknowledgement deadline.
    await ack();
    if ((await privacy) && authorized()) await client.post(channel, content, authorized);
    return;
  }
  if (!access || !authorized())
    return ephemeral("Bind this channel first or run this command in a DM.");
  if (
    dm &&
    (await within(
      client.ownerDmChannel?.(p.owner).catch(() => null) ?? Promise.resolve(null),
      1500,
    )) !== channel
  )
    return ephemeral(chatDmRequired);
  if (!authorized()) return ack();
  const promptArgs = command === "/tomo" ? resolved.args : args;
  if (!expandCommandPrompt(resolved.command.prompt, promptArgs).trim())
    return ephemeral(argumentsRequired(resolved.command.name));
  if (typeof trigger !== "string" || !trigger)
    return ephemeral("Could not identify this command. Please retry.");
  const stamp = "native:" + createHash("sha256").update(trigger).digest("hex");
  const queued = enqueue(s, p, channel, stamp, stamp, "", true, undefined, {
    name: resolved.command.name,
    args: promptArgs,
    revision: access.revision,
  });
  await ack();
  if (queued) wake();
}

export function startSlack(
  home: string,
  execute: Execute,
  next: NextEvent,
  blockers: () => readonly Blocker[] | null,
) {
  const enqueueControl = makeControlQueue();
  const statuses: LiveStatuses = new Map();
  const approvals = approvalLoop(() => (stopped ? [] : blockers()));
  let store: Store | undefined;
  let client: Transport | undefined;
  let pairing: string | undefined;
  let stopped = false;
  let retry = 0;
  let current: Promise<void> | undefined;
  let instant: Promise<void> | undefined;
  const disconnect = async () => {
    const old = client;
    client = undefined;
    pairing = undefined;
    statuses.clear();
    await old?.disconnect().catch(() => undefined);
  };
  async function tick() {
    if (!store && (Date.now() < retry || !existsSync(pathFor(home)))) return;
    const s = (store ??= openStore(home));
    const p = s.current();
    if (pairing !== p?.id) await disconnect();
    if (!p || stopped || Date.now() < retry) return;
    try {
      if (!client) {
        const transport = await socket({ botToken: p.botToken, appToken: p.appToken });
        if (stopped) return;
        client = transport;
        pairing = p.id;
        const identity = await transport.identity();
        if (identity.team !== p.team || identity.bot !== p.bot)
          throw new Error("Unexpected Slack identity");
        if (stopped || s.current()?.id !== p.id) return;
        const onEnqueue = () => wake({ store: s, pairing: p, client: transport });
        const connected = () => !stopped && client === transport;
        const authorized = () => connected() && !!chatPairing(s, p);
        await transport.listen(
          (body) => {
            if (!connected()) return;
            if (
              receive(s, p, body, (channel, stamp, prompt, addressed, controlAddressed) => {
                const pendingControl = ingressControl(
                  s,
                  p,
                  channel,
                  stamp,
                  prompt,
                  addressed,
                  (control) =>
                    enqueueControl(async () => {
                      if (!authorized()) return;
                      const dm = channel.startsWith("D");
                      if (dm) {
                        const verified = await transport
                          .ownerDmChannel?.(p.owner)
                          .catch(() => null);
                        if (verified !== channel) {
                          await transport.ephemeral?.(channel, p.owner, chatDmRequired, authorized);
                          return;
                        }
                      } else if (!(await transport.channelPrivate?.(channel))) return;
                      if (!authorized()) return;
                      const message = control
                        ? await executeChatControl(
                            s,
                            p,
                            channel,
                            control,
                            execute,
                            transport,
                            authorized,
                          )
                        : await unboundChannelHint(s, p, channel, execute);
                      if (dm)
                        await transport.post(
                          channel,
                          formatSlackControl(p, message),
                          authorized,
                          undefined,
                          undefined,
                          true,
                        );
                      else
                        await transport.ephemeral?.(
                          channel,
                          p.owner,
                          formatSlackControl(p, message),
                          authorized,
                          undefined,
                          true,
                        );
                    }),
                  controlAddressed,
                );
                if (pendingControl) void pendingControl().catch(() => undefined);
                return !!pendingControl;
              })
            )
              onEnqueue();
          },
          (body) => {
            if (!stopped && client === transport && acceptAction(s, p, body)) onEnqueue();
          },
          (body, ack) => {
            // The handler ACKs as soon as a prompt has been authorized.
            let acknowledged = false;
            const once: SlashAck = async (response) => {
              if (acknowledged) return;
              acknowledged = true;
              await ack(response);
            };
            void slashCommand(
              s,
              p,
              transport,
              execute,
              blockers() ?? [],
              body,
              once,
              () => !stopped && client === transport,
              onEnqueue,
              enqueueControl,
            ).catch(() => undefined);
            return Promise.resolve();
          },
        );
        s.db.run("UPDATE pairing SET problem=NULL WHERE id=?", [p.id]);
      }
      if (stopped || s.current()?.id !== p.id) return;
      if (Date.now() - p.heartbeat > 5000)
        s.db.run("UPDATE pairing SET heartbeat=? WHERE id=?", [Date.now(), p.id]);
      const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
      await approvals(s, p, client, execute);
      if (stopped || s.current()?.id !== p.id) return;
      await drain(s, p, client, execute, undefined, statuses, blockers() ?? []);
      if (nextChatMessage(s, p)) pending = true;
      if (!stopped) {
        for (const alert of blockers() ?? []) {
          if (alert.kind === "stalled") await announceStall(s, p, client, execute, alert);
        }
      }
      if (!stopped) await notify(s, p, client, execute, next, label);
      if (!stopped) await sendBriefing(s, p, client, execute, () => stopped);
    } catch {
      retry = Date.now() + 10000;
      s.db.run("UPDATE pairing SET heartbeat=0,problem=? WHERE id=?", [
        "Slack connection or delivery failed. Check tokens and channel membership.",
        p.id,
      ]);
      await disconnect();
    }
  }
  let pending = false;
  function wake(enqueued?: { store: Store; pairing: Pairing; client: Transport }) {
    if (stopped) return;
    if (current) {
      pending = true;
      if (enqueued && !instant) {
        const { store: saved, pairing: owner, client: transport } = enqueued;
        instant = drainInstant(
          saved,
          owner,
          transport,
          execute,
          blockers() ?? [],
          () => !stopped && client === transport,
        )
          .catch(() => undefined)
          .finally(() => {
            instant = undefined;
          });
      }
      return;
    }
    current = tick()
      .catch(async () => {
        retry = Date.now() + 10000;
        await disconnect();
        await instant;
        store?.close();
        store = undefined;
      })
      .finally(async () => {
        await instant;
        current = undefined;
        const rerun = pending;
        pending = false;
        if (rerun) wake();
      });
  }
  const timer = setInterval(() => {
    if (!current) wake();
  }, 400);
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (pairing) store?.db.run("UPDATE pairing SET heartbeat=0 WHERE id=?", [pairing]);
    await disconnect();
    await current;
    store?.close();
  };
}
