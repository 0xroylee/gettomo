import {
  AgentRuntime,
  suggestWork,
  dailyBriefing,
  briefingText,
  discoverSessions,
  canContinue,
  delivered,
  Friends,
  isGroupTarget,
  Ledger,
  nameProblem,
  type RunView,
  Runs,
  type Task,
} from "@gettomo/core";
import { Effect } from "effect";
import type { Execute } from "./config.ts";
import type { Message, Pairing, Store } from "./state.ts";
import { discordTaskEvidence } from "./discord-evidence.ts";

const usage =
  "Usage: suggest [@group] <prompt>, briefing, tasks, sessions, status #12, link #12, resume #12 <prompt>, runs, run #3, cancel run #3 [member] or retry run #3 <member> [to <friend>]. Start a new DM for each command.";
const RUN_COMMAND =
  /^(?:(runs)|(run) #([1-9]\d*)|(cancel) run #([1-9]\d*)(?: ([a-z][a-z0-9-]*))?|(retry) run #([1-9]\d*) ([a-z][a-z0-9-]*)(?: to ([a-z][a-z0-9-]*))?)$/i;
export const commandFailure =
  "Cannot use this task. Check its status and session locally before retrying.";

// Only unqualified top-level DMs use command syntax. An explicit Friend
// prefix lets the owner send literal command text as a normal prompt.
// Group run commands exist only where the transport supports them (Slack).
export function parseCommand(text: string, dm: boolean, runs = false) {
  if (dm && /^briefing$/i.test(text)) return { command: "briefing", prompt: "" };
  if (runs && dm && /^(?:runs$|run\s+#|(?:cancel|retry)\s+run(?:\s|$))/i.test(text)) {
    // Validate the whole message, then keep it as the command in one canonical spacing.
    const command = text.trim().replace(/\s+/g, " ").toLowerCase();
    const m = RUN_COMMAND.exec(command);
    if (
      !m ||
      [m[3], m[5], m[8]].some((id) => id !== undefined && !Number.isSafeInteger(Number(id)))
    )
      return { command: "invalid", prompt: "" };
    return { command, prompt: "" };
  }
  if (dm && /^suggest(?:\s|$)/i.test(text))
    return { command: text.length > 7 ? "suggest" : "invalid", prompt: text.slice(7).trim() };
  if (
    !/^(?:(?:tasks|sessions|status|link|resume)$|(?:status|link|resume)\s+(?:#|[0-9]))/i.test(text)
  )
    return null;
  if (/^(tasks|sessions)$/i.test(text)) return { command: text.toLowerCase(), prompt: "" };
  const match = /^(status|link|resume)\s+#([1-9]\d*)(?:\s+([\s\S]+))?$/i.exec(text);
  const verb = match?.[1]?.toLowerCase();
  const prompt = match?.[3]?.trim() ?? "";
  if (!match || !Number.isSafeInteger(Number(match[2])) || (verb === "resume") !== !!prompt)
    return { command: "invalid", prompt: "" };
  return { command: verb + " #" + match[2], prompt };
}

const validName = (task: Task) =>
  !nameProblem("friend", task.friend) &&
  (task.target === task.friend ||
    (isGroupTarget(task.target) && !nameProblem("group", task.target.slice(1))));

export function taskLinkReference(command: string | null) {
  const match = /^(link|resume) #([1-9]\d*)$/.exec(command ?? "");
  const id = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(id)) return null;
  return { id, kind: match[1] === "link" ? "link" : "resume" };
}
const describe = (task: Task) => {
  if (!validName(task)) return "#" + task.id + " unreadable";
  return (
    `#${task.id} [${task.friend}] ${task.status}` +
    (task.target === task.friend ? "" : " · " + task.target)
  );
};
const list = (label: string, lines: string[]) =>
  [
    label + " (" + lines.length + ")",
    ...lines.slice(0, 15),
    ...(lines.length > 15 ? ["Showing 15. Use the CLI for the full list."] : []),
  ].join("\n");

const describeRun = ({ run, plan }: RunView) =>
  [
    `Run #${run.id} @${run.group} ${run.state} (limit ${run.limit})`,
    ...(plan?.slots ?? []).map(
      (slot) =>
        `#${slot.ordinal} ${slot.key} → ${slot.member} ${slot.state}${slot.taskId ? " · task #" + slot.taskId : ""}`,
    ),
    ...(plan?.synthesis
      ? [`Final report: task #${plan.synthesis.id} ${plan.synthesis.status}`]
      : []),
  ].join("\n");

/**
 * Group run progress and controls. They change only read-only group work: no message can
 * grant edits or publish anything. Repeats are safe: cancel is idempotent and a repeated
 * retry returns the attempt it already made.
 */
const runReference = /^(run|cancel run|retry run) #(\d+)(?: (\S+))?(?: to (\S+))?$/;
export const isRunCommand = (command: string | null) =>
  command === "runs" || (command !== null && runReference.test(command));

/**
 * For a followed `run #N`: the final status once the run stops, or null while it continues.
 * The reply carries states and task numbers only, never prompts, notes or results.
 */
export async function followRun(command: string, execute: Execute) {
  const id = Number(/^run #(\d+)$/.exec(command)?.[1]);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("not a followed run");
  const view = await execute(Runs.runView(id));
  return Runs.TERMINAL.includes(view.run.state) ? describeRun(view) : null;
}

interface RunReply {
  readonly text: string;
  readonly follow: boolean;
  readonly linked?: never;
  readonly report?: never;
}

async function runCommand(
  command: string,
  execute: Execute,
  requestId: string,
): Promise<RunReply | null> {
  if (command === "runs") {
    const entries = await execute(Runs.listRuns);
    const text = list(
      "Runs",
      entries
        .toReversed()
        .map((e) =>
          e._tag === "Run" ? `#${e.run.id} @${e.run.group} ${e.run.state}` : `#${e.id} unreadable`,
        ),
    );
    return { text, follow: false };
  }
  const parts = runReference.exec(command);
  if (!parts) return null;
  const [, verb, ref, member, to] = parts;
  const id = Number(ref);
  if (verb === "run") {
    const view = await execute(Runs.runView(id));
    const follow = !Runs.TERMINAL.includes(view.run.state);
    return {
      text:
        describeRun(view) + (follow ? "\nI will reply here once when it finishes or stops." : ""),
      follow,
    };
  }
  if (verb === "cancel run") {
    const result = await execute(Runs.cancelRun(id, member));
    const running = result.kept.filter((k) => k.state !== "cancelled");
    const lines = [
      `Run #${id}: ${result.run.state}.`,
      result.cancelled.length
        ? `Cancelled unsent assignments ${result.cancelled.map((o) => "#" + o).join(", ")}.`
        : "",
      running.length
        ? `Already sent work keeps running: ${running.map((k) => k.member + " " + k.state).join(", ")}.`
        : "",
    ];
    return { text: lines.filter(Boolean).join("\n"), follow: false };
  }
  if (verb === "retry run" && member) {
    // The Slack message identifies the request, so a redelivered DM returns the same attempt.
    const result = await execute(Runs.retryRun(id, member, to, requestId));
    return {
      text: `Run #${id}: retried task #${result.retried} as task #${result.result.task.id} → ${result.member} (${result.result.task.status}).`,
      follow: false,
    };
  }
  return null;
}

async function inspectCommand(command: string, prompt: string, execute: Execute) {
  if (command === "briefing") return briefingText(await execute(dailyBriefing));
  if (command === "suggest") {
    if (!prompt.trim() || /^@\S+$/.test(prompt)) return usage;
    const plan = await execute(suggestWork(prompt));
    const next =
      plan.decision === "session"
        ? "Send a new DM: resume #" + plan.taskId + " <prompt> (" + plan.friend + ")"
        : plan.decision === "friend"
          ? "Send a new DM: " + plan.friend + ": <prompt>"
          : plan.taskId
            ? "Inspect with status #" + plan.taskId
            : "";
    return [plan.reason, next, "No work started."].filter(Boolean).join("\n");
  }
  if (command === "invalid") return usage;
  if (command === "tasks") {
    const entries = await execute(Friends.listTasks);
    return list(
      "Tasks",
      entries
        .toReversed()
        .map((e) => (e._tag === "Task" ? describe(e.task) : "#" + e.id + " unreadable")),
    );
  }
  if (command === "sessions") {
    const rows = await execute(discoverSessions({ all: true, inbox: false }));
    return list(
      "Linked sessions",
      rows.flatMap((row) =>
        row.friend && !nameProblem("friend", row.friend) && row.taskId
          ? ["#" + row.taskId + " [" + row.friend + "] " + row.status]
          : [],
      ),
    );
  }
  if (command.startsWith("status #")) {
    const { task, receipt } = await execute(Friends.taskDetail(Number(command.slice(8))));
    return describe(task) + " · delivery " + (receipt?.status ?? "unknown");
  }
  return null;
}

const stamp = (task: Task) =>
  JSON.stringify([
    task.id,
    task.host,
    task.agentId,
    task.friend,
    task.target,
    task.requestScope,
    task.requestId,
  ]);
const matches = (source: Task, task: Task) =>
  source.agentId === task.agentId &&
  source.host === task.host &&
  source.friend === task.friend &&
  source.target === task.target;

const checkBinding = (
  m: Message,
  previous: Message | null,
  id: number,
  requestId: string,
  discord: boolean,
) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const { tasks } = yield* ledger.conversation(id);
    const source = tasks.find((t) => t.id === id);
    if (
      !source ||
      !validName(source) ||
      source.status !== "completed" ||
      (m.anchor !== null && (m.anchor !== stamp(source) || m.target !== source.target)) ||
      (!m.anchor && (previous || m.task))
    )
      return null;
    if (!(yield* canContinue(source, discord))) return null;
    const parent = previous?.task ?? source.id;
    const base = tasks.find((t) => t.id === parent);
    if (!base || !matches(source, base) || base.status !== "completed") return null;
    if (
      discord &&
      (!(yield* discordTaskEvidence(ledger, source)) ||
        (base !== source && !(yield* discordTaskEvidence(ledger, base))))
    )
      return null;
    if (
      base !== source &&
      !delivered(base, yield* ledger.receipt(base.requestScope, base.requestId))
    )
      return null;
    // Recover the already claimed turn without replaying its prompt. If the
    // task survived but its receipt did not, a fresh send would duplicate it.
    const scope = Friends.resumeScope(parent);
    const turn = tasks.find((t) => t.requestScope === scope && t.requestId === requestId);
    const prior = yield* ledger.receipt(scope, requestId);
    if (
      turn
        ? turn.parentId !== parent ||
          turn.kind !== "followup" ||
          !matches(source, turn) ||
          (discord ? !prior : !delivered(turn, prior)) ||
          (!m.task && turn.prompt !== m.prompt)
        : prior !== null
    )
      return null;
    if (m.task && m.task !== turn?.id) return null;
    if (discord && turn && !(yield* discordTaskEvidence(ledger, turn))) return null;
    const runtime = yield* AgentRuntime;
    if ((yield* runtime.host()) !== source.host) return null;
    if (!turn) {
      if (yield* ledger.unsettledOn(source.agentId, null)) return null;
      const live = (yield* runtime.discover()).find((row) => row.agentId === source.agentId);
      if (!live || (live.status !== "idle" && live.status !== "closed")) return null;
    }
    return { source, parent, turn };
  });

// Keep the source immutable across CLI work, Slack retries and daemon restarts.
// The anchor is metadata only. A link never creates or collects a turn.
export async function continueCommand(
  s: Store,
  p: Pairing,
  m: Message,
  previous: Message | null,
  execute: Execute,
  requestId: string,
  active: () => boolean,
) {
  const command = m.command;
  if (!command || !m.channel.startsWith("D")) return { text: commandFailure };
  if (isRunCommand(command)) {
    // Controls act once, on a new top-level Slack DM only, never on a reply.
    if (previous || s.network !== "slack") return { text: usage };
    return (await runCommand(command, execute, requestId)) ?? { text: usage };
  }
  const info = await inspectCommand(command, m.prompt, execute);
  if (info !== null) return { text: previous ? usage : info };
  const reference = taskLinkReference(command);
  if (!reference) return { text: commandFailure };
  const { id, kind } = reference;
  const binding = await execute(checkBinding(m, previous, id, requestId, s.network === "discord"));
  if (!binding || !active()) return { text: commandFailure };
  const { source, parent, turn } = binding;
  if (!m.anchor) {
    // Include replies received while the first directory check was in flight.
    s.db.run(
      "UPDATE messages SET anchor=?,target=? WHERE pairing=? AND channel=? AND root=? AND command=? AND anchor IS NULL",
      [stamp(source), source.target, p.id, m.channel, m.root, command],
    );
  }
  if (!previous && kind === "link")
    return {
      text: "Linked #" + id + " [" + source.friend + "]. Reply here to continue the same session.",
      linked: true,
    };
  const synthesize = s.network === "discord" && isGroupTarget(source.target) ? true : undefined;
  return {
    report: await execute(
      turn
        ? Friends.resume({ taskId: turn.id, wait: true, timeoutMs: 250, synthesize })
        : Friends.resume({
            taskId: parent,
            prompt: m.prompt,
            requestId,
            wait: false,
            timeoutMs: 1000,
            synthesize,
          }),
    ),
  };
}
