import {
  chatName,
  monitorLine,
  taskOrigin,
  isCancelledAssignment,
  stripAssignmentBlocks,
  type ThreadContextMessage,
  type TurnReport,
} from "@gettomo/core";
import { defaultEmojiResolver, type WellKnownEmoji } from "chat";
import { formatChat, splitChat } from "./format.ts";

export type TurnNetwork = "slack" | "discord" | "telegram";
export type TurnPhase = "running" | "attention" | "done" | "stopped" | "blocked";

/**
 * Single source of truth for turn status reactions across Slack, Discord, and Telegram.
 * Edit one entry here to change that phase's reaction on all three networks.
 */
export const TURN_REACTION: Readonly<Record<TurnPhase, WellKnownEmoji>> = {
  running: "eyes",
  attention: "warning",
  done: "check",
  stopped: "stop",
  blocked: "warning",
};

/** Official 73-emoji ReactionTypeEmoji whitelist enforced by Telegram Bot API. */
export const TELEGRAM_REACTION_EMOJIS: ReadonlySet<string> = new Set([
  "👍",
  "👎",
  "❤",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🕊",
  "🤡",
  "🥱",
  "🥴",
  "😍",
  "🐳",
  "❤‍🔥",
  "🌚",
  "🌭",
  "💯",
  "🤣",
  "⚡",
  "🍌",
  "🏆",
  "💔",
  "🤨",
  "😐",
  "🍓",
  "🍾",
  "💋",
  "🖕",
  "😈",
  "😴",
  "😭",
  "🤓",
  "👻",
  "👨‍💻",
  "👀",
  "🎃",
  "🙈",
  "😇",
  "😨",
  "🤝",
  "✍",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃",
  "💅",
  "🤪",
  "🗿",
  "🆒",
  "💘",
  "🙉",
  "🦄",
  "😘",
  "💊",
  "🙊",
  "😎",
  "👾",
  "🤷‍♂️",
  "🤷",
  "🤷‍♀️",
  "😡",
]);

const TELEGRAM_REACTION_FALLBACK: Readonly<Partial<Record<WellKnownEmoji, string>>> = {
  check: "👍",
  stop: "👎",
  warning: "⚡",
  x: "👎",
  question: "🤔",
  exclamation: "⚡",
  info: "👀",
  hourglass: "👀",
  clock: "👀",
  gear: "⚡",
  wrench: "👨‍💻",
  hammer: "👨‍💻",
  bug: "👾",
  memo: "✍",
  clipboard: "✍",
  rocket: "🔥",
  lightbulb: "🔥",
  sparkles: "🎉",
  star: "🎉",
};

export function resolveReactionEmoji(emoji: WellKnownEmoji, network: TurnNetwork): string {
  if (network === "slack") return defaultEmojiResolver.toSlack(emoji);
  const unicode = defaultEmojiResolver.toDiscord(emoji);
  if (network === "discord") return unicode;
  const candidate = TELEGRAM_REACTION_FALLBACK[emoji] ?? unicode;
  if (TELEGRAM_REACTION_EMOJIS.has(candidate)) return candidate;
  const stripped = candidate.replace(/\uFE0F/g, "");
  return TELEGRAM_REACTION_EMOJIS.has(stripped) ? stripped : "👍";
}

export const resolvePhaseReaction = (phase: TurnPhase, network: TurnNetwork): string =>
  resolveReactionEmoji(TURN_REACTION[phase], network);

export const STOP_ACTION_ID = "friends_stop";
export const stopCustomId = (messageId: number): string => STOP_ACTION_ID + ":" + messageId;

export function parseStopCustomId(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const match = /^(?:friends_stop:)?([1-9]\d*)$/.exec(raw);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Extract UTF-16 `[start, end)` ranges for Telegram `code` and `pre` entities. */
export function telegramCodeRanges(
  text: string,
  entities: unknown,
): Array<readonly [number, number]> {
  if (!Array.isArray(entities)) return [];
  const ranges: Array<readonly [number, number]> = [];
  for (const item of entities) {
    if (!item || typeof item !== "object") continue;
    const entity = item as Record<string, unknown>;
    if (entity["type"] !== "code" && entity["type"] !== "pre") continue;
    const offset = entity["offset"];
    const length = entity["length"];
    if (
      typeof offset === "number" &&
      typeof length === "number" &&
      Number.isInteger(offset) &&
      Number.isInteger(length) &&
      offset >= 0 &&
      length > 0 &&
      offset + length <= text.length
    ) {
      ranges.push([offset, offset + length]);
    }
  }
  return ranges;
}

/**
 * Detect and strip bot mention tokens outside backtick code spans (and optional UTF-16 code entity
 * ranges on platforms like Telegram that strip backticks client-side).
 */
export function scanChatMention(
  text: string,
  mentionPattern: RegExp,
  codeRanges: ReadonlyArray<readonly [number, number]> = [],
): { prefixAddressed: boolean; addressed: boolean; prompt: string } {
  let masked = text.replace(/```[\s\S]*?```|`[^`\n]+`/g, (span) => " ".repeat(span.length));
  for (const [start, end] of codeRanges) {
    masked = masked.slice(0, start) + " ".repeat(end - start) + masked.slice(end);
  }
  const flags = mentionPattern.flags.includes("g")
    ? mentionPattern.flags
    : mentionPattern.flags + "g";
  const pattern = new RegExp(mentionPattern.source, flags);
  const ranges: Array<readonly [number, number]> = [];
  for (const match of masked.matchAll(pattern)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  if (!ranges.length) return { prefixAddressed: false, addressed: false, prompt: text.trim() };
  const leading = text.length - text.trimStart().length;
  const prefixAddressed = ranges[0]![0] === leading;
  let cursor = 0;
  let out = "";
  for (const [start, end] of ranges) {
    out += text.slice(cursor, start);
    const left = out.endsWith(" ") || out.endsWith("\t");
    const right = text[end] === " " || text[end] === "\t";
    cursor = left && right ? end + 1 : end;
  }
  out += text.slice(cursor);
  return { prefixAddressed, addressed: true, prompt: out.trim() };
}

export const scanSlackMention = (text: string, bot: string) =>
  scanChatMention(text, new RegExp("<@" + escapeRegExp(bot) + "(?:\\|[^<>]*)?>", "g"));

export const scanDiscordMention = (text: string, bot: string) =>
  scanChatMention(text, new RegExp("<@!?" + escapeRegExp(bot) + ">", "g"));

export const scanTelegramMention = (text: string, username: string, entities?: unknown) =>
  scanChatMention(
    text,
    new RegExp("(?<![\\w@/])@" + escapeRegExp(username) + "(?!\\w)", "gi"),
    telegramCodeRanges(text, entities),
  );

export const fitsThreadContext = (next: readonly ThreadContextMessage[]) =>
  Buffer.byteLength(JSON.stringify(next), "utf8") <= 8192;

/**
 * Shared sanitizer and capper for prior human chat context across Slack, Discord, and Telegram.
 * Replaces bot mentions with `@bot`, strips control characters, caps each message at 1500 chars,
 * and keeps the newest <= 20 messages within 8192 UTF-8 bytes.
 */
export function sanitizeThreadContext(
  entries: ReadonlyArray<{ readonly author: string; readonly ts: string; readonly text: string }>,
  botMentionPattern?: RegExp,
): ThreadContextMessage[] {
  const cleaned: ThreadContextMessage[] = [];
  for (const entry of entries) {
    const replaced = botMentionPattern ? entry.text.replace(botMentionPattern, "@bot") : entry.text;
    const text = replaced
      .replace(/[^\P{Cc}\n\t]/gu, "")
      .trim()
      .slice(0, 1500)
      .replace(/[\uD800-\uDBFF]$/u, "");
    if (text) cleaned.push({ author: entry.author, ts: entry.ts, text });
  }
  const recent = cleaned.slice(-20);
  while (recent.length > 0 && !fitsThreadContext(recent)) recent.shift();
  return recent;
}

const checklistIcon = (status: string) =>
  status === "completed"
    ? "✓"
    : status === "running" || status === "dispatching"
      ? "⏳"
      : status === "needs-attention"
        ? "⚠"
        : status === "stopped" || status === "cancelled"
          ? "⏹"
          : "✗";

const CHECKLIST_BUDGET: Readonly<Record<TurnNetwork, number>> = {
  slack: 2800,
  discord: 1800,
  telegram: 2800,
};

export interface RenderChecklistOptions {
  readonly approvalsEnabled?: boolean;
  readonly detailed?: boolean;
  readonly network?: TurnNetwork;
}

export function renderChecklist(
  report: TurnReport,
  state: string,
  members: ReadonlySet<string>,
  label: string,
  options: RenderChecklistOptions = {},
): string {
  const network = options.network ?? "slack";
  const budget = CHECKLIST_BUDGET[network];
  const approvalsEnabled = options.approvalsEnabled === true;
  const includeWorkers =
    (options.detailed ?? true) || state === "done" || state === "blocked" || state === "stopped";
  const safeName = (friend: string) =>
    members.has(friend) ? chatName(friend) : "unresolved Friend";
  const isGroup = report.task.target.startsWith("@");
  const footer =
    state === "stopped"
      ? "⏹ Stopped by owner."
      : state === "attention"
        ? approvalsEnabled
          ? "Approval card sent to your DM, or Answer in " + label + " to continue."
          : "Answer in " + label + " to continue."
        : state === "blocked"
          ? "Check this task locally with gettomo task " + report.task.id + "."
          : "";
  if (!isGroup) {
    const status = state === "stopped" ? "stopped" : report.task.status;
    return [
      checklistIcon(status) +
        " " +
        safeName(report.task.friend) +
        " · #" +
        report.task.id +
        " " +
        status,
      footer,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const header = "Team " + report.task.target;
  const leadLine =
    checklistIcon(report.task.status) +
    " " +
    safeName(report.task.friend) +
    " (lead) · #" +
    report.task.id +
    " " +
    report.task.status;
  const workers = includeWorkers
    ? report.assignments.map((a) => {
        const deps = a.dependsOn?.length ? " · after " + a.dependsOn.map(safeName).join(", ") : "";
        if (a.child) {
          return (
            checklistIcon(a.child.task.status) +
            " " +
            safeName(a.member) +
            " · #" +
            a.child.task.id +
            " " +
            a.child.task.status +
            deps
          );
        }
        if (a.outcome === "waiting") return "☐ " + safeName(a.member) + " · waiting" + deps;
        const cancelled = isCancelledAssignment(a);
        return (
          (cancelled ? "⏹ " : "✗ ") +
          safeName(a.member) +
          " · " +
          (cancelled ? "cancelled" : a.outcome === "rejected" ? "rejected" : "blocked") +
          deps
        );
      })
    : [];
  const summaryLine = report.synthesis
    ? checklistIcon(report.synthesis.task.status) +
      " " +
      safeName(report.synthesis.task.friend) +
      " (summary) · #" +
      report.synthesis.task.id +
      " " +
      report.synthesis.task.status
    : "";
  const head = [header, leadLine];
  const tail = [summaryLine, footer].filter(Boolean);
  const full = [...head, ...workers, ...tail].join("\n");
  if (formatChat(full, network).length <= budget) return full;
  const kept = [...head];
  let used = formatChat([...kept, ...tail].join("\n"), network).length;
  for (const [index, line] of workers.entries()) {
    const omitted = "… (+" + (workers.length - index - 1) + " more teammates)";
    const next = used + formatChat(line, network).length + 1;
    if (next + omitted.length + 1 > budget) break;
    kept.push(line);
    used = next;
  }
  const remaining = workers.length - (kept.length - head.length);
  return [
    ...kept,
    ...(remaining > 0 ? ["… (+" + remaining + " more teammates)"] : []),
    ...tail,
  ].join("\n");
}

export function sharedTurnAnswer(report: TurnReport): string {
  const primary = report.synthesis?.task ?? report.task;
  const results = report.synthesis
    ? [primary]
    : [primary, ...report.assignments.flatMap((a) => (a.child ? [a.child.task] : []))];
  const answer = results
    .map((t) => (t.result ? stripAssignmentBlocks(t.result) : ""))
    .filter(Boolean)
    .join("\n\n");
  return withMonitorFooter(
    report,
    answer || "[" + primary.friend + "] #" + primary.id + " completed",
  );
}

const paragraphs = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

// This is raw answer text. The bridge escapes angle brackets and ampersands
// once, after the footer is attached. Disable markup and automatic links here.
export function withMonitorFooter(report: TurnReport, answer: string, replyFooter = "") {
  if (!report.monitors?.length || taskOrigin(report.task.requestId) !== "slack")
    return paragraphs(answer, replyFooter);
  const lines = report.monitors
    .map((entry) =>
      monitorLine(entry)
        .replace(/[*_~`@]/gu, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
        .replaceAll("://", "：//")
        .replace(/\.(?=[a-z0-9])/giu, "．"),
    )
    .join("\n");
  const footer = paragraphs(lines, replyFooter);
  // Match the bridge's one channel post or three DM posts. Measure the
  // formatted result because escaping and link conversion can expand it.
  const limit = 3500;
  const count = replyFooter ? 3 : 1;
  const hint = "… Full output locally: gettomo task " + (report.synthesis?.task ?? report.task).id;
  const fits = (text: string) =>
    splitChat(formatChat(text, "slack"), limit, count + 1).length <= count;
  const full = paragraphs(answer, footer);
  if (fits(full)) return full;
  const tail = paragraphs(hint, footer);
  let budget = limit * count - formatChat(tail, "slack").length - 2;
  while (budget > 0) {
    const clipped = splitChat(answer, budget, 1, "")[0]?.trimEnd() ?? "";
    const result = paragraphs(clipped, tail);
    if (fits(result)) return result;
    budget = Math.floor(budget * 0.8);
  }
  return tail;
}
