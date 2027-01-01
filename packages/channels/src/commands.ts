import {
  AgentRuntime,
  orcaWorkRemoved,
  monitorRecipe,
  chatCommands,
  normalizeCommandLookup,
  renderInstantView,
  STARTER_COMMANDS,
  stripAssignmentBlocks,
  type Blocker,
  type CommandConfig,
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
  type TurnReport,
} from "@gettomo/core";
import { Effect } from "effect";
import type { Execute } from "./config.ts";
import type { Message, Network, Pairing, Store } from "./state.ts";
import { discordTaskEvidence } from "./discord-evidence.ts";
import { formatChat } from "./format.ts";
import { withMonitorFooter } from "./turn-ux.ts";

export function parseFreshDm(text: string): { readonly prompt: string } | null {
  const slash = /^\/(?:tomo\s+)?new(?:\s+([\s\S]*))?$/i.exec(text);
  if (slash) return { prompt: (slash[1] ?? "").trim() };
  const prefix = /^new:(?:\s*([\s\S]*))?$/i.exec(text);
  if (prefix) return { prompt: (prefix[1] ?? "").trim() };
  return null;
}

export function chatInvocation(text: string, dm: boolean) {
  const match = /^(\/?[a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return text.trimStart().startsWith("/") ? { name: "", args: "" } : null;
  let name = normalizeCommandLookup(match[1]!);
  let args = match[2] ?? "";
  if (name === "tomo") {
    if (!match[1]!.startsWith("/")) return null;
    const sub = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim());
    name = normalizeCommandLookup(sub?.[1] ?? "");
    args = sub?.[2] ?? "";
  } else if (
    !match[1]!.startsWith("/") &&
    !(dm && !args && STARTER_COMMANDS.some((c) => c.name === name))
  )
    return null;
  return { name: /^[a-z][a-z0-9-]{0,31}$/.test(name) ? name : "", args };
}

export async function resolveCommand(execute: Execute, invocation: { name: string; args: string }) {
  const commands = await execute(chatCommands).catch(() => null);
  if (!commands) return { text: "Unreadable commands.yaml. Repair it locally." };
  const command = commands.find((c) => c.name === invocation.name);
  if (command && !command.enabled) return { text: "Command /" + command.name + " is disabled." };
  return command
    ? { command, args: invocation.args }
    : {
        missing: true as const,
        text: "Unknown command" + (invocation.name ? " /" + invocation.name : "") + ". Try /help.",
      };
}

export async function instantCommand(
  execute: Execute,
  command: CommandConfig & { kind: "builtin" },
  network: Network,
  includeDetails: boolean,
  blockers: readonly Blocker[] = [],
) {
  return execute(
    renderInstantView({ view: command.name, includeDetails, blockers, network }),
  ).catch(() => "Cannot read this view. Check GetTomo locally.");
}

export async function runPromptCommand(
  execute: Execute,
  command: CommandConfig & { kind: "prompt" },
  prompt: string,
  requestId: string | undefined,
  authorized: () => boolean,
  includeDetails: boolean,
) {
  if (!authorized()) return null;
  const report = await execute(
    Friends.ask({
      target: command.target,
      prompt,
      requestId,
      wait: true,
      timeoutMs: 120000,
      synthesize: true,
    }),
  ).catch(() => null);
  if (!authorized()) return null;
  if (!report) return "Could not confirm this turn. Check gettomo tasks before retrying.";
  return promptReport(report, includeDetails);
}

export function promptReport(report: TurnReport, includeDetails: boolean) {
  const { state, tasks } = summarize(report, false, "GetTomo");
  const { task, synthesis } = report;
  const status =
    state === "done"
      ? "completed"
      : state === "waiting"
        ? "running"
        : state === "attention"
          ? "needs attention"
          : "blocked";
  const raw = (synthesis?.task ?? (tasks.length === 1 ? task : undefined))?.result;
  const line = "[" + task.friend + "] #" + task.id + " " + status;
  return includeDetails && state === "done" && raw
    ? withMonitorFooter(report, stripAssignmentBlocks(raw), line)
    : line;
}

const usage =
  "Usage: suggest [@group] <prompt>, briefing, tasks, sessions, status #12, link #12, resume #12 <prompt>, runs, run #3, cancel run #3 [member] or retry run #3 <member> [to <friend>]. Start a new DM for each command.";
const RUN_COMMAND =
  /^(?:(runs)|(run) #([1-9]\d*)|(cancel) run #([1-9]\d*)(?: ([a-z][a-z0-9-]*))?|(retry) run #([1-9]\d*) ([a-z][a-z0-9-]*)(?: to ([a-z][a-z0-9-]*))?)$/i;
export const commandFailure =
  "Cannot use this task. Check its status and session locally before retrying.";

// Only unqualified top-level DMs use command syntax. An explicit Friend
// prefix lets the owner send literal command text as a normal prompt.
// Group run commands exist only where the transport supports them (Slack).
export const monitorCommand = {
  watch: "monitor-watch",
  list: "monitors",
  stop: "monitor-stop",
} as const;
export const isMonitorCommand = (name: string | null) =>
  Object.values<string | null>(monitorCommand).includes(name);

export function parseCommand(text: string, dm: boolean, runs = false) {
  if (dm && runs) {
    if (text.toLowerCase() === monitorCommand.list)
      return { command: monitorCommand.list, prompt: "" };
    const stop = /^stop\s+monitor\s+(?:#m?|m)?(\d+)$/i.exec(text);
    if (stop) return { command: monitorCommand.stop, prompt: stop[1]! };
    const watch = /^watch\s+(\S+)(?:\s|$)/i.exec(text);
    if (watch && Object.values<string>(monitorRecipe).includes(watch[1]!))
      return { command: monitorCommand.watch, prompt: text.slice(5).trim() };
  }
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

export const pendingSlash = (command: string | null) =>
  /^(slash|native):([a-z][a-z0-9-]{0,31}|)$/.exec(command ?? "");
export function promptSlash(command: string | null) {
  const match = /^(slash|native)-prompt:([a-z][a-z0-9-]{0,31})$/.exec(command ?? "");
  const name = match?.[2];
  return !name || name === "tomo" || STARTER_COMMANDS.some((c) => c.name === name) ? null : match;
}

export const argumentsRequired = (name: string) => "Provide arguments for /" + name + ".";

export const instantStoredCommands = [
  ...Object.values(monitorCommand),
  "new",
  "tasks",
  "sessions",
  "briefing",
  ...STARTER_COMMANDS.map((command) => "slash:" + command.name),
];

export const isInstantStoredCommand = (command: string | null) =>
  command !== null &&
  (instantStoredCommands.includes(command) || /^status #[1-9]\d*$/.test(command));

export const validStoredCommand = (command: string | null, dm: boolean, network: Network) =>
  command === null ||
  (!dm && (command === "channel-address" || command === "channel-override")) ||
  (!!pendingSlash(command) && (!command.startsWith("native:") || network === "slack")) ||
  (!!promptSlash(command) && (!command.startsWith("native-") || network === "slack")) ||
  (dm &&
    ((network === "slack" && isMonitorCommand(command)) ||
      command === "new" ||
      command === "address" ||
      command === "invalid" ||
      command === "suggest" ||
      parseCommand(command, true, network === "slack")?.command === command ||
      taskLinkReference(command)?.kind === "resume"));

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
  if (Runs.TERMINAL.includes(view.run.state)) return describeRun(view);
  return Runs.isRetiredRun(view.run) ? orcaWorkRemoved : null;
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
    if (follow && Runs.isRetiredRun(view.run)) return { text: orcaWorkRemoved, follow: false };
    return {
      text:
        describeRun(view) + (follow ? "\nI will reply here once when it finishes or stops." : ""),
      follow,
    };
  }
  if (verb === "cancel run") {
    const result = await execute(
      Runs.cancelRun(id, member).pipe(
        Effect.catchIf(
          (error) => error.message === orcaWorkRemoved,
          () => Effect.succeed(null),
        ),
      ),
    );
    if (!result) return { text: orcaWorkRemoved, follow: false };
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

export async function inspectCommand(command: string, prompt: string, execute: Execute) {
  if (command === "new") return "Started a new conversation. Send your next message to begin.";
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
const STATUS_ONLY_SLACK_BUDGET = 3200;
const omittedTasks = (count: number) => "… (+" + count + " more tasks)";

function slackStatusOnly(lines: readonly string[], finalTaskId: number, hasSynthesis: boolean) {
  const hint =
    "Status-only channel. Read locally with gettomo task " +
    finalTaskId +
    ", or send /tomo bind share to post replies here.";
  const full = [...lines, hint].join("\n");
  if (formatChat(full, "slack").length <= STATUS_ONLY_SLACK_BUDGET) return full;

  const kept = [lines[0]!];
  const tail = hasSynthesis ? [lines.at(-1)!, hint] : [hint];
  const workers = lines.slice(1, hasSynthesis ? -1 : undefined);
  let used = formatChat([...kept, ...tail].join("\n"), "slack").length;
  for (const [index, worker] of workers.entries()) {
    const next = used + formatChat(worker, "slack").length + 1;
    if (next + omittedTasks(workers.length - index - 1).length + 1 > STATUS_ONLY_SLACK_BUDGET)
      break;
    kept.push(worker);
    used = next;
  }
  return [...kept, omittedTasks(workers.length - kept.length + 1), ...tail].join("\n");
}

export function turnProgress(report: TurnReport) {
  const tasks = [
    report.task,
    ...report.assignments.flatMap((a) => (a.child ? [a.child.task] : [])),
    ...(report.synthesis ? [report.synthesis.task] : []),
  ];
  const blocked =
    report.error ||
    report.assignmentProblem ||
    report.synthesis?.error ||
    (report.synthesisRequested &&
      !report.synthesis &&
      !report.assignments.some(
        (a) =>
          a.outcome === "waiting" ||
          a.child?.task.status === "running" ||
          a.child?.task.status === "needs-attention",
      )) ||
    report.assignments.some(
      (a) =>
        a.outcome === "rejected" ||
        a.outcome === "blocked" ||
        a.child?.error ||
        (a.outcome === "assigned" && !a.child),
    ) ||
    tasks.some((t) => !["running", "completed", "needs-attention"].includes(t.status));
  const state = tasks.some((t) => t.status === "needs-attention")
    ? "attention"
    : tasks.some((t) => t.status === "running") ||
        (!blocked && report.assignments.some((a) => a.outcome === "waiting"))
      ? "waiting"
      : blocked
        ? "blocked"
        : "done";
  return { state, tasks, blocked } as const;
}

export function summarize(report: TurnReport, share: boolean, label: string, network?: Network) {
  const { state, tasks, blocked } = turnProgress(report);
  const lines = tasks.map((t) => {
    const result =
      share &&
      (!report.synthesisRequested || report.synthesis?.task.id === t.id) &&
      t.status === "completed" &&
      t.result
        ? stripAssignmentBlocks(t.result)
        : "";
    return "[" + t.friend + "] #" + t.id + " " + t.status + (result ? "\n" + result : "");
  });
  for (const a of report.assignments) {
    if (a.outcome === "waiting" || a.outcome === "blocked")
      lines.push(share ? `[${a.member}] ${a.outcome} (${a.reason})` : `Assignment ${a.outcome}`);
  }
  if (state === "attention") lines.push("Answer in " + label + " to continue.");
  if (blocked) lines.push("Check this task locally with gettomo task " + report.task.id + ".");
  const text =
    state === "done" && !share && network === "slack"
      ? slackStatusOnly(lines, (report.synthesis?.task ?? report.task).id, !!report.synthesis)
      : lines.join("\n");
  return { state, text, tasks };
}
