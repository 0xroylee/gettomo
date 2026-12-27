import { status as taskStatus } from "./choices.js";
import { TomoError } from "./errors.js";
import type {
  RenderTurnChecklistOptions,
  ThreadContextEntry,
  TomoAssignmentReport,
  TomoTurnReport,
} from "./types.js";

const CANCELLED_REASON = "cancelled by the owner";
const ASSIGNMENT_CHAT_FENCE =
  /```friends-assignments(?![a-z0-9-])(?:[^\n]*\n[\s\S]*?^[\t ]*```[\t ]*(?=\r?$)|[\s\S]*$)/gmu;

export function stripAssignmentFences(text: string): string {
  return text
    .replace(ASSIGNMENT_CHAT_FENCE, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function extractTurnAnswer(report: TomoTurnReport): string {
  const primary = report.synthesis?.task ?? report.task;
  const tasks = report.synthesis
    ? [primary]
    : [primary, ...report.assignments.flatMap((a) => (a.child !== null ? [a.child.task] : []))];
  const pending = tasks.find((t) => t.status !== taskStatus.completed);
  const state =
    pending?.status ??
    (report.assignmentProblem ||
    report.assignments.some((a) => a.outcome === "blocked" || a.outcome === "rejected")
      ? taskStatus.failed
      : (report.synthesisRequested && !report.synthesis) ||
          report.assignments.some((a) => a.outcome === "waiting")
        ? taskStatus.running
        : primary.status);
  const fallback = `[${primary.friend}] #${primary.id} ${state}`;
  if (state !== taskStatus.completed) return fallback;
  const answer = tasks
    .map((t) => (t.result !== null ? stripAssignmentFences(t.result) : ""))
    .filter(Boolean)
    .join("\n\n");

  return answer || fallback;
}

const displayName = (name: string): string =>
  name.length === 0 ? "unresolved Friend" : name[0]!.toUpperCase() + name.slice(1);

const statusIcon = (status: string): string => {
  if (status === "completed") return "✓";
  if (status === "running" || status === "dispatching") return "⏳";
  if (status === "needs-attention") return "⚠";
  if (status === "stopped" || status === "cancelled") return "⏹";
  return "✗";
};

const isCancelled = (assignment: Pick<TomoAssignmentReport, "outcome" | "reason">): boolean =>
  assignment.outcome === "rejected" && assignment.reason === CANCELLED_REASON;

const sliceSurrogateSafe = (value: string, maxUnits: number): string => {
  if (value.length <= maxUnits) return value;
  const sliced = value.slice(0, maxUnits);
  return /[\uD800-\uDBFF]$/u.test(sliced) ? sliced.slice(0, -1) : sliced;
};

export function renderTurnChecklist(
  report: TomoTurnReport,
  options: RenderTurnChecklistOptions = {},
): string {
  const budget = options.maxChars ?? 2800;
  if (!Number.isSafeInteger(budget) || budget < 64) {
    throw new TomoError("invalid", "maxChars must be an integer >= 64.");
  }
  const stopped = options.stopped === true;
  const detailed = options.detailed ?? true;
  const footer = stopped ? "⏹ Stopped by owner." : "";

  if (!report.task.target.startsWith("@")) {
    const status = stopped ? "stopped" : report.task.status;
    return sliceSurrogateSafe(
      [
        `${statusIcon(status)} ${displayName(report.task.friend)} · #${report.task.id} ${status}`,
        footer,
      ]
        .filter(Boolean)
        .join("\n"),
      budget,
    );
  }

  const header = `Team ${report.task.target}`;
  const leadLine = `${statusIcon(report.task.status)} ${displayName(report.task.friend)} (lead) · #${report.task.id} ${report.task.status}`;
  const settled =
    stopped ||
    (report.task.status === "completed" &&
      (!report.synthesisRequested || report.synthesis?.task.status === "completed"));
  const includeWorkers = detailed || settled;

  const workers = includeWorkers
    ? report.assignments.map((a) => {
        const deps = a.dependsOn?.length
          ? ` · after ${a.dependsOn.map(displayName).join(", ")}`
          : "";
        if (a.child !== null) {
          return `${statusIcon(a.child.task.status)} ${displayName(a.member)} · #${a.child.task.id} ${a.child.task.status}${deps}`;
        }
        if (a.outcome === "waiting") {
          return `☐ ${displayName(a.member)} · waiting${deps}`;
        }
        const cancelled = isCancelled(a);
        const stateLabel = cancelled
          ? "cancelled"
          : a.outcome === "rejected"
            ? "rejected"
            : "blocked";
        return `${cancelled ? "⏹" : "✗"} ${displayName(a.member)} · ${stateLabel}${deps}`;
      })
    : [];

  const summaryLine = report.synthesis
    ? `${statusIcon(report.synthesis.task.status)} ${displayName(report.synthesis.task.friend)} (summary) · #${report.synthesis.task.id} ${report.synthesis.task.status}`
    : "";

  const head = [header, leadLine];
  const tail = [summaryLine, footer].filter(Boolean);
  const full = [...head, ...workers, ...tail].join("\n");
  if (full.length <= budget) return full;

  const baseFrame = [...head, ...tail].join("\n");
  if (baseFrame.length >= budget) {
    return sliceSurrogateSafe(baseFrame, budget);
  }

  const kept = [...head];
  let used = baseFrame.length;
  for (const [index, line] of workers.entries()) {
    const remainingAfter = workers.length - index - 1;
    const omittedCost = remainingAfter > 0 ? `… (+${remainingAfter} more teammates)`.length + 1 : 0;
    const next = used + line.length + 1;
    if (next + omittedCost > budget) break;
    kept.push(line);
    used = next;
  }
  const remaining = workers.length - (kept.length - head.length);
  return sliceSurrogateSafe(
    [...kept, ...(remaining > 0 ? [`… (+${remaining} more teammates)`] : []), ...tail].join("\n"),
    budget,
  );
}

export function splitMessage(text: string, maxChars: number): string[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 16) {
    throw new TomoError("invalid", "maxChars must be an integer >= 16.");
  }
  if (text.length === 0) return [];
  const parts: string[] = [];
  let rest = text;
  let reopen = "";

  while (rest.length > 0 || reopen.length > 0) {
    if (reopen.length + 6 > maxChars) {
      reopen = "```\n";
    }
    const room = Math.max(2, maxChars - reopen.length - 4);
    const clipped = rest.length > room;
    const newline = clipped ? rest.lastIndexOf("\n", room - 1) : -1;
    let cut = Math.min(rest.length, newline > room / 2 ? newline + 1 : room);

    if (cut < rest.length) {
      for (const match of rest
        .slice(0, cut + 512)
        .matchAll(/(?<!`)`(?!`)[^`\n]{1,510}`(?!`)|<https?:\/\/[^<>\n]{1,500}>/gu)) {
        if (match.index > 0 && match.index < cut && match.index + match[0].length > cut) {
          cut = match.index;
          break;
        }
      }
      while (cut > 0 && rest[cut - 1] === "`" && rest[cut] === "`") cut--;
      if (cut === 0) cut = Math.min(room, rest.length);
      if (
        cut >= 1 &&
        cut < rest.length &&
        /[\uD800-\uDBFF]/u.test(rest[cut - 1] ?? "") &&
        /[\uDC00-\uDFFF]/u.test(rest[cut] ?? "")
      ) {
        cut = cut > 1 ? cut - 1 : Math.min(rest.length, 2);
      }
    }

    const chunk = reopen + rest.slice(0, cut);
    let fence = "";
    for (const match of chunk.matchAll(/```([^\n`]*)/gu)) {
      const lang = match[1]?.trim().match(/^[\w+-]{1,24}$/u)?.[0] ?? "";
      const candidate = `\`\`\`${lang}\n`;
      fence = fence ? "" : candidate.length + 6 <= maxChars ? candidate : "```\n";
    }
    parts.push(chunk + (fence ? "\n```" : ""));
    if (cut === rest.length) break;
    reopen = fence;
    rest = rest.slice(cut);
  }
  return parts;
}

export function sanitizeThreadContext(
  entries: ReadonlyArray<ThreadContextEntry>,
  botMentionPattern?: RegExp,
): ThreadContextEntry[] {
  const encoder = new TextEncoder();
  const fits = (list: ReadonlyArray<ThreadContextEntry>): boolean =>
    encoder.encode(JSON.stringify(list)).byteLength <= 8192;

  const pattern =
    botMentionPattern !== undefined
      ? new RegExp(
          botMentionPattern.source,
          botMentionPattern.flags.includes("g")
            ? botMentionPattern.flags
            : `${botMentionPattern.flags}g`,
        )
      : undefined;

  const cleaned: ThreadContextEntry[] = [];
  for (const entry of entries) {
    const author = entry.author.replace(/\p{Cc}/gu, "").trim();
    const ts = entry.ts.replace(/\p{Cc}/gu, "").trim();
    const replaced = pattern !== undefined ? entry.text.replace(pattern, "@bot") : entry.text;
    const stripped = replaced.replace(/[^\P{Cc}\n\t]/gu, "").trim();
    const text = sliceSurrogateSafe(stripped, 1500);
    if (author.length > 0 && text.length > 0) {
      cleaned.push({ author, ts, text });
    }
  }
  const recent = cleaned.slice(-20);
  while (recent.length > 0 && !fits(recent)) {
    recent.shift();
  }
  return recent;
}
