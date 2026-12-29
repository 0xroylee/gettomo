import { connectPlugins, routePlugin, type PluginBridge } from "./plugin-dm.ts";
import {
  discordControlContext,
  chatThreadRefusal,
  claimControlStamp,
  configureChannelFailure,
  executeChatControl,
  makeControlQueue,
  parseChatControl,
  parseActivityControl,
  type ControlQueue,
  unboundChannelHint,
} from "./control.ts";
import {
  activityDmOnly,
  activityExpired,
  activityUnavailable,
  activityOwnerOnly,
  activityPrimary,
  activityRefusal,
  activityToken,
  makeActivityControl,
  type ActivityControl,
} from "./activity-control.ts";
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
import { drain, drainInstant, nextChatMessage, type LiveStatuses } from "./bridge.ts";
import { chatAccess, chatPairing } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import {
  openStore,
  pathFor,
  readableBinding,
  type Message,
  type Store,
  type Pairing,
  type Network,
} from "./state.ts";
import { sendBriefing, within } from "./worker.ts";
import { gateway } from "./gateway.ts";
import {
  DiscordDMUnavailable,
  identify,
  inspectDiscordChannel,
  api,
  record,
  snowflake,
  numeric,
  type Data,
} from "./bot-api.ts";
import { parseStopCustomId, STOP_ACTION_ID } from "./turn-ux.ts";
import { poll, receiveDiscord, type ContextWriter, type ControlHandler } from "./bot-ingress.ts";
import { enqueue } from "./bridge-ingress.ts";
import {
  activityOutput,
  discordActivityPayload,
  discordDM,
  markActive,
  output,
  verifyDiscordOwnerDm,
} from "./bot-output.ts";

type Bot = Exclude<Network, "slack">;

export function startBot(
  network: Bot,
  home: string,
  execute: Execute,
  blockers: () => readonly Blocker[] | null,
  cachedBlockers?: () => readonly Blocker[],
  plugins?: PluginBridge,
) {
  const viewBlockers = cachedBlockers ?? (() => blockers() ?? []);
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
          worker = botWorker(s, p, execute, viewBlockers, wake, enqueueControl, plugins);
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
const freshConversation = {
  name: "new",
  description: "Start a fresh conversation",
  kind: "prompt",
} as const;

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
  enqueueIngress: ControlQueue,
  activity: ActivityControl,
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
  const original = "webhooks/" + app + "/" + token + "/messages/@original";
  const edit = (text: string) => call(original, interactionMessage(text, 4), "PATCH");
  const member = record(d["member"]);
  const user = record(member["user"] ?? d["user"]);
  if (d["type"] === 3) {
    const data = record(d["data"]);
    const customId = data["custom_id"];
    if (
      data["component_type"] === 2 &&
      typeof customId === "string" &&
      activityToken.test(customId)
    ) {
      if (snowflake(user["id"]) !== p.owner || user["bot"] || user["system"])
        return reply(activityOwnerOnly);
      const metadata = record(d["channel"]);
      const chat = snowflake(d["channel_id"] ?? metadata["id"]);
      const message = record(d["message"]);
      const author = record(message["author"]);
      const stamp = snowflake(message["id"]);
      if (
        !chat ||
        !stamp ||
        snowflake(author["id"]) !== p.bot ||
        author["bot"] !== true ||
        (d["application_id"] !== undefined && snowflake(d["application_id"]) !== app)
      )
        return reply(activityExpired);
      const authorized = () => connected() && !!chatPairing(s, p) && p.friend === undefined;
      const ready = Promise.withResolvers<void>();
      const ackState = Promise.withResolvers<"immediate" | "deferred" | "failed">();
      const operation = enqueueControl(async () => {
        const state = await verifyDiscordOwnerDm(
          s,
          p,
          chat,
          dmChannel,
          snowflake(d["guild_id"]),
          d["context"],
          metadata["type"],
        );
        const refusal = activityRefusal(
          p.friend === undefined,
          !!message["message_reference"],
          state,
        );
        const result = refusal ?? (await activity.click("D" + chat, stamp, customId, authorized));
        ready.resolve();
        const acknowledged = await ackState.promise;
        if (acknowledged === "failed" || !connected() || !chatPairing(s, p)) return;
        if (typeof result === "string") {
          if (acknowledged === "immediate") await reply(result);
          else await call("webhooks/" + app + "/" + token, interactionMessage(result, 68));
          return;
        }
        if (!result || !authorized()) {
          if (acknowledged === "immediate") await callback(6);
          return;
        }
        if (acknowledged === "immediate") await callback(7, discordActivityPayload(result.card));
        else await call(original, discordActivityPayload(result.card), "PATCH");
        result.commit(stamp);
      });
      // Serialize through the outbound edit, while still acknowledging clicks
      // that wait behind another card mutation.
      const rendered = await within(
        Promise.race([ready.promise, operation]).then(() => true),
        1500,
      );
      if (rendered) ackState.resolve("immediate");
      else {
        try {
          await callback(6);
          ackState.resolve("deferred");
        } catch (error) {
          ackState.resolve("failed");
          throw error;
        }
      }
      await operation;
      return;
    }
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
  const data = record(d["data"]);
  const name = data["name"];
  if (typeof name !== "string") return;
  const options = data["options"];
  const args = Array.isArray(options)
    ? record(options.find((o) => record(o)["name"] === "args"))["value"]
    : "";
  const command = "/" + name + (typeof args === "string" ? " " + args : "");
  const activityRequest = parseActivityControl(command);
  if (p.friend !== undefined && !activityRequest) return;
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
  const invocation = chatInvocation(
    "/" + name + (name === "tomo" && typeof args === "string" ? " " + args : ""),
    true,
  );
  const control = parseChatControl(command, {
    dm: dm || privateContext,
    addressed: true,
    network: "discord",
  });
  if (
    dm &&
    !s.thread(chat) &&
    (metadata["type"] === undefined || metadata["type"] === 1) &&
    routePlugin(s, p, destination, "native:" + id, command)
  )
    return reply("Checking the private plugin request.");
  if (activityRequest) {
    if (!claimControlStamp(s, p, destination, "native:" + id)) return;
    const authorized = () => connected() && !!chatPairing(s, p) && p.friend === undefined;
    const operation = enqueueControl(async () => {
      const state = await verifyDiscordOwnerDm(
        s,
        p,
        chat,
        dmChannel,
        guild,
        d["context"],
        metadata["type"],
      );
      return (
        activityRefusal(p.friend === undefined, !!s.thread(chat), state) ??
        (await activity.open("D" + chat, activityRequest, authorized))
      );
    });
    const opened = activityRequest.action === "inbox" ? "Inbox opened." : "Activity Center opened.";
    const immediate = await within(operation, 1500);
    if (typeof immediate === "string") return reply(immediate);
    if (immediate === undefined) await callback(5, { flags: 64 });
    else await reply(opened);
    const result = await operation;
    if (!result || !connected() || !chatPairing(s, p)) return;
    if (typeof result === "string") {
      if (immediate === undefined) await edit(result);
    } else if (authorized()) {
      const stamp = await activityOutput("discord", call, dmChannel).post(
        "D" + chat,
        result.card,
        authorized,
      );
      if (stamp) result.commit(stamp);
      if (immediate === undefined && authorized()) await edit(opened);
    }
    return;
  }
  if (control) {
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
  const lookup = resolveCommand(execute, invocation);
  // Reserve the ordering slot now, but acknowledge independently of earlier ingress.
  // Discord interaction IDs cannot be used as DM reply targets.
  const fresh = async () => {
    const result = await lookup;
    if (!("missing" in result)) return result;
    const verified = await within(
      verifyDiscordOwnerDm(s, p, chat, dmChannel, guild, d["context"], metadata["type"]),
      1500,
    );
    if (verified === "non-match")
      return { text: "Run this command in your direct message with GetTomo." };
    if (verified !== "match") return { text: "Could not verify your direct message. Try again." };
    if (!authorized() || !claimControlStamp(s, p, destination, "native:" + id)) return null;
    const response = await call(
      "interactions/" + id + "/" + token + "/callback?with_response=true",
      {
        type: 4,
        data: interactionMessage("New conversation requested.", 4),
      },
    ).catch(() => null);
    // Discord may have posted the reply even if its callback response was lost.
    // Recover its real DM message ID without sending the callback twice.
    const resource = record(record(response)["resource"]);
    let message = record(resource["message"]);
    if ((!snowflake(message["id"]) || !message["channel_id"]) && authorized())
      message = record(await call(original).catch(() => null));
    const stamp = snowflake(message["id"]);
    if (!stamp && authorized())
      await edit("Could not confirm a new conversation. Please try /new again.");
    return stamp && message["channel_id"] === chat ? { stamp } : null;
  };
  const ack = invocation.name === freshConversation.name ? fresh().catch(() => null) : undefined;
  const queued = ack
    ? enqueueIngress(async () => {
        const result = await ack;
        if (!result || !("stamp" in result)) return result;
        if (!authorized()) return null;
        const { stamp } = result;
        if (
          enqueue(s, p, destination, stamp, stamp, command, false, {
            guild: "",
            thread: false,
            verifiedDM: chat,
          })
        )
          kick?.();
        else if (authorized())
          await edit("Could not queue a new conversation. Check this DM before retrying.");
        return null;
      })
    : undefined;
  const resolved = await (ack ?? lookup);
  if (resolved && "stamp" in resolved) {
    await queued;
    return;
  }
  if (!resolved || !connected() || !chatPairing(s, p)) return;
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
  viewBlockers: () => readonly Blocker[],
  wake: () => void,
  enqueueControl: ControlQueue,
  plugins?: PluginBridge,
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
      viewBlockers(),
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
    if (network === "discord" && !configs.some((c) => c.name === freshConversation.name)) {
      if (commands.length < 100) commands.push(freshConversation);
      else {
        const shortcut = commands.findLastIndex((c) => c.kind === "builtin");
        commands[shortcut >= 0 ? shortcut : commands.length - 1] = freshConversation;
      }
    }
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
            contexts: c === freshConversation ? [1] : userInstall ? [0, 1, 2] : [0, 1],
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

  const activity = makeActivityControl(execute, Date.now, (channel, stamp, token) =>
    routePlugin(s, original, channel, token, token, stamp),
  );
  let detach: (() => void) | undefined;
  const disconnect = () => {
    detach?.();
    activity.clear();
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
        const activityWire = activityOutput(network, call, dm.resolve);
        const activityAuthorized = () =>
          connected() && !!chatPairing(s, p) && p.friend === undefined;
        detach = connectPlugins(
          plugins,
          s,
          p,
          connected,
          enqueueControl,
          async (channel) =>
            network === "telegram"
              ? channel === "D" + p.owner
                ? "match"
                : "non-match"
              : verifyDiscordOwnerDm(s, p, channel.slice(1), dm.resolve),
          async (channel, text) => {
            if (network === "discord")
              await call("channels/" + channel.slice(1) + "/messages", interactionMessage(text, 4));
          },
          async () => {
            if (network === "telegram") return "D" + p.owner;
            const chat = await dm.resolve();
            return (await verifyDiscordOwnerDm(s, p, chat, dm.resolve)) === "match"
              ? "D" + chat
              : undefined;
          },
          (channel, card, valid) => activityWire.post(channel, card, valid),
        );
        const handleControl: ControlHandler = (channel, control, guild, channelType, request) =>
          enqueueControl(async () => {
            if (!connected() || !chatPairing(s, p)) return;
            if (request && control) {
              const state =
                network === "telegram"
                  ? channel === "D" + p.owner
                    ? "match"
                    : "non-match"
                  : await verifyDiscordOwnerDm(
                      s,
                      p,
                      channel.slice(1),
                      dm.resolve,
                      guild,
                      undefined,
                      channelType,
                    );
              const result =
                activityRefusal(p.friend === undefined, request.thread, state) ??
                (await activity.open(channel, control, activityAuthorized));
              if (typeof result === "string") {
                if (!connected() || !chatPairing(s, p)) return;
                if (network === "discord" && !guild && state === "error")
                  await call(
                    "channels/" + channel.slice(1) + "/messages",
                    interactionMessage(result, 4),
                  );
                else await client.sendOwnerDm(result);
              } else if (result) {
                const stamp = await activityWire.post(channel, result.card, activityAuthorized);
                if (stamp) result.commit(stamp);
              }
              return;
            }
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
            async (cb) => {
              const from = record(cb["from"]);
              const msg = record(cb["message"]);
              const chat = record(msg["chat"]);
              const callbackId = cb["id"];
              const token = cb["data"];
              const stamp = numeric(msg["message_id"]);
              if (typeof callbackId !== "string" || typeof token !== "string") return;
              const answer = (text?: string) =>
                call("answerCallbackQuery", {
                  callback_query_id: callbackId,
                  ...(text ? { text } : {}),
                }).catch(() => undefined);
              if (numeric(from["id"]) !== p.owner || from["is_bot"] || from["bot"]) {
                await answer(activityOwnerOnly);
                return;
              }
              if (chat["type"] !== "private" || numeric(chat["id"]) !== p.owner) {
                await answer(activityDmOnly);
                return;
              }
              if (p.friend !== undefined) {
                await answer(activityPrimary);
                return;
              }
              const author = record(msg["from"]);
              const date = msg["date"];
              const inaccessible = date === 0;
              if (
                !stamp ||
                typeof date !== "number" ||
                date < 0 ||
                (inaccessible
                  ? msg["from"] !== undefined
                  : numeric(author["id"]) !== p.bot || author["is_bot"] !== true)
              ) {
                await answer(activityExpired);
                return;
              }
              const channel = "D" + p.owner;
              const operation = enqueueControl(async () => {
                const result = await activity.click(
                  channel,
                  stamp,
                  token,
                  activityAuthorized,
                  inaccessible,
                );
                if (!result || typeof result === "string") return result;
                try {
                  if (inaccessible) {
                    const posted = await activityWire.post(
                      channel,
                      result.card,
                      activityAuthorized,
                    );
                    if (!posted) return activityUnavailable;
                    result.commit(posted, stamp);
                  } else {
                    if (!(await activityWire.edit(channel, stamp, result.card, activityAuthorized)))
                      return activityUnavailable;
                    result.commit(stamp);
                  }
                } catch {
                  return activityUnavailable;
                }
                return undefined;
              });
              const finished = Symbol();
              const immediate = await within(
                operation.then((result) => result ?? finished),
                1500,
              );
              await answer(typeof immediate === "string" ? immediate : undefined);
              const final = await operation;
              if (immediate === undefined && typeof final === "string" && activityAuthorized())
                await client.post(channel, final, activityAuthorized);
            },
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
                viewBlockers(),
                connected,
                application,
                dm.resolve,
                enqueueControl,
                enqueueIngress,
                activity,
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
        viewBlockers(),
      );
      if (!stopped && nextChatMessage(s, p)) pending = true;
      if (stopped || !s.paired(p) || p.friend !== undefined) return;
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
