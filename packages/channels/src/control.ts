import { FriendsError, parseChatTargetPrefix, resolveChatTarget } from "@gettomo/core";
import { api, inspectDiscordChannel } from "./bot-api.ts";
import { chatPairing } from "./chat-access.ts";
import { configureChannel, type Execute } from "./config.ts";
import { listDiscordChannels } from "./discover.ts";
import type { Transport } from "./socket.ts";
import { readableBinding, type Binding, type Network, type Pairing, type Store } from "./state.ts";

type Mode = "status" | "share";
export type ChatControl =
  | { action: "bind"; channel: string | null; target: string | null; mode: Mode | null }
  | { action: "unbind"; channel: string | null }
  | { action: "channels" }
  | { action: "activity" }
  | { action: "inbox" }
  | { action: "usage"; text: string };

const channelRefs = {
  slack: /^(?:#[^\s]+|<#[CG][A-Z0-9]+(?:\|[^>]*)?>|[CG][A-Z0-9]+)$/,
  discord: /^(?:#[^\s]+|<#[1-9]\d{0,19}>|[1-9]\d{0,19})$/,
  telegram: /^-[1-9]\d{0,18}$/,
};
const targetRef = /^@?[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const modeOf = (word: string | undefined): Mode | null => {
  const mode = word?.toLowerCase();
  return mode === "status" || mode === "share" ? mode : null;
};

const activityUsage = "Use /tomo activity.";
export function parseActivityControl(
  text: string,
  bot?: string,
  username?: string,
): ChatControl | null {
  let input = text.trim();
  const mention = /^<@!?([A-Z0-9]+)(?:\|[^<>]*)?>\s+/i.exec(input);
  if (mention && mention[1] === bot) input = input.slice(mention[0].length);
  const match = /^\/tomo(?:@(\w+))?\s+(activity|inbox)(?:\s+(.*))?$/is.exec(input);
  if (!match || (match[1] && match[1].toLowerCase() !== username?.toLowerCase())) return null;
  const action = match[2]?.toLowerCase() === "inbox" ? "inbox" : "activity";
  return match[3] ? { action: "usage", text: `Use /tomo ${action}.` } : { action };
}

export function parseChatControl(
  text: string,
  {
    dm,
    addressed,
    network,
    bot,
    username,
  }: { dm: boolean; addressed: boolean; network: Network; bot?: string; username?: string },
): ChatControl | null {
  const activity = parseActivityControl(text, bot, network === "telegram" ? username : undefined);
  if (activity) return activity;
  const input = text.trim();
  const slash = input.startsWith("/");
  if (!slash && (dm ? parseChatTargetPrefix(input) : !addressed)) return null;
  const words = (slash ? input.slice(1) : input).split(/\s+/u);
  if (slash && words.shift()?.toLowerCase() !== "tomo") return null;
  const action = words.shift()?.toLowerCase();
  if (action !== "bind" && action !== "unbind" && action !== "channels") return null;
  const usage = (suffix: string): ChatControl => ({
    action: "usage",
    text: "Use /tomo " + action + suffix + ".",
  });
  if (action === "channels") return words.length ? (slash ? usage("") : null) : { action };
  const suffix = (dm ? " <channel>" : "") + (action === "bind" ? " [target] [status|share]" : "");
  const channel = dm ? (words.shift() ?? null) : null;
  if (dm && channel === null) return usage(suffix);
  if (channel !== null && !channelRefs[network].test(channel)) return slash ? usage(suffix) : null;
  const invalid = () => (slash || dm ? usage(suffix) : null);
  if (action === "unbind") return words.length ? invalid() : { action, channel };
  const [first, second] = words;
  const mode = modeOf(second ?? first);
  if (
    words.length > 2 ||
    (second && !mode) ||
    (first && (second || !mode) && !targetRef.test(first))
  )
    return invalid();
  return { action, channel, target: first && (second || !mode) ? first : null, mode };
}

export const configureChannelFailure =
  "Could not configure this channel. Check the bot's connection and permissions.";
const unreadable = "Repair this channel's unreadable binding locally.";
export const chatDmRequired =
  "Run this command in your direct message with GetTomo or a bound channel.";
export const discordControlContext =
  "Run this command in a server text channel or your direct message with GetTomo.";
export const chatThreadRefusal =
  "Run this command in the parent server text channel instead of a thread.";

export function makeControlQueue() {
  let tail = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}
export type ControlQueue = ReturnType<typeof makeControlQueue>;

const resolveTarget = (execute: Execute, target: string) =>
  execute(resolveChatTarget(target + ": _", null));

async function defaultTarget(s: Store, p: Pairing, execute: Execute) {
  if (s.damagedDM(p)) return { text: "Repair the damaged DM setting locally." };
  const dm = s.paired(p)?.dm;
  if (dm) {
    const resolved = await resolveTarget(execute, dm);
    if ("target" in resolved || !resolved.text.startsWith("No teammate or team named"))
      return resolved;
  }
  const resolved = await execute(resolveChatTarget("_", null));
  return "text" in resolved
    ? {
        text: resolved.text
          .replace("before routing this DM.", "before binding this channel.")
          .replace(
            "Which teammate or team should handle this?",
            "Which teammate or team should handle this channel?",
          ),
      }
    : resolved;
}

const inline = (text: string) => text.replace(/[\p{Cc}`]/gu, "");
const mentionFor = (s: Store, p: Pairing) =>
  s.network === "telegram" ? "/tomo" : "<@" + p.bot + ">";

async function channelList(s: Store, p: Pairing, transport?: Transport) {
  const rows = s.db.query<Binding, []>("SELECT * FROM bindings ORDER BY channel").all();
  const healthy = rows.filter((row) => readableBinding(row, s.network));
  const idOf = (row: Binding) =>
    s.network === "slack" ? row.channel : row.channel.startsWith("C") ? row.channel.slice(1) : null;
  const discovered = await (s.network === "slack"
    ? transport?.listChannels?.()
    : s.network === "discord"
      ? listDiscordChannels(p.botToken)
      : undefined
  )?.catch(() => null);
  const channels = new Map<string, string>();
  const bindings = new Map<string, Binding>();
  for (const row of rows) {
    const id = idOf(row);
    if (id === null) continue;
    bindings.set(id, row);
    if (readableBinding(row, s.network)) channels.set(id, id);
  }
  for (const channel of discovered ?? []) {
    const server =
      "guildName" in channel && typeof channel.guildName === "string"
        ? inline(channel.guildName) + " / "
        : "";
    channels.set(channel.id, server + "#" + inline(channel.name) + " (" + channel.id + ")");
  }
  return [
    "Channels",
    ...Array.from(channels, ([id, label]) => {
      const row = bindings.get(id);
      return (
        label +
        (!row
          ? " · unbound"
          : readableBinding(row, s.network)
            ? " -> " + row.target + (row.share ? " (sharing replies)" : " (status only)")
            : " · unreadable binding (repair " + s.network + ".db locally)")
      );
    }),
    ...(channels.size ? [] : ["No channels found."]),
    ...(rows.length === healthy.length
      ? []
      : [
          "Unreadable bindings (" +
            (rows.length - healthy.length) +
            "): repair " +
            s.network +
            ".db locally.",
        ]),
    ...(s.network === "telegram"
      ? ["Tip: mention the bot with 'bind' inside any Telegram group to connect it."]
      : []),
  ].join("\n");
}

export async function executeChatControl(
  s: Store,
  p: Pairing,
  channel: string,
  control: ChatControl,
  execute: Execute,
  transport?: Transport,
  connected: () => boolean = () => true,
): Promise<string> {
  const { network } = s;
  if (s.damagedPairing()) return "Repair the damaged pairing in " + network + ".db locally.";
  const authorized = () => connected() && !!chatPairing(s, p) && p.friend === undefined;
  if (!authorized()) return "Pairing changed. Try again.";
  if (control.action === "usage") return control.text;
  if (control.action === "activity") return activityUsage;
  if (control.action === "inbox") return "Use /tomo inbox.";
  if (control.action === "channels") return channelList(s, p, transport);
  const mode = control.action === "bind" ? control.mode : null;
  if (network === "telegram" && mode === "share")
    return "Telegram groups support status-only bindings.";

  const ref = control.channel;
  let id =
    ref?.replace(/^<#([^>|]+)(?:\|[^>]*)?>$/u, "$1") ??
    (network === "slack" ? channel : channel.slice(1));
  const label = ref?.startsWith("#") ? ref : id;
  try {
    if (network === "discord" && id.startsWith("#")) {
      const matches = (await listDiscordChannels(p.botToken)).filter(
        (row) => "#" + row.name.toLowerCase() === id.toLowerCase(),
      );
      if (!matches.length)
        return (
          "No Discord text channel named " +
          ref +
          " found. Invite the bot to the server first or pass its numeric channel ID."
        );
      if (matches.length > 1)
        return (
          "Multiple servers have " +
          ref +
          ": " +
          matches
            .map((row) => inline(row.guildName) + " / #" + inline(row.name) + " (" + row.id + ")")
            .join(", ") +
          ". Specify the numeric channel ID."
        );
      id = matches[0]!.id;
    }
    if (network === "slack" && id.startsWith("#")) {
      const found = await transport?.channel(id);
      if (!found) return "Invite the bot to a non-shared channel and use its '#name' or ID.";
      id = found;
    }
    const existing = s.binding(network === "slack" ? id : "C" + id);
    if (existing && !readableBinding(existing, network)) return unreadable;

    if (network === "discord" && !(ref && control.action === "unbind" && existing)) {
      const refusal = !ref
        ? chatThreadRefusal
        : control.action === "bind"
          ? "Bind a server text channel instead of a thread."
          : "Unbind a server text channel instead of a thread.";
      if (s.thread(id)) return refusal;
      if (ref && !ref.startsWith("#")) {
        const kind = await inspectDiscordChannel(api("discord", p.botToken), id);
        if (kind === "non-text") return refusal;
        if (kind === "error") return configureChannelFailure;
      }
    }

    const retained =
      control.action === "bind" && control.target === null && mode !== null ? existing : undefined;
    let target: string | undefined;
    if (control.action === "bind") {
      const requested = control.target ?? retained?.target;
      const resolved =
        requested === undefined
          ? await defaultTarget(s, p, execute)
          : await resolveTarget(execute, requested);
      if ("text" in resolved) return resolved.text;
      if (retained && retained.target !== resolved.target)
        return (
          "The bound target no longer resolves to " +
          retained.target +
          ". Specify a new target explicitly."
        );
      target = resolved.target;
    }
    const share = target !== undefined && network !== "telegram" && mode !== "status";
    await execute(
      configureChannel(
        {
          network,
          args: target === undefined ? ["unbind", id] : ["bind", id, target],
          owner: undefined,
          dm: undefined,
          share,
          friend: undefined,
          activity:
            network === "discord" && target?.startsWith("@") && existing?.target === target
              ? existing?.activity
              : undefined,
          env: {},
          transport,
          expectedRevision: retained?.revision,
          chat: { pairing: p.id, authorized },
        },
        execute,
      ),
    );

    if (target === undefined) return "Unbound " + label + ".";
    const prefix = "Bound " + label + " to " + target;
    return share
      ? prefix +
          " (sharing replies). Everyone in " +
          label +
          " can read agent answers.\nSend " +
          mentionFor(s, p) +
          " bind status for status-only updates."
      : prefix + " (status only).";
  } catch (error) {
    return error instanceof FriendsError ? error.message : configureChannelFailure;
  }
}

export async function unboundChannelHint(
  s: Store,
  p: Pairing,
  channel: string,
  execute: Execute,
  mention = mentionFor(s, p),
) {
  const existing = s.binding(channel);
  if (existing && !readableBinding(existing, s.network)) return unreadable;
  const resolved = await defaultTarget(s, p, execute);
  const telegram = s.network === "telegram";
  const intro = telegram
    ? "This group is not connected yet. "
    : "This channel is not connected yet. ";
  if ("text" in resolved)
    return intro + "Send " + mention + " bind <teammate|@team> here. " + resolved.text;
  return (
    intro +
    "Send " +
    mention +
    " bind" +
    (telegram ? "" : " (or /tomo bind)") +
    " here to connect " +
    resolved.target +
    (telegram
      ? " (status only)."
      : " and share replies, or " + mention + " bind status for status-only updates.")
  );
}

// Telegram already holds the write transaction that persists its polling offset.
export function claimControlStamp(s: Store, p: Pairing, channel: string, stamp: string) {
  const claim = () =>
    !!s.db.run("INSERT OR IGNORE INTO retired VALUES(?,?,?)", [p.team, channel, stamp]).changes;
  if (s.network !== "discord") return claim();
  return s.db
    .transaction(
      () =>
        !!s.db.run("INSERT OR IGNORE INTO discord_events VALUES(?)", [stamp]).changes && claim(),
    )
    .immediate();
}

export function ingressControl(
  s: Store,
  p: Pairing,
  channel: string,
  stamp: string,
  prompt: string,
  addressed: boolean,
  handle: (control: ChatControl | null) => Promise<void>,
  controlAddressed = addressed,
): (() => Promise<void>) | undefined {
  if (p.friend !== undefined || !chatPairing(s, p)) return;
  const dm = channel.startsWith("D");
  const control = parseChatControl(prompt, { dm, addressed: controlAddressed, network: s.network });
  const existing = dm ? null : s.binding(channel);
  if (!control && (dm || !addressed || (existing && readableBinding(existing, s.network)))) return;
  return claimControlStamp(s, p, channel, stamp) ? () => handle(control) : async () => {};
}
