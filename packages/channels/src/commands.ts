import {
  AgentRuntime,
  discoverSessions,
  FriendRegistry,
  Friends,
  isGroupTarget,
  Ledger,
  nameProblem,
  type DeliveryReceipt,
  type Task,
} from "@uragentfriends/core";
import { Effect } from "effect";
import type { Execute } from "./config.ts";
import type { Message, Pairing, Store } from "./state.ts";

const usage =
  "Usage: tasks, sessions, status #12, link #12 or resume #12 <prompt>. Start a new DM for each command.";
export const commandFailure =
  "Cannot use this task. Check its status and session in Friends or Paseo before retrying.";

// Only unqualified top-level DMs use command syntax. An explicit Friend
// prefix lets the owner send literal command text as a normal prompt.
export function parseCommand(text: string) {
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

async function inspectCommand(command: string, execute: Execute) {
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

const delivered = (task: Task, receipt: DeliveryReceipt | null) =>
  receipt?.status === "delivered" &&
  receipt.taskId === task.id &&
  receipt.agentId === task.agentId &&
  !!receipt.messageId;

const checkBinding = (m: Message, previous: Message | null, id: number, requestId: string) =>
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
    const session = yield* ledger.session(source.agentId);
    const receipt = yield* ledger.receipt(source.requestScope, source.requestId);
    if (
      !session ||
      session.friend !== source.friend ||
      session.host !== source.host ||
      !session.taskId ||
      !delivered(source, receipt)
    )
      return null;
    // A follow-up shares the session created or linked by an earlier task.
    const origin = yield* ledger.getTask(session.taskId);
    if (
      origin.agentId !== source.agentId ||
      origin.host !== source.host ||
      origin.friend !== source.friend
    )
      return null;
    const profiles = yield* FriendRegistry;
    yield* profiles.readFriend(source.friend);
    const owner =
      origin.kind === "delegated" && origin.parentId !== null
        ? yield* ledger.getTask(origin.parentId)
        : source;
    if (isGroupTarget(owner.target)) {
      const group = yield* profiles.readGroup(owner.target.slice(1));
      if (group.lead !== owner.friend || !group.members.includes(source.friend)) return null;
    }
    const parent = previous?.task ?? source.id;
    const base = tasks.find((t) => t.id === parent);
    if (!base || !matches(source, base) || base.status !== "completed") return null;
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
          !delivered(turn, prior) ||
          (!m.task && turn.prompt !== m.prompt)
        : prior !== null
    )
      return null;
    if (m.task && m.task !== turn?.id) return null;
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
  const info = await inspectCommand(command, execute);
  if (info !== null) return { text: previous ? usage : info };
  const match = /^(link|resume) #([1-9]\d*)$/.exec(command);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return { text: commandFailure };
  const id = Number(match[2]);
  const binding = await execute(checkBinding(m, previous, id, requestId));
  if (!binding || !active()) return { text: commandFailure };
  const { source, parent, turn } = binding;
  if (!m.anchor) {
    // Include replies received while the first directory check was in flight.
    s.db.run(
      "UPDATE messages SET anchor=?,target=? WHERE pairing=? AND channel=? AND root=? AND command=? AND anchor IS NULL",
      [stamp(source), source.target, p.id, m.channel, m.root, command],
    );
  }
  if (!previous && match[1] === "link")
    return {
      text: "Linked #" + id + " [" + source.friend + "]. Reply here to continue the same session.",
      linked: true,
    };
  if (turn)
    return {
      report: await execute(Friends.resume({ taskId: turn.id, wait: true, timeoutMs: 250 })),
    };
  return {
    report: await execute(
      Friends.resume({ taskId: parent, prompt: m.prompt, requestId, wait: false, timeoutMs: 1000 }),
    ),
  };
}
