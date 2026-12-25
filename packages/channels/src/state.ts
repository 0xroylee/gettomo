import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { nameProblem } from "@gettomo/core";
import type { Tokens } from "./socket.ts";
import { taskLinkReference, validStoredCommand } from "./commands.ts";

export const validTime = (time: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

const validDay = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value;
};

export interface Pairing extends Tokens {
  id: string;
  team: string;
  bot: string;
  owner: string;
  dm: string | null;
  notify: string | null;
  approvals: number;
  suggestions: number;
  briefing: string | null;
  lastBriefing: string | null;
  since: number;
  cursor: number;
  heartbeat: number;
  problem: string | null;
  friend?: string;
}
export interface Binding {
  channel: string;
  target: string;
  share: number;
  revision: string;
  activity?: Activity;
}
export type Activity = "summary" | "detailed";
export const validActivity = (activity: unknown): activity is Activity =>
  activity === "summary" || activity === "detailed";
export const discordId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
const discordChannel = (channel: string) => /^[CD][1-9]\d{0,19}$/.test(channel);
const discordRevision = (value: string) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const validTarget = (target: string) =>
  target.startsWith("@") ? !nameProblem("group", target.slice(1)) : !nameProblem("friend", target);
export const readableBinding = (row: Binding, network: Network = "discord") => {
  const channel =
    network === "slack"
      ? /^[CG][A-Z0-9]+$/.test(row.channel)
      : network === "telegram"
        ? /^C-[1-9]\d{0,18}$/.test(row.channel)
        : row.channel.startsWith("C") && discordId(row.channel.slice(1));
  return (
    channel &&
    discordRevision(row.revision) &&
    validTarget(row.target) &&
    (network === "telegram" ? row.share === 0 : row.share === 0 || row.share === 1) &&
    (network !== "discord" || validActivity(row.activity))
  );
};
export function channelAccess(
  network: Network,
  p: Pairing,
  channel: string,
  binding: Binding | null,
  revision?: string,
) {
  if (channel.startsWith("D"))
    return revision === undefined || revision === p.id ? { revision: p.id, share: true } : null;
  if (
    !binding ||
    !readableBinding(binding, network) ||
    (revision !== undefined && binding.revision !== revision)
  )
    return null;
  return {
    revision: binding.revision,
    binding,
    share:
      network !== "telegram" &&
      binding.share === 1 &&
      (p.friend === undefined || binding.target === p.friend),
  };
}
export const readableSuggestions = (value: number) => value === 0 || value === 1;

interface Identity {
  bot: string;
  friend: string;
  id: string;
  pairing: string;
  botToken: string;
  heartbeat: number;
  problem: string | null;
}
interface DiscordIdentityOrigin {
  id: string;
  bot: string;
  owner: string;
  parent: string | null;
  friend: string | null;
}

export interface DiscordThread {
  pairing: string;
  root: string;
  channel: string;
  guild: string;
  revision: string;
  activity: Activity;
  state: "pending" | "ready" | "blocked";
}
export const readableThread = (row: DiscordThread) =>
  discordId(row.root) &&
  row.channel.startsWith("C") &&
  discordId(row.channel.slice(1)) &&
  discordId(row.guild) &&
  validActivity(row.activity) &&
  ["pending", "ready", "blocked"].includes(row.state);
export interface Message {
  id: number;
  channel: string;
  stamp: string;
  root: string;
  target: string;
  revision: string;
  prompt: string;
  task: number | null;
  previous: number | null;
  command: string | null;
  anchor: string | null;
  state: string;
  discord_thread?: number;
  discord_via?: string;
  discord_ref?: string | null;
  discord_dm?: string | null;
  discord_chat?: string | null;
  discord_guild?: string | null;
}
export interface DiscordReplyRoute {
  root: string;
  via: "inbound" | "reply" | "embedded";
}
export interface ChatTurn {
  message: number;
  mid_thread: number;
  stop_requested: number;
  card_state: "posting" | "active" | "final" | "ambiguous" | null;
  card_channel?: string | null;
  card_stamp: string | null;
  card_app: string | null;
  card_digest: string | null;
  card_updated: number;
  final_state: "posting" | "sent" | "ambiguous" | null;
  reaction: string | null;
}
export type SlackTurn = ChatTurn;
interface DiscordMessage extends Message {
  pairing: string;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const discordIntent = (pairing: string, row: Message) =>
  digest(
    JSON.stringify([
      pairing,
      row.channel,
      row.stamp,
      row.root,
      row.revision,
      row.previous,
      row.command,
      row.command === null ||
      row.command === "address" ||
      row.command === "channel-address" ||
      row.command === "channel-override" ||
      row.command.startsWith("slash-prompt:")
        ? row.target
        : null,
      row.discord_thread,
      row.discord_ref,
      row.discord_dm,
      row.discord_via,
      ...(row.discord_chat != null || row.discord_guild != null
        ? [row.discord_chat ?? null, row.discord_guild ?? null]
        : []),
    ]),
  );
interface Reply {
  pairing: string;
  channel: string;
  stamp: string;
  root: string;
}

export function validThread(t: DiscordThread, m: Message, p: Pairing) {
  return (
    t.pairing === p.id &&
    t.root === m.root &&
    t.channel === m.channel &&
    t.revision === m.revision &&
    m.target.startsWith("@") &&
    p.friend === undefined &&
    readableThread(t)
  );
}
const schema = `
CREATE TABLE pairing(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL, team TEXT NOT NULL,bot TEXT NOT NULL,
 owner TEXT NOT NULL,botToken TEXT NOT NULL,appToken TEXT NOT NULL,dm TEXT,notify TEXT,
 since INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,heartbeat INTEGER NOT NULL DEFAULT 0,problem TEXT
) STRICT;
CREATE TABLE bindings(channel TEXT PRIMARY KEY,target TEXT NOT NULL,share INTEGER NOT NULL,revision TEXT NOT NULL) STRICT;
CREATE TABLE messages(
 id INTEGER PRIMARY KEY, pairing TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,root TEXT NOT NULL,
 target TEXT NOT NULL, revision TEXT NOT NULL,prompt TEXT NOT NULL,task INTEGER,previous INTEGER,
 state TEXT NOT NULL DEFAULT 'queued',due INTEGER NOT NULL DEFAULT 0,
 UNIQUE(pairing,channel,stamp)
) STRICT;
CREATE INDEX conversation ON messages(pairing,channel,root,id);
CREATE INDEX pending ON messages(pairing,due) WHERE state IN ('queued','waiting','attention');
PRAGMA user_version=1;`;

const slackStamp = /^\d{1,16}\.\d{1,9}$/;
const slackIngressStamp = /^(?:\d{1,16}\.\d{1,9}|native:[a-f0-9]{64})$/;
const slackChannel = /^[DCG][A-Z0-9]+$/;
const counter = (value: number) => Number.isSafeInteger(value) && value >= 0;
const positiveId = (value: number) => counter(value) && value > 0;
const readableSlackIdentity = (p: Pairing) =>
  p.botToken.startsWith("xoxb-") &&
  p.appToken.startsWith("xapp-") &&
  /^\S+$/.test(p.bot) &&
  /^\S+$/.test(p.team) &&
  /^U[A-Z0-9]+$/.test(p.owner) &&
  p.bot !== p.owner;

const validSlackMigrationAnchor = (
  command: string | null,
  dm: boolean,
  target: string,
  anchor: string | null,
) => {
  if (anchor === null) return true;
  if (!dm || !command) return false;
  if (command.startsWith("native-prompt:")) return slackStamp.test(anchor);
  const ref = taskLinkReference(command);
  if (!ref) return false;
  try {
    const parsed: unknown = JSON.parse(anchor);
    return (
      Array.isArray(parsed) &&
      parsed.length === 7 &&
      parsed[0] === ref.id &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0 &&
      typeof parsed[2] === "string" &&
      parsed[2].length > 0 &&
      typeof parsed[3] === "string" &&
      !nameProblem("friend", parsed[3]) &&
      typeof parsed[4] === "string" &&
      validTarget(parsed[4]) &&
      parsed[4] === target &&
      typeof parsed[5] === "string" &&
      parsed[5].length > 0 &&
      typeof parsed[6] === "string" &&
      parsed[6].length > 0
    );
  } catch {
    return false;
  }
};

function validateSlackMigrationState(db: Database, version: number) {
  const expectedTables = new Map<string, readonly string[]>([
    [
      "pairing",
      [
        "singleton",
        "id",
        "team",
        "bot",
        "owner",
        "botToken",
        "appToken",
        "dm",
        "notify",
        "since",
        "cursor",
        "heartbeat",
        "problem",
        ...(version >= 3 ? ["approvals"] : []),
        ...(version >= 5 ? ["suggestions", "briefing", "lastBriefing"] : []),
      ],
    ],
    ["bindings", ["channel", "target", "share", "revision"]],
    [
      "messages",
      [
        "id",
        "pairing",
        "channel",
        "stamp",
        "root",
        "target",
        "revision",
        "prompt",
        "task",
        "previous",
        "state",
        "due",
        ...(version >= 4 ? ["command", "anchor"] : []),
      ],
    ],
    ...(version >= 2 ? ([["retired", ["team", "channel", "stamp"]]] as const) : []),
    ...(version >= 3
      ? ([
          ["notices", ["pairing", "task", "at", "channel"]],
          [
            "cards",
            [
              "token",
              "pairing",
              "host",
              "agent",
              "task",
              "request",
              "fingerprint",
              "expires",
              "channel",
              "stamp",
              "app",
              "state",
            ],
          ],
        ] as const)
      : []),
  ]);
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);
  if (tables.length !== expectedTables.size || tables.some((name) => !expectedTables.has(name)))
    throw new Error("Invalid slack schema tables");
  for (const [table, expectedCols] of expectedTables) {
    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(" + table + ")")
      .all()
      .map((row) => row.name);
    if (cols.length !== expectedCols.length || cols.some((col, i) => col !== expectedCols[i]))
      throw new Error("Invalid slack table " + table);
  }
  const pairings = db.query<Pairing & { singleton: number }, []>("SELECT * FROM pairing").all();
  const p = pairings[0];
  if (
    pairings.length > 1 ||
    (p &&
      (p.singleton !== 1 ||
        !discordRevision(p.id) ||
        !readableSlackIdentity(p) ||
        (p.dm !== null && !validTarget(p.dm)) ||
        (p.notify !== null && !/^[CG][A-Z0-9]+$/.test(p.notify)) ||
        !counter(p.since) ||
        !counter(p.cursor) ||
        !counter(p.heartbeat) ||
        (version >= 3 && !readableSuggestions(p.approvals)) ||
        (version >= 5 &&
          (!readableSuggestions(p.suggestions) ||
            (p.briefing !== null && !validTime(p.briefing)) ||
            (p.lastBriefing !== null && !validDay(p.lastBriefing))))))
  )
    throw new Error("Invalid slack pairing");

  if (
    db
      .query<Binding, []>("SELECT * FROM bindings")
      .all()
      .some((row) => !readableBinding(row, "slack"))
  )
    throw new Error("Invalid slack binding");
  const messages = db
    .query<Message & { pairing: string; due: number }, []>("SELECT * FROM messages ORDER BY id")
    .all();
  const lastByThread = new Map<string, Message>();
  for (const row of messages) {
    const dm = row.channel.startsWith("D");
    const key = row.channel + ":" + row.root;
    const previous = lastByThread.get(key);
    const command = row.command ?? null;
    const anchor = row.anchor ?? null;
    if (
      row.pairing !== p?.id ||
      !positiveId(row.id) ||
      !slackChannel.test(row.channel) ||
      !slackIngressStamp.test(row.stamp) ||
      !slackIngressStamp.test(row.root) ||
      (dm ? row.revision !== row.pairing : !discordRevision(row.revision)) ||
      (!(dm && row.target === "") && !validTarget(row.target)) ||
      command === "channel-address" ||
      command === "channel-override" ||
      (!validStoredCommand(command, dm, "slack") &&
        !/^view:(whats-going-on|daily-review|team|tasks|help)$/.test(command ?? "")) ||
      !validSlackMigrationAnchor(command, dm, row.target, anchor) ||
      !counter(row.due) ||
      ![
        "queued",
        "waiting",
        "attention",
        "done",
        "blocked",
        "info",
        "linked",
        "following",
        "posting",
      ].includes(row.state) ||
      (row.task !== null && !positiveId(row.task)) ||
      (["waiting", "attention", "done"].includes(row.state) && row.task === null) ||
      (["queued", "linked", "following"].includes(row.state) && row.task !== null) ||
      (row.previous === null
        ? row.root !== row.stamp || previous !== undefined
        : row.root === row.stamp ||
          previous?.id !== row.previous ||
          previous.revision !== row.revision ||
          previous.target !== row.target ||
          (previous.command ?? null) !== command ||
          (previous.anchor ?? null) !== anchor)
    )
      throw new Error("Invalid slack message");
    lastByThread.set(key, row);
  }
  if (
    version >= 2 &&
    db
      .query<{ team: string; channel: string; stamp: string }, []>("SELECT * FROM retired")
      .all()
      .some(
        (row) =>
          !/^\S+$/.test(row.team) ||
          !slackChannel.test(row.channel) ||
          !slackIngressStamp.test(row.stamp),
      )
  )
    throw new Error("Invalid slack replay record");
  if (version < 3) return;
  if (
    db
      .query<{ pairing: string; task: number; at: number; channel: string }, []>(
        "SELECT * FROM notices",
      )
      .all()
      .some(
        (row) =>
          row.pairing !== p?.id ||
          !positiveId(row.task) ||
          !counter(row.at) ||
          !slackChannel.test(row.channel),
      )
  )
    throw new Error("Invalid slack notice");
  const cards = db
    .query<
      {
        pairing: string;
        token: string;
        host: string;
        agent: string;
        task: number;
        request: string;
        fingerprint: string;
        expires: number;
        channel: string | null;
        stamp: string | null;
        app: string | null;
        state: string;
      },
      []
    >("SELECT * FROM cards")
    .all();
  if (
    cards.some(
      (row) =>
        row.pairing !== p?.id ||
        !discordRevision(row.token) ||
        !row.host ||
        !row.agent ||
        !positiveId(row.task) ||
        !row.request ||
        !row.fingerprint ||
        !positiveId(row.expires) ||
        !["issuing", "pending", "allow", "deny", "acting", "closed", "expired", "revoked"].includes(
          row.state,
        ) ||
        (row.channel === null
          ? row.stamp !== null || row.app !== null || !["issuing", "revoked"].includes(row.state)
          : !/^D[A-Z0-9]+$/.test(row.channel) ||
            row.stamp === null ||
            !slackStamp.test(row.stamp) ||
            !row.app ||
            row.state === "issuing"),
    )
  )
    throw new Error("Invalid slack approval card");
}

const telegramChannel = /^(?:D[1-9]\d{0,19}|C-[1-9]\d{0,18})$/;

function validateBaseTables(
  db: Database,
  expectedTables: Map<string, readonly string[]>,
  optionalTables: Map<string, readonly string[]> = new Map(),
) {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);
  for (const name of tables) {
    if (!expectedTables.has(name) && !optionalTables.has(name))
      throw new Error("Invalid channel schema tables");
  }
  for (const [table, expectedCols] of expectedTables) {
    if (!tables.includes(table)) throw new Error("Missing channel table " + table);
    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(" + table + ")")
      .all()
      .map((row) => row.name);
    if (cols.length !== expectedCols.length || cols.some((col, i) => col !== expectedCols[i]))
      throw new Error("Invalid channel table " + table);
  }
  for (const [table, expectedCols] of optionalTables) {
    if (!tables.includes(table)) continue;
    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(" + table + ")")
      .all()
      .map((row) => row.name);
    if (cols.length !== expectedCols.length || cols.some((col, i) => col !== expectedCols[i]))
      throw new Error("Invalid channel table " + table);
  }
}

const validLinkOnlyAnchor = (
  command: string | null,
  dm: boolean,
  target: string,
  anchor: string | null,
) =>
  anchor === null ||
  (!command?.startsWith("native-prompt:") &&
    validSlackMigrationAnchor(command, dm, target, anchor));

function validateTelegramMigrationState(db: Database, version: number) {
  const expectedTables = new Map<string, readonly string[]>([
    [
      "pairing",
      [
        "singleton",
        "id",
        "team",
        "bot",
        "owner",
        "botToken",
        "appToken",
        "dm",
        "notify",
        "since",
        "cursor",
        "heartbeat",
        "problem",
        ...(version >= 3 ? ["approvals"] : []),
        ...(version >= 5 ? ["suggestions", "briefing", "lastBriefing"] : []),
      ],
    ],
    ["bindings", ["channel", "target", "share", "revision"]],
    [
      "messages",
      [
        "id",
        "pairing",
        "channel",
        "stamp",
        "root",
        "target",
        "revision",
        "prompt",
        "task",
        "previous",
        "state",
        "due",
        ...(version >= 4 ? ["command", "anchor"] : []),
      ],
    ],
    ...(version >= 2 ? ([["retired", ["team", "channel", "stamp"]]] as const) : []),
    ...(version >= 3
      ? ([
          ["notices", ["pairing", "task", "at", "channel"]],
          [
            "cards",
            [
              "token",
              "pairing",
              "host",
              "agent",
              "task",
              "request",
              "fingerprint",
              "expires",
              "channel",
              "stamp",
              "app",
              "state",
            ],
          ],
        ] as const)
      : []),
  ]);
  const optionalTables = new Map<string, readonly string[]>([
    ["replies", ["pairing", "channel", "stamp", "root"]],
    ["polling", ["bot", "offset"]],
  ]);
  validateBaseTables(db, expectedTables, optionalTables);
  const pairings = db.query<Pairing & { singleton: number }, []>("SELECT * FROM pairing").all();
  const p = pairings[0];
  if (
    pairings.length > 1 ||
    (p &&
      (p.singleton !== 1 ||
        !discordRevision(p.id) ||
        !/^\d+:[A-Za-z0-9_-]+$/.test(p.botToken) ||
        !discordId(p.bot) ||
        p.team !== p.bot ||
        !discordId(p.owner) ||
        p.bot === p.owner ||
        (p.dm !== null && !validTarget(p.dm)) ||
        p.notify !== null ||
        !counter(p.since) ||
        !counter(p.cursor) ||
        !counter(p.heartbeat) ||
        (version >= 3 && p.approvals !== 0) ||
        (version >= 5 &&
          (!readableSuggestions(p.suggestions) ||
            (p.briefing !== null && !validTime(p.briefing)) ||
            (p.lastBriefing !== null && !validDay(p.lastBriefing))))))
  )
    throw new Error("Invalid telegram pairing");
  if (
    db
      .query<Binding, []>("SELECT * FROM bindings")
      .all()
      .some((row) => !readableBinding(row, "telegram"))
  )
    throw new Error("Invalid telegram binding");
  const messages = db
    .query<Message & { pairing: string; due: number }, []>("SELECT * FROM messages ORDER BY id")
    .all();
  const lastByThread = new Map<string, Message>();
  for (const row of messages) {
    const dm = row.channel.startsWith("D");
    const key = row.channel + ":" + row.root;
    const previous = lastByThread.get(key);
    const command = row.command ?? null;
    const anchor = row.anchor ?? null;
    if (
      row.pairing !== p?.id ||
      !positiveId(row.id) ||
      !telegramChannel.test(row.channel) ||
      !discordId(row.stamp) ||
      !discordId(row.root) ||
      (dm ? row.revision !== row.pairing : !discordRevision(row.revision)) ||
      (!(dm && row.target === "") && !validTarget(row.target)) ||
      command === "channel-address" ||
      command === "channel-override" ||
      (!validStoredCommand(command, dm, "telegram") &&
        !/^view:(whats-going-on|daily-review|team|tasks|help)$/.test(command ?? "")) ||
      !validLinkOnlyAnchor(command, dm, row.target, anchor) ||
      !counter(row.due) ||
      !["queued", "waiting", "attention", "done", "blocked", "info", "linked", "posting"].includes(
        row.state,
      ) ||
      (row.task !== null && !positiveId(row.task)) ||
      (["waiting", "attention", "done"].includes(row.state) && row.task === null) ||
      (["queued", "linked"].includes(row.state) && row.task !== null) ||
      (row.previous === null
        ? row.root !== row.stamp || previous !== undefined
        : row.root === row.stamp ||
          previous?.id !== row.previous ||
          previous.revision !== row.revision ||
          previous.target !== row.target ||
          (previous.command ?? null) !== command ||
          (previous.anchor ?? null) !== anchor)
    )
      throw new Error("Invalid telegram message");
    lastByThread.set(key, row);
  }
  if (version >= 3 && db.query("SELECT 1 FROM cards LIMIT 1").get())
    throw new Error("Invalid telegram approval card");
  if (
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='replies'").get() &&
    db
      .query<Reply, []>("SELECT * FROM replies")
      .all()
      .some(
        (row) =>
          row.pairing !== p?.id ||
          !telegramChannel.test(row.channel) ||
          !discordId(row.stamp) ||
          !discordId(row.root),
      )
  )
    throw new Error("Invalid telegram reply");
  if (
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='polling'").get() &&
    db
      .query<{ bot: string; offset: number }, []>("SELECT * FROM polling")
      .all()
      .some((row) => !discordId(row.bot) || !counter(row.offset))
  )
    throw new Error("Invalid telegram polling cursor");
}

function validateDiscordMigrationState(db: Database, version: number) {
  const expectedTables = new Map<string, readonly string[]>([
    [
      "pairing",
      [
        "singleton",
        "id",
        "team",
        "bot",
        "owner",
        "botToken",
        "appToken",
        "dm",
        "notify",
        "since",
        "cursor",
        "heartbeat",
        "problem",
        ...(version >= 3 ? ["approvals"] : []),
        ...(version >= 5 ? ["suggestions", "briefing", "lastBriefing"] : []),
      ],
    ],
    ["bindings", ["channel", "target", "share", "revision", ...(version >= 6 ? ["activity"] : [])]],
    [
      "messages",
      [
        "id",
        "pairing",
        "channel",
        "stamp",
        "root",
        "target",
        "revision",
        "prompt",
        "task",
        "previous",
        "state",
        "due",
        ...(version >= 4 ? ["command", "anchor"] : []),
        ...(version >= 6 ? ["discord_thread"] : []),
        ...(version >= 8 ? ["discord_via", "discord_ref", "discord_dm"] : []),
        ...(version >= 9 ? ["discord_dm_blocked"] : []),
        ...(version >= 10 ? ["discord_dm_delivery_failed"] : []),
      ],
    ],
    ...(version >= 2 ? ([["retired", ["team", "channel", "stamp"]]] as const) : []),
    ...(version >= 3
      ? ([
          ["notices", ["pairing", "task", "at", "channel"]],
          [
            "cards",
            [
              "token",
              "pairing",
              "host",
              "agent",
              "task",
              "request",
              "fingerprint",
              "expires",
              "channel",
              "stamp",
              "app",
              "state",
            ],
          ],
        ] as const)
      : []),
    ...(version >= 6
      ? ([
          ["identities", ["bot", "friend", "id", "pairing", "botToken", "heartbeat", "problem"]],
          ["discord_events", ["stamp"]],
          [
            "discord_threads",
            ["root", "pairing", "channel", "guild", "revision", "activity", "state"],
          ],
          ["discord_updates", ["message", "event"]],
        ] as const)
      : []),
    ...(version >= 7
      ? ([["discord_reply_conflicts", ["pairing", "channel", "stamp", "root"]]] as const)
      : []),
    ...(version >= 9
      ? ([["discord_reply_origins", ["stamp", "pairing", "channel", "root"]]] as const)
      : []),
    ...(version >= 11
      ? ([["discord_identity_origins", ["id", "bot", "owner", "parent", "friend"]]] as const)
      : []),
    ...(version >= 12 ? ([["discord_intents", ["message", "envelope", "prompt"]]] as const) : []),
  ]);
  const optionalTables = new Map<string, readonly string[]>([
    ["replies", ["pairing", "channel", "stamp", "root"]],
    ["polling", ["bot", "offset"]],
  ]);
  validateBaseTables(db, expectedTables, optionalTables);
  const pairings = db.query<Pairing & { singleton: number }, []>("SELECT * FROM pairing").all();
  const p = pairings[0];
  if (
    pairings.length > 1 ||
    (p &&
      (p.singleton !== 1 ||
        !discordRevision(p.id) ||
        !/^[A-Za-z0-9_.-]+$/.test(p.botToken) ||
        !discordId(p.bot) ||
        p.team !== p.bot ||
        !discordId(p.owner) ||
        p.bot === p.owner ||
        (p.dm !== null && !validTarget(p.dm)) ||
        p.notify !== null ||
        !counter(p.since) ||
        !counter(p.cursor) ||
        !counter(p.heartbeat) ||
        (version >= 3 && p.approvals !== 0) ||
        (version >= 5 &&
          (!readableSuggestions(p.suggestions) ||
            (p.briefing !== null && !validTime(p.briefing)) ||
            (p.lastBriefing !== null && !validDay(p.lastBriefing))))))
  )
    throw new Error("Invalid discord pairing");
  if (
    db
      .query<Binding, []>("SELECT * FROM bindings")
      .all()
      .some(
        (row) => !readableBinding(version < 6 ? { ...row, activity: "detailed" } : row, "discord"),
      )
  )
    throw new Error("Invalid discord binding");
  const validPairings = new Set<string>(p ? [p.id] : []);
  if (version >= 6) {
    for (const row of db.query<Identity, []>("SELECT * FROM identities").all()) {
      if (
        !p ||
        !discordId(row.bot) ||
        row.bot === p.bot ||
        row.bot === p.owner ||
        row.pairing !== p.id ||
        row.id === p.id ||
        !discordRevision(row.id) ||
        nameProblem("friend", row.friend) !== null ||
        !/^[A-Za-z0-9_.-]+$/.test(row.botToken) ||
        !counter(row.heartbeat)
      )
        throw new Error("Invalid discord friend identity");
      validPairings.add(row.id);
    }
    if (
      db
        .query<DiscordThread, []>("SELECT * FROM discord_threads")
        .all()
        .some(
          (row) => row.pairing !== p?.id || !discordRevision(row.revision) || !readableThread(row),
        )
    )
      throw new Error("Invalid discord thread");
  }
  const intents =
    version >= 12
      ? new Map(
          db
            .query<{ message: number; envelope: string; prompt: string }, []>(
              "SELECT * FROM discord_intents",
            )
            .all()
            .map((row) => [row.message, row]),
        )
      : null;
  const messages = db
    .query<DiscordMessage & { due: number }, []>("SELECT * FROM messages ORDER BY id")
    .all();
  const lastByThread = new Map<string, Message>();
  for (const row of messages) {
    const dm = row.channel.startsWith("D");
    const key = row.pairing + ":" + row.channel + ":" + row.root;
    const previous = lastByThread.get(key);
    const command = row.command ?? null;
    const anchor = row.anchor ?? null;
    if (
      !validPairings.has(row.pairing) ||
      !positiveId(row.id) ||
      !discordChannel(row.channel) ||
      !discordId(row.stamp) ||
      !discordId(row.root) ||
      (dm ? row.revision !== row.pairing : !discordRevision(row.revision)) ||
      (!(dm && row.target === "") && !validTarget(row.target)) ||
      command === "channel-address" ||
      command === "channel-override" ||
      (!validStoredCommand(command, dm, "discord") &&
        !/^view:(whats-going-on|daily-review|team|tasks|help)$/.test(command ?? "")) ||
      !validLinkOnlyAnchor(command, dm, row.target, anchor) ||
      !counter(row.due) ||
      !["queued", "waiting", "attention", "done", "blocked", "info", "linked", "posting"].includes(
        row.state,
      ) ||
      (row.task !== null && !positiveId(row.task)) ||
      (["waiting", "attention", "done"].includes(row.state) && row.task === null) ||
      (["queued", "linked"].includes(row.state) && row.task !== null) ||
      (row.previous === null
        ? row.root !== row.stamp || previous !== undefined
        : row.root === row.stamp ||
          previous?.id !== row.previous ||
          previous.revision !== row.revision ||
          previous.target !== row.target ||
          (previous.command ?? null) !== command ||
          (previous.anchor ?? null) !== anchor)
    )
      throw new Error("Invalid discord message");
    if (intents) {
      const intent = intents.get(row.id);
      if (
        !intent ||
        intent.envelope !== discordIntent(row.pairing, row) ||
        ((row.state === "queued" || row.state === "posting") &&
          intent.prompt !== digest(row.prompt))
      )
        throw new Error("Invalid discord intent");
    }
    lastByThread.set(key, row);
  }
  if (version >= 3 && db.query("SELECT 1 FROM cards LIMIT 1").get())
    throw new Error("Invalid discord approval card");
  if (
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='replies'").get() &&
    db
      .query<Reply, []>("SELECT * FROM replies")
      .all()
      .some(
        (row) =>
          !validPairings.has(row.pairing) ||
          !discordChannel(row.channel) ||
          !discordId(row.stamp) ||
          !discordId(row.root),
      )
  )
    throw new Error("Invalid discord reply");
}

export type Network = "slack" | "telegram" | "discord";
export const pathFor = (home: string, network: Network = "slack") => join(home, network + ".db");
export function openStore(home: string, network: Network = "slack", inspect = false) {
  const path = pathFor(home, network);
  if (!inspect) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const stat = inspect
    ? lstatSync(path, { bigint: false, throwIfNoEntry: false })
    : lstatSync(path, { bigint: false, throwIfNoEntry: true });
  const secure = (file: NonNullable<typeof stat>) =>
    file.isFile() &&
    (file.mode & 0o077) === 0 &&
    (network !== "discord" || ((file.mode & 0o600) === 0o600 && file.nlink === 1));
  if (stat && !secure(stat)) throw new Error("Insecure " + network + " store");
  const assertFile = () => {
    if (!stat) return;
    const now = lstatSync(path);
    if (now.dev !== stat.dev || now.ino !== stat.ino || !secure(now))
      throw new Error(network + " store replaced or insecure");
  };
  let db = new Database(stat ? path : ":memory:", { readonly: inspect && !!stat, strict: true });
  try {
    assertFile();
    db.exec("PRAGMA busy_timeout=3000;");
    const latest = network === "discord" ? 13 : 6;
    const storedVersion = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()!.user_version;
    // Inspect older stores with their migrations applied to a private SQLite snapshot.
    if (inspect && stat && storedVersion !== latest) {
      const snapshot = Database.deserialize(db.serialize());
      db.close();
      db = snapshot;
    }
    if (!inspect) db.exec("PRAGMA secure_delete=ON;");
    if (!inspect || storedVersion !== latest)
      db.transaction(() => {
        const version = db
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get()?.user_version;
        if (version === 0 && !db.query("SELECT name FROM sqlite_master WHERE type='table'").get())
          db.exec(schema);
        else if (!version || version < 1 || version > latest)
          throw new Error("Unknown " + network + " store");
        else if (network === "slack" && version < 6) validateSlackMigrationState(db, version);
        else if (network === "telegram" && version < 6) validateTelegramMigrationState(db, version);
        else if (network === "discord" && version < 13) validateDiscordMigrationState(db, version);
        if (version === 0 || version === 1)
          db.exec(`
        CREATE TABLE retired(team TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,
          PRIMARY KEY(team,channel,stamp)) STRICT;
        PRAGMA user_version=2;`);
        if (version < 3)
          db.exec(`
        ALTER TABLE pairing ADD COLUMN approvals INTEGER NOT NULL DEFAULT 0 CHECK(approvals IN(0,1));
        CREATE TABLE notices(pairing TEXT NOT NULL,task INTEGER NOT NULL,at INTEGER NOT NULL,channel TEXT NOT NULL,
          PRIMARY KEY(pairing,task)) STRICT;
        CREATE TABLE cards(
          token TEXT PRIMARY KEY,pairing TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,
          task INTEGER NOT NULL,request TEXT NOT NULL,fingerprint TEXT NOT NULL,expires INTEGER NOT NULL,
          channel TEXT,stamp TEXT,app TEXT,state TEXT NOT NULL,
          UNIQUE(pairing,task,request)
        ) STRICT;
        CREATE INDEX cards_state ON cards(state);
        PRAGMA user_version=3;`);
        if (version < 4)
          db.exec(`
          ALTER TABLE messages ADD COLUMN command TEXT;
          ALTER TABLE messages ADD COLUMN anchor TEXT;
          PRAGMA user_version=4;`);
        if (version < 5)
          db.exec(`
        ALTER TABLE pairing ADD COLUMN suggestions INTEGER NOT NULL DEFAULT 0 CHECK(suggestions IN(0,1));
        ALTER TABLE pairing ADD COLUMN briefing TEXT;
        ALTER TABLE pairing ADD COLUMN lastBriefing TEXT;
        PRAGMA user_version=5;`);
        if (network === "slack" && version < 6)
          db.exec(`
        CREATE TABLE slack_turns(
          message INTEGER PRIMARY KEY,
          mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
          stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
          card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
          card_stamp TEXT,
          card_app TEXT,
          card_digest TEXT,
          card_updated INTEGER NOT NULL DEFAULT 0,
          final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
          reaction TEXT,
          CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
          CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
        ) STRICT;
        CREATE INDEX slack_cards ON slack_turns(card_stamp) WHERE card_stamp IS NOT NULL;
        PRAGMA user_version=6;`);
        if (network !== "slack")
          db.exec(`
        CREATE TABLE IF NOT EXISTS replies(pairing TEXT,channel TEXT,stamp TEXT,root TEXT,PRIMARY KEY(pairing,channel,stamp)) STRICT;
        CREATE TABLE IF NOT EXISTS polling(bot TEXT PRIMARY KEY,offset INTEGER NOT NULL) STRICT;`);
        if (network === "telegram" && version < 6)
          db.exec(`
        CREATE TABLE chat_turns(
          message INTEGER PRIMARY KEY,
          mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
          stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
          card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
          card_channel TEXT,
          card_stamp TEXT,
          card_app TEXT,
          card_digest TEXT,
          card_updated INTEGER NOT NULL DEFAULT 0,
          final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
          reaction TEXT,
          CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
          CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
        ) STRICT;
        CREATE INDEX chat_cards ON chat_turns(card_stamp) WHERE card_stamp IS NOT NULL;
        PRAGMA user_version=6;`);
        if (network === "discord" && version < 6)
          db.exec(`
        ALTER TABLE bindings ADD COLUMN activity TEXT NOT NULL DEFAULT 'detailed'
          CHECK(activity IN ('summary','detailed'));
        ALTER TABLE messages ADD COLUMN discord_thread INTEGER NOT NULL DEFAULT 0
          CHECK(discord_thread IN (0,1));
        CREATE TABLE identities(
          bot TEXT PRIMARY KEY,friend TEXT NOT NULL UNIQUE,id TEXT NOT NULL UNIQUE,pairing TEXT NOT NULL,
          botToken TEXT NOT NULL,heartbeat INTEGER NOT NULL DEFAULT 0,problem TEXT
        ) STRICT;
        CREATE TABLE discord_events(stamp TEXT PRIMARY KEY) STRICT;
        INSERT OR IGNORE INTO discord_events SELECT stamp FROM messages;
        INSERT OR IGNORE INTO discord_events SELECT stamp FROM retired;
        CREATE TABLE discord_threads(
          root TEXT PRIMARY KEY,pairing TEXT NOT NULL,channel TEXT NOT NULL,guild TEXT NOT NULL,
          revision TEXT NOT NULL,activity TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending'
        ) STRICT;
        CREATE TABLE discord_updates(message TEXT NOT NULL, event TEXT NOT NULL,
          PRIMARY KEY(message,event)) STRICT;
        PRAGMA user_version=6;`);
        if (network === "discord" && version < 7)
          db.exec(`CREATE TABLE discord_reply_conflicts(
          pairing TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL, root TEXT NOT NULL,
          PRIMARY KEY(pairing,channel,stamp,root)
        ) STRICT;
        PRAGMA user_version=7;`);
        if (network === "discord" && version < 8)
          db.exec(`
          ALTER TABLE messages ADD COLUMN discord_via TEXT NOT NULL DEFAULT 'legacy';
          ALTER TABLE messages ADD COLUMN discord_ref TEXT;
          ALTER TABLE messages ADD COLUMN discord_dm TEXT;
          PRAGMA user_version=8;`);
        if (network === "discord" && version < 9)
          db.exec(`
          CREATE TABLE discord_reply_origins(
            stamp TEXT PRIMARY KEY, pairing TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL
          ) STRICT;
          CREATE INDEX discord_references ON messages(discord_ref) WHERE discord_ref IS NOT NULL;
          ALTER TABLE messages ADD COLUMN discord_dm_blocked INTEGER NOT NULL DEFAULT 0
            CHECK(discord_dm_blocked IN (0,1));
          PRAGMA user_version=9;`);
        if (network === "discord" && version < 10)
          db.exec(`
          ALTER TABLE messages ADD COLUMN discord_dm_delivery_failed INTEGER NOT NULL DEFAULT 0
            CHECK(discord_dm_delivery_failed IN (0,1));
          UPDATE messages SET discord_dm_delivery_failed=1, discord_dm_blocked=0
            WHERE discord_dm_blocked=1 AND state IN ('done','info','linked','blocked');
          PRAGMA user_version=10;`);
        if (network === "discord" && version < 11)
          db.exec(`
          CREATE TABLE discord_identity_origins(
            id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner TEXT NOT NULL, parent TEXT, friend TEXT,
            CHECK((parent IS NULL) = (friend IS NULL))
          ) STRICT;
          CREATE UNIQUE INDEX discord_primary_origin ON discord_identity_origins((1)) WHERE parent IS NULL;
          INSERT INTO discord_identity_origins SELECT id,bot,owner,NULL,NULL FROM pairing;
          INSERT OR IGNORE INTO discord_identity_origins
            SELECT i.id,i.bot,p.owner,i.pairing,i.friend FROM identities i JOIN pairing p ON i.pairing=p.id;
          PRAGMA user_version=11;`);
        if (network === "discord" && version < 12) {
          db.exec(`CREATE TABLE discord_intents(
          message INTEGER PRIMARY KEY, envelope TEXT NOT NULL, prompt TEXT NOT NULL
        ) STRICT;`);
          for (const row of db.query<DiscordMessage, []>("SELECT * FROM messages").all())
            db.run("INSERT INTO discord_intents VALUES(?,?,?)", [
              row.id,
              discordIntent(row.pairing, row),
              digest(row.prompt),
            ]);
          db.exec("PRAGMA user_version=12;");
        }
        if (network === "discord" && version < 13) {
          db.exec(`
          ALTER TABLE messages ADD COLUMN discord_chat TEXT;
          ALTER TABLE messages ADD COLUMN discord_guild TEXT;
          CREATE TABLE chat_turns(
            message INTEGER PRIMARY KEY,
            mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
            stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
            card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
            card_channel TEXT,
            card_stamp TEXT,
            card_app TEXT,
            card_digest TEXT,
            card_updated INTEGER NOT NULL DEFAULT 0,
            final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
            reaction TEXT,
            CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
            CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
          ) STRICT;
          CREATE INDEX chat_cards ON chat_turns(card_stamp) WHERE card_stamp IS NOT NULL;
          PRAGMA user_version=13;`);
        }
      }).immediate();
    const damagedPreferences = (p: Pairing) =>
      [
        p.dm !== null && !validTarget(p.dm) ? "dm" : null,
        !readableSuggestions(p.suggestions) ? "suggestions" : null,
        p.briefing !== null && !validTime(p.briefing) ? "briefing" : null,
        p.lastBriefing !== null && !validDay(p.lastBriefing) ? "lastBriefing" : null,
      ].flatMap((name) => (name ? [name] : []));
    const savedPairing = () => db.query<Pairing, []>("SELECT * FROM pairing").get();
    const damagedDM = (p: Pairing) => {
      const saved = savedPairing();
      return (
        p.friend === undefined && saved?.id === p.id && damagedPreferences(saved).includes("dm")
      );
    };
    const primaryOrigin = () =>
      db
        .query<DiscordIdentityOrigin, []>(
          "SELECT * FROM discord_identity_origins WHERE parent IS NULL",
        )
        .get();
    const readablePrimary = (p: Pairing, origin: DiscordIdentityOrigin | null) =>
      !!origin &&
      discordRevision(p.id) &&
      discordId(p.bot) &&
      discordId(p.owner) &&
      p.bot !== p.owner &&
      p.team === p.bot &&
      origin.id === p.id &&
      origin.bot === p.bot &&
      origin.owner === p.owner;
    const readableCredential = (p: Pairing) => /^[A-Za-z0-9_.-]+$/.test(p.botToken);
    const damagedPairing = () => {
      assertFile();
      const p = savedPairing();
      if (network === "slack") return !!p && !readableSlackIdentity(p);
      if (network === "telegram")
        return (
          !!p &&
          (!/^\d+:[A-Za-z0-9_-]+$/.test(p.botToken) ||
            !discordId(p.bot) ||
            p.team !== p.bot ||
            !discordId(p.owner) ||
            p.bot === p.owner)
        );
      const origin = primaryOrigin();
      return p ? !readablePrimary(p, origin) || !readableCredential(p) : !!origin;
    };
    const rememberDiscordIdentity = (
      id: string,
      bot: string,
      owner: string,
      parent: string | null = null,
      friend: string | null = null,
    ) =>
      db.run("INSERT INTO discord_identity_origins VALUES(?,?,?,?,?)", [
        id,
        bot,
        owner,
        parent,
        friend,
      ]);
    const routingPairing = () => {
      assertFile();
      const p = savedPairing();
      if (network === "discord" && p && !readablePrimary(p, primaryOrigin())) return null;
      const damaged = p ? damagedPreferences(p) : [];
      if (!p || !damaged.length) return p;
      if (network !== "discord" && damaged.some((preference) => preference !== "dm"))
        throw new Error("Unreadable " + network + " preferences");
      return {
        ...p,
        dm: damaged.includes("dm") ? null : p.dm,
        briefing:
          damaged.includes("briefing") || damaged.includes("lastBriefing") ? null : p.briefing,
        lastBriefing: damaged.includes("lastBriefing") ? null : p.lastBriefing,
      };
    };
    const current = () => {
      const p = routingPairing();
      return network === "discord" && p && !readableCredential(p) ? null : p;
    };
    const identities = () =>
      network === "discord"
        ? db.query<Identity, []>("SELECT * FROM identities ORDER BY bot").all()
        : [];
    const knownFriendIdentity = (bot: string, friend: string | null = null) =>
      !!db
        .query(
          `SELECT 1 FROM identities WHERE bot=? OR friend=?
         UNION ALL
         SELECT 1 FROM discord_identity_origins WHERE parent IS NOT NULL AND (bot=? OR friend=?)
         LIMIT 1`,
        )
        .get(bot, friend, bot, friend);
    const readableIdentity = (row: Identity, p: Pairing) =>
      discordId(row.bot) &&
      row.bot !== p.bot &&
      row.bot !== p.owner &&
      row.pairing === p.id &&
      row.id !== p.id &&
      discordRevision(row.id) &&
      !nameProblem("friend", row.friend) &&
      /^[A-Za-z0-9_.-]+$/.test(row.botToken) &&
      Number.isSafeInteger(row.heartbeat) &&
      row.heartbeat >= 0 &&
      !!db
        .query(
          "SELECT 1 FROM discord_identity_origins WHERE id=? AND bot=? AND owner=? AND parent=? AND friend=?",
        )
        .get(row.id, row.bot, p.owner, p.id, row.friend);
    const paired = (p: Pairing) => {
      const parent = p.friend === undefined ? current() : routingPairing();
      if (!parent) return undefined;
      if (network === "discord" && p.team !== p.bot) return undefined;
      if (p.friend === undefined)
        return parent.id === p.id &&
          (network !== "discord" ||
            (p.bot === parent.bot && p.botToken === parent.botToken && p.owner === parent.owner))
          ? parent
          : undefined;
      const row = db.query<Identity, [string]>("SELECT * FROM identities WHERE bot=?").get(p.bot);
      if (
        !row ||
        !readableIdentity(row, parent) ||
        row.id !== p.id ||
        row.friend !== p.friend ||
        row.botToken !== p.botToken ||
        parent.owner !== p.owner
      )
        return undefined;
      return asPairing(parent, row);
    };
    const asPairing = (parent: Pairing, row: Identity): Pairing => ({
      ...parent,
      ...row,
      team: row.bot,
      dm: row.friend,
      notify: null,
      suggestions: 0,
      briefing: null,
      lastBriefing: null,
    });
    const friends = (parent: Pairing) =>
      identities()
        .filter((row) => readableIdentity(row, parent))
        .map((row) => asPairing(parent, row));
    const thread = (root: string) =>
      network === "discord"
        ? db.query<DiscordThread, [string]>("SELECT * FROM discord_threads WHERE root=?").get(root)
        : null;
    const binding = (channel: string) =>
      db.query<Binding, [string]>("SELECT * FROM bindings WHERE channel=?").get(channel);
    const turnsTable = network === "slack" ? "slack_turns" : "chat_turns";
    const turn = (message: number) =>
      db.query<ChatTurn, [number]>("SELECT * FROM " + turnsTable + " WHERE message=?").get(message);
    const taskStopped = (pairing: string, task?: number) =>
      !!db
        .query(`SELECT 1 FROM messages m LEFT JOIN ${turnsTable} t ON t.message=m.id
        WHERE m.pairing=? AND (m.state='stopped' OR t.stop_requested=1)
        AND (? IS NULL OR m.task=?) LIMIT 1`)
        .get(pairing, task ?? null, task ?? null);
    const slackTurn = turn;
    const slackTaskStopped = taskStopped;
    const predecessor = (p: Pairing, m: Message) =>
      db
        .query<Message, [string, string, string, number]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id<? ORDER BY id DESC LIMIT 1",
        )
        .get(p.id, m.channel, m.root, m.id);
    // Called in the enqueue transaction. An orphan intent still reserves its ID.
    const nextDiscordMessageId = () => {
      let id = db
        .query<{ next: number }, []>("SELECT COALESCE(MAX(id),0)+1 AS next FROM messages")
        .get()!.next;
      const reserved = db.query("SELECT 1 FROM discord_intents WHERE message=?");
      while (Number.isSafeInteger(id) && reserved.get(id)) id++;
      if (!Number.isSafeInteger(id)) throw new Error("Discord message ID exhausted");
      return id;
    };
    const rememberDiscordIntent = (id: number, replace = false) => {
      const row = db.query<DiscordMessage, [number]>("SELECT * FROM messages WHERE id=?").get(id);
      if (!row) throw new Error("Missing Discord message");
      db.run(
        replace
          ? "UPDATE discord_intents SET envelope=?2,prompt=?3 WHERE message=?1"
          : "INSERT INTO discord_intents VALUES(?,?,?)",
        [id, discordIntent(row.pairing, row), digest(row.prompt)],
      );
    };
    const readableEnvelope = (p: Pairing, m: Message) => {
      const intent = db
        .query<{ envelope: string; prompt: string }, [number]>(
          "SELECT envelope,prompt FROM discord_intents WHERE message=?",
        )
        .get(m.id);
      if (
        !intent ||
        intent.envelope !== discordIntent(p.id, m) ||
        ((m.state === "queued" || m.state === "posting") && intent.prompt !== digest(m.prompt))
      )
        return false;
      const route = thread(m.root);
      const dm = m.channel.startsWith("D");
      const currentBinding = binding("C" + m.channel.slice(1));
      return !(
        !discordChannel(m.channel) ||
        !discordId(m.stamp) ||
        !discordId(m.root) ||
        !discordRevision(m.revision) ||
        ![
          "queued",
          "posting",
          "waiting",
          "attention",
          "done",
          "blocked",
          "stopped",
          "info",
          "linked",
        ].includes(m.state) ||
        (m.anchor !== null && !m.command) ||
        (m.state === "posting" && (m.previous !== null || m.task !== null || !m.command)) ||
        (m.stamp === m.root) !== (m.previous === null) ||
        (m.task !== null && (!Number.isSafeInteger(m.task) || m.task < 1)) ||
        (["waiting", "attention", "done"].includes(m.state) && m.task === null) ||
        (["queued", "linked"].includes(m.state) && m.task !== null) ||
        (m.target !== "" && !validTarget(m.target)) ||
        (p.friend !== undefined && (m.target !== p.friend || m.command !== null)) ||
        (currentBinding && (dm || !readableBinding(currentBinding))) ||
        (dm && (m.revision !== p.id || !!thread(m.channel.slice(1)))) ||
        (m.discord_dm !== null &&
          (!dm || m.discord_via === "legacy" || m.discord_dm !== m.channel.slice(1))) ||
        (m.discord_chat != null &&
          (dm ||
            m.discord_thread === 1 ||
            !discordId(m.discord_chat) ||
            !discordId(m.discord_guild))) ||
        (m.discord_guild != null &&
          (dm || !discordId(m.discord_guild) || (!!route && m.discord_guild !== route.guild))) ||
        (m.discord_via === "implicit" && (!dm || p.friend !== undefined)) ||
        (p.friend === undefined &&
          currentBinding?.revision === m.revision &&
          currentBinding.target !== m.target &&
          !m.command?.startsWith("slash-prompt:") &&
          m.command !== "channel-address" &&
          m.command !== "channel-override") ||
        (route &&
          currentBinding?.revision === m.revision &&
          route.activity !== currentBinding.activity) ||
        (m.command !== null &&
          !dm &&
          m.command !== "channel-address" &&
          m.command !== "channel-override" &&
          !m.command.startsWith("slash:") &&
          !m.command.startsWith("slash-prompt:") &&
          !m.command.startsWith("view:")) ||
        (m.discord_thread === 1
          ? !route || !validThread(route, m, p)
          : m.discord_thread !== 0 || !!route) ||
        (m.state === "queued" && !m.command && !m.prompt.trim())
      );
    };
    const reply = (p: Pairing, channel: string, stamp: string) =>
      db
        .query<Reply, [string, string, string]>(
          "SELECT * FROM replies WHERE pairing=? AND channel=? AND stamp=?",
        )
        .get(p.id, channel, stamp);
    const readableReplyRoot = (p: Pairing, row: Reply) => {
      const route = thread(row.root);
      const threadChannel = route && row.channel === "C" + route.root;
      if (threadChannel && (!readableThread(route) || row.pairing !== route.pairing)) return false;
      const first = threadChannel
        ? db
            .query<Message, [string, string, string, string]>(
              "SELECT * FROM messages WHERE pairing=? AND channel=? AND stamp=? AND root=?",
            )
            .get(row.pairing, route.channel, row.root, row.root)
        : db
            .query<Message, [string, string, string, string]>(
              "SELECT * FROM messages WHERE pairing=? AND (CASE WHEN discord_chat IS NOT NULL THEN 'C'||discord_chat ELSE channel END)=? AND stamp=? AND root=?",
            )
            .get(row.pairing, row.channel, row.root, row.root);
      return !!first && readableEnvelope(p, first);
    };
    const replyOrigin = (stamp: string) =>
      db.query<Reply, [string]>("SELECT * FROM discord_reply_origins WHERE stamp=?").get(stamp);
    const sameReply = (source: Reply, row: Reply) =>
      source.pairing === row.pairing && source.channel === row.channel && source.root === row.root;
    const recordDiscordReply = (p: Pairing, channel: string, stamp: string, root: string) =>
      db
        .transaction(() => {
          if (!paired(p)) return;
          db.run("INSERT OR IGNORE INTO discord_reply_origins VALUES(?,?,?,?)", [
            stamp,
            p.id,
            channel,
            root,
          ]);
          db.run("INSERT OR IGNORE INTO replies VALUES(?,?,?,?)", [p.id, channel, stamp, root]);
        })
        .immediate();
    const unreadableReplyWitness = (row: Reply) => {
      const origin = replyOrigin(row.stamp);
      if (origin && !sameReply(origin, row)) return true;
      // Pre-upgrade replies lack an original-delivery record. Retain the route
      // evidence accepted with every earlier reply, even if its turn is damaged.
      return !!db
        .query(
          `SELECT 1 FROM messages WHERE discord_ref=? AND (
          discord_via='inbound' OR pairing<>? OR root<>? OR
          CASE
            WHEN discord_thread=1 THEN 'C'||root
            WHEN discord_chat IS NOT NULL THEN 'C'||discord_chat
            ELSE channel
          END <>?
        ) LIMIT 1`,
        )
        .get(row.stamp, row.pairing, row.root, row.channel);
    };
    const readableReply = (p: Pairing, row: Reply) =>
      discordChannel(row.channel) &&
      discordId(row.stamp) &&
      discordId(row.root) &&
      !unreadableReplyWitness(row) &&
      readableReplyRoot(p, row) &&
      !db
        .query(
          "SELECT 1 FROM discord_reply_conflicts WHERE pairing=? AND channel=? AND stamp=? AND root=?",
        )
        .get(row.pairing, row.channel, row.stamp, row.root);
    const recordReplyConflict = (row: Reply) =>
      db.run("INSERT OR IGNORE INTO discord_reply_conflicts VALUES(?,?,?,?)", [
        row.pairing,
        row.channel,
        row.stamp,
        row.root,
      ]);
    const readableMessage = (p: Pairing, m: Message) => {
      const earlier =
        m.previous === null
          ? []
          : db
              .query<Message, [string, string, string, number]>(
                "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id<? ORDER BY id",
              )
              .all(p.id, m.channel, m.root, m.id);
      const seen = new Set<string>();
      let previous: Message | undefined;
      for (const row of [...earlier, m]) {
        if (
          !readableEnvelope(p, row) ||
          row.previous !== (previous?.id ?? null) ||
          row.revision !== m.revision ||
          row.target !== m.target ||
          row.command !== m.command ||
          row.anchor !== m.anchor ||
          row.discord_thread !== m.discord_thread ||
          (row.discord_chat ?? null) !== (m.discord_chat ?? null) ||
          (row.discord_guild ?? null) !== (m.discord_guild ?? null)
        )
          return false;
        const via = row.discord_via;
        const ref = row.discord_ref;
        if (via === "reply" || via === "embedded" || via === "inbound") {
          if (!previous || !discordId(ref)) return false;
          const channel =
            row.discord_thread === 1
              ? "C" + row.root
              : row.discord_chat != null
                ? "C" + row.discord_chat
                : row.channel;
          const mapping = reply(p, channel, ref);
          if (via === "inbound") {
            if (mapping || !seen.has(ref)) return false;
          } else if (mapping) {
            if (mapping.root !== row.root || !readableReply(p, mapping)) return false;
          } else if (
            via !== "embedded" ||
            !!replyOrigin(ref) ||
            db
              .query(
                "SELECT 1 FROM discord_reply_conflicts WHERE pairing=? AND channel=? AND stamp=?",
              )
              .get(p.id, channel, ref)
          )
            return false;
        } else if (
          ref !== null ||
          (via === "legacy" &&
            previous &&
            db
              .query(
                `SELECT 1 FROM discord_reply_conflicts AS conflict
            JOIN replies USING(pairing,channel,stamp,root)
            WHERE conflict.pairing=? AND conflict.channel=? AND conflict.root=?`,
              )
              .get(p.id, row.channel, row.root)) ||
          (via !== "legacy" &&
            (previous
              ? (via !== "thread" || row.discord_thread !== 1) &&
                (via !== "chat-thread" || !discordId(row.discord_chat))
              : via !== "direct" && via !== "implicit"))
        )
          return false;
        seen.add(row.stamp);
        previous = row;
      }
      return true;
    };
    const discordRoute = (p: Pairing, m: Message) => {
      if (!readableMessage(p, m)) return { state: "damaged" as const, share: false };
      const pairedNow = paired(p);
      const bound = m.channel.startsWith("C") ? binding(m.channel) : null;
      const access = channelAccess(network, p, m.channel, bound, m.revision);
      if (!pairedNow || !access) return { state: "revoked" as const, share: false };
      if (
        !readableSuggestions(pairedNow.suggestions) &&
        ((m.discord_via === "implicit" && m.state === "queued") ||
          (m.previous !== null &&
            db
              .query(
                "SELECT 1 FROM messages WHERE pairing=? AND channel=? AND stamp=? AND discord_via='implicit' AND state='queued'",
              )
              .get(p.id, m.channel, m.root)))
      )
        return { state: "damaged" as const, share: false };
      return {
        state: "active" as const,
        share: access.share,
      };
    };
    const requestStop = (
      pairing: string,
      channel: string,
      row: Message,
      cardStamp: string,
      cardApp: string | null = null,
      cardChannel: string | null = null,
    ) => {
      const activeTurn = turn(row.id);
      if (
        !activeTurn ||
        activeTurn.card_state !== "active" ||
        activeTurn.card_stamp !== cardStamp ||
        (cardApp !== null && activeTurn.card_app !== cardApp) ||
        (cardChannel !== null && (activeTurn.card_channel ?? channel) !== cardChannel) ||
        activeTurn.stop_requested !== 0 ||
        activeTurn.final_state !== null
      )
        return false;
      db.run(
        "UPDATE " + turnsTable + " SET stop_requested=1 WHERE message=? AND stop_requested=0",
        [row.id],
      );
      db.run("UPDATE messages SET due=0 WHERE id=? AND pairing=?", [row.id, pairing]);
      const parent = network === "discord" ? routingPairing() : current();
      const ownerPairing =
        parent?.id === pairing
          ? parent
          : network === "discord" && parent
            ? friends(parent).find((candidate) => candidate.id === pairing)
            : undefined;
      const activeParents = new Set<number>([row.id]);
      for (const candidate of db
        .query<Message, [string, string, string, number]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id>? ORDER BY id",
        )
        .all(pairing, channel, row.root, row.id)) {
        if (
          candidate.previous === null ||
          !activeParents.has(candidate.previous) ||
          candidate.state !== "queued" ||
          candidate.revision !== row.revision ||
          candidate.target !== row.target ||
          candidate.command !== row.command ||
          candidate.anchor !== row.anchor ||
          (network === "discord" &&
            (!ownerPairing || discordRoute(ownerPairing, candidate).state !== "active"))
        )
          continue;
        db.run("UPDATE messages SET state='stopped',prompt='' WHERE id=? AND pairing=?", [
          candidate.id,
          pairing,
        ]);
        activeParents.add(candidate.id);
      }
      return true;
    };
    const forgetDiscordMessages = (p: Pairing) => {
      const healthyReplies = db
        .query<Reply, [string]>("SELECT * FROM replies WHERE pairing=?")
        .all(p.id)
        .filter((row) => readableReply(p, row));
      const healthyMessages = db
        .query<Message, [string]>("SELECT * FROM messages WHERE pairing=?")
        .all(p.id)
        .filter((m) => discordRoute(p, m).state !== "damaged");
      for (const row of healthyReplies) {
        db.run("DELETE FROM replies WHERE pairing=? AND channel=? AND stamp=?", [
          row.pairing,
          row.channel,
          row.stamp,
        ]);
        db.run("DELETE FROM discord_reply_origins WHERE stamp=?", [row.stamp]);
      }
      for (const row of healthyMessages) {
        db.run("DELETE FROM chat_turns WHERE message=?", [row.id]);
        db.run("DELETE FROM discord_updates WHERE message=?", [row.stamp]);
        db.run("DELETE FROM discord_intents WHERE message=?", [row.id]);
        db.run("DELETE FROM messages WHERE id=?", [row.id]);
      }
      const routes = db
        .query<DiscordThread, [string]>(
          `SELECT * FROM discord_threads AS t WHERE pairing=?
          AND NOT EXISTS (SELECT 1 FROM messages WHERE root=t.root)
          AND NOT EXISTS (SELECT 1 FROM replies WHERE root=t.root)`,
        )
        .all(p.id);
      for (const route of routes)
        if (readableThread(route)) db.run("DELETE FROM discord_threads WHERE root=?", [route.root]);
    };
    const forgetFriend = (p: Pairing) => {
      forgetDiscordMessages(p);
      db.run("DELETE FROM identities WHERE id=?", [p.id]);
      db.run("DELETE FROM discord_identity_origins WHERE id=?", [p.id]);
    };
    const forget = () =>
      db
        .transaction(() => {
          if (network === "discord") {
            if (damagedPairing()) throw new Error("Unreadable Discord pairing. Repair discord.db.");
            const p = current();
            if (p) {
              for (const friend of friends(p)) forgetFriend(friend);
              forgetDiscordMessages(p);
              db.run("DELETE FROM discord_identity_origins WHERE id=? AND parent IS NULL", [p.id]);
            }
            for (const row of db.query<Binding, []>("SELECT * FROM bindings").all())
              if (readableBinding(row))
                db.run("DELETE FROM bindings WHERE channel=?", [row.channel]);
            db.exec("DELETE FROM pairing; DELETE FROM notices;");
            return;
          }
          if (network !== "slack")
            db.exec("DELETE FROM chat_turns; DELETE FROM replies; DELETE FROM polling;");
          else db.exec("DELETE FROM slack_turns;");
          // Drop all prompts, routes and credentials. Keep only enough to reject
          // retries even if a new pairing would use a different task scope.
          db.exec(`INSERT OR IGNORE INTO retired SELECT p.team,m.channel,m.stamp
        FROM pairing p JOIN messages m ON m.pairing=p.id;
        DELETE FROM pairing; DELETE FROM bindings; DELETE FROM messages; DELETE FROM cards; DELETE FROM notices;`);
        })
        .immediate();
    const status = () => {
      const p = current();
      const routing = network === "discord" ? routingPairing() : p;
      const pairings = new Map(
        [...(p ? [p] : []), ...(routing ? friends(routing) : [])].map((item) => [item.id, item]),
      );
      const friendStatus = identities().map((row) => {
        const healthy = routing && readableIdentity(row, routing);
        return {
          bot: discordId(row.bot) ? row.bot : null,
          friend: !nameProblem("friend", row.friend) ? row.friend : null,
          active: !!healthy && row.heartbeat > Date.now() - 30000,
          problem: healthy ? row.problem : "Unreadable Friend pairing. Repair discord.db.",
        };
      });
      if (network === "discord")
        for (const row of db
          .query<DiscordIdentityOrigin, []>(
            `SELECT * FROM discord_identity_origins AS origin WHERE parent IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM identities WHERE id=origin.id OR bot=origin.bot)`,
          )
          .all()) {
          friendStatus.push({
            bot: discordId(row.bot) ? row.bot : null,
            friend: row.friend && !nameProblem("friend", row.friend) ? row.friend : null,
            active: false,
            problem: "Unreadable Friend pairing. Repair discord.db.",
          });
        }
      const damagedItems =
        network === "discord"
          ? db
              .query<DiscordMessage, []>("SELECT * FROM messages ORDER BY id")
              .all()
              .filter((row) => {
                const pairing = pairings.get(row.pairing);
                return !pairing || discordRoute(pairing, row).state === "damaged";
              })
              .map((row) => ({ id: row.id, stamp: discordId(row.stamp) ? row.stamp : null }))
          : [];
      const threadRows =
        network === "discord"
          ? db.query<DiscordThread, []>("SELECT * FROM discord_threads ORDER BY root").all()
          : [];
      const threads = threadRows
        .filter((row) => row.state === "blocked" || !readableThread(row))
        .map(({ root }) => (discordId(root) ? root : null));
      const saved = savedPairing();
      const discord =
        network === "discord"
          ? {
              friends: friendStatus,
              damagedItems,
              blockedDMs: db
                .query<{ stamp: string }, []>(
                  "SELECT stamp FROM messages WHERE discord_dm_blocked=1 AND state IN ('queued','waiting','attention') ORDER BY id",
                )
                .all()
                .map(({ stamp }) => (discordId(stamp) ? stamp : null)),
              failedDMDeliveries: db
                .query<{ stamp: string }, []>(
                  "SELECT stamp FROM messages WHERE discord_dm_delivery_failed=1 ORDER BY id",
                )
                .all()
                .map(({ stamp }) => (discordId(stamp) ? stamp : null)),
              threads,
              damagedThreads: threadRows.filter((row) => !readableThread(row)).length,
              damagedReplies: db
                .query<Reply, []>(`SELECT * FROM replies UNION
                  SELECT pairing,channel,stamp,root FROM discord_reply_origins AS origin
                  WHERE NOT EXISTS (SELECT 1 FROM replies WHERE stamp=origin.stamp)
                  ORDER BY channel,stamp`)
                .all()
                .filter((row) => {
                  const pairing = pairings.get(row.pairing);
                  return (
                    !pairing ||
                    !reply(pairing, row.channel, row.stamp) ||
                    !readableReply(pairing, row)
                  );
                })
                .map((row) => ({
                  channel: discordChannel(row.channel) ? row.channel : null,
                  stamp: discordId(row.stamp) ? row.stamp : null,
                })),
            }
          : {};
      const damage = {
        damagedPairing: damagedPairing(),
        damaged: db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM messages WHERE state='damaged'",
          )
          .get()!.count,
        damagedBindings: db
          .query<Binding, []>("SELECT * FROM bindings ORDER BY channel")
          .all()
          .filter((row) => !readableBinding(row, network))
          .map((row) =>
            network === "discord" && !discordChannel(row.channel) ? null : row.channel,
          ),
        damagedPreferences: saved ? damagedPreferences(saved) : [],
      };
      const bindings = routing
        ? db
            .query<Binding, []>(
              network === "discord"
                ? "SELECT * FROM bindings ORDER BY channel"
                : "SELECT channel,target,share FROM bindings ORDER BY channel",
            )
            .all()
            .filter((row) => network !== "discord" || readableBinding(row))
            .map(({ channel, target, share, activity }) =>
              activity && target.startsWith("@")
                ? { channel, target, share, activity }
                : { channel, target, share },
            )
        : [];
      if (!p)
        return {
          configured: false as const,
          active: false,
          ...(routing ? { bindings } : {}),
          ...discord,
          ...damage,
        };
      return {
        configured: true as const,
        active: p.heartbeat > Date.now() - 30000,
        team: p.team,
        bot: p.bot,
        owner: p.owner,
        dm: p.dm,
        notify: p.notify,
        approvals: p.approvals === 1,
        suggestions: p.suggestions === 1,
        briefing: p.briefing,
        bindings,
        problem: p.problem,
        ...discord,
        ...damage,
      };
    };
    return {
      network,
      db,
      current,
      routingPairing,
      damagedPairing,
      damagedDM,
      rememberDiscordIdentity,
      nextDiscordMessageId,
      rememberDiscordIntent,
      knownFriendIdentity,
      paired,
      friends,
      thread,
      predecessor,
      readableMessage,
      discordRoute,
      reply,
      replyOrigin,
      readableReply,
      recordDiscordReply,
      recordReplyConflict,
      binding,
      turn,
      taskStopped,
      requestStop,
      slackTurn,
      slackTaskStopped,
      forget,
      forgetFriend,
      status,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type Store = ReturnType<typeof openStore>;
