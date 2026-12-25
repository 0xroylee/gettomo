import { Effect } from "effect";
import { delivered as receiptDelivered } from "./directory.ts";
import { failWith } from "./errors.ts";
import { isGroupTarget, type Task } from "./model.ts";
import { AgentRuntime, Ledger } from "./ports.ts";
import { stripAssignmentBlocks } from "./prompts.ts";
import {
  isCoordinatorTurn,
  latestAttempt,
  planMarkup,
  recordedDecisions,
  recordedSynthesis,
} from "./recorded-plan.ts";
import { CANCELLED, requireHost } from "./dispatch.ts";

// ---------------------------------------------------------------------------
// Read models

export const listTasks = Effect.gen(function* () {
  const ledger = yield* Ledger;
  return yield* ledger.listTasks();
});

export const taskDetail = (id: number) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const task = yield* ledger.getTask(id);
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    const decisions = yield* ledger.decisions(id);
    const children = yield* ledger.children(id);
    return { task, receipt, decisions, children };
  });

export interface ThreadWorker {
  readonly ordinal: number;
  readonly member: string;
  readonly instructions: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly status: Task["status"] | "planned" | "rejected" | "cancelled";
  readonly taskId: number | null;
  readonly agentId: string | null;
  readonly reply: string | null;
}

export interface ThreadSynthesis {
  readonly taskId: number;
  readonly friend: string;
  readonly agentId: string;
  readonly status: Task["status"];
  readonly reply: string | null;
}

export interface ThreadTurn {
  readonly taskId: number;
  readonly kind: "direct" | "group" | "followup" | "attached";
  readonly friend: string;
  readonly agentId: string;
  readonly status: Task["status"];
  readonly prompt: string;
  readonly reply: string | null;
  readonly workers: ReadonlyArray<ThreadWorker>;
  readonly synthesis: ThreadSynthesis | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadView {
  readonly rootId: number;
  readonly target: string;
  readonly host: string;
  readonly agentIds: ReadonlyArray<string>;
  readonly turns: ReadonlyArray<ThreadTurn>;
}

/** Reads a conversation's recorded turns and group work from the ledger only. No runtime call, no send. */
export const readThread = (taskId: number) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const { root, tasks } = yield* ledger.conversation(taskId);
    if (tasks.some((t) => t.host !== root.host)) {
      return yield* failWith("blocked", `conversation #${root.id} spans multiple hosts`);
    }
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const trunk = tasks
      .filter((t) => t.id === root.id || t.kind === "followup")
      .toSorted((a, b) => a.id - b.id);
    const trunkIds = new Set(trunk.map((t) => t.id));
    const turns: ThreadTurn[] = [];
    for (const turn of trunk) {
      const groupTurn = isCoordinatorTurn(turn);
      const parsed = planMarkup(turn);
      const rawReply =
        turn.result === null
          ? ""
          : groupTurn && parsed._tag === "Found"
            ? stripAssignmentBlocks(turn.result, false)
            : turn.result.trim();
      const workers: ThreadWorker[] = [];
      if (groupTurn) {
        const byOrdinal = yield* recordedDecisions(turn.id);
        for (const d of byOrdinal.values()) {
          if (!Number.isInteger(d.ordinal) || d.ordinal < 1 || d.ordinal > 64) {
            return yield* failWith("blocked", `task #${turn.id} has an invalid decision ordinal`);
          }
        }
        const planned = parsed._tag === "Found" ? parsed.assignments : [];
        if (planned.length > 64) {
          return yield* failWith(
            "blocked",
            `task #${turn.id} exceeds the maximum assignment ordinal`,
          );
        }
        const ordinals = [
          ...new Set([...planned.map((_, i) => i + 1), ...byOrdinal.keys()]),
        ].toSorted((a, b) => a - b);
        for (const ordinal of ordinals) {
          const planItem = planned[ordinal - 1];
          const decision = byOrdinal.get(ordinal);
          if (!planItem && !decision) continue;
          const instructions = decision?.instructions ?? planItem?.instructions ?? "";
          const dependsOn = planItem?.dependsOn ?? [];
          if (decision?.outcome === "rejected") {
            workers.push({
              ordinal,
              member: decision.member,
              instructions,
              dependsOn,
              status: decision.reason === CANCELLED ? "cancelled" : "rejected",
              taskId: null,
              agentId: null,
              reply: null,
            });
          } else if (decision !== undefined && decision.childTaskId !== null) {
            const first = byId.get(decision.childTaskId);
            if (
              !first ||
              first.parentId === null ||
              !trunkIds.has(first.parentId) ||
              first.kind !== "delegated" ||
              first.host !== root.host
            ) {
              return yield* failWith(
                "blocked",
                `task #${turn.id} decision #${ordinal} references a task outside this conversation`,
              );
            }
            const latest = yield* latestAttempt(first);
            if (
              !byId.has(latest.id) ||
              latest.parentId === null ||
              !trunkIds.has(latest.parentId) ||
              latest.kind !== "delegated" ||
              latest.host !== root.host
            ) {
              return yield* failWith(
                "blocked",
                `task #${turn.id} decision #${ordinal} references a task outside this conversation`,
              );
            }
            const workerReply = latest.result ? latest.result.trim() : "";
            workers.push({
              ordinal,
              member: latest.friend,
              instructions,
              dependsOn,
              status: latest.status,
              taskId: latest.id,
              agentId: latest.agentId,
              reply: workerReply || null,
            });
          } else if (planItem !== undefined) {
            workers.push({
              ordinal,
              member:
                planItem.member ||
                (planItem.capability ? `capability:${planItem.capability}` : "unassigned"),
              instructions,
              dependsOn,
              status: "planned",
              taskId: null,
              agentId: null,
              reply: null,
            });
          }
        }
      }
      const syn = recordedSynthesis(tasks, turn.id);
      const synReply = syn?.result ? syn.result.trim() : "";
      const synthesis: ThreadSynthesis | null = syn
        ? {
            taskId: syn.id,
            friend: syn.friend,
            agentId: syn.agentId,
            status: syn.status,
            reply: synReply || null,
          }
        : null;
      const kind: ThreadTurn["kind"] =
        turn.kind === "group" || turn.kind === "followup" || turn.kind === "attached"
          ? turn.kind
          : "direct";
      turns.push({
        taskId: turn.id,
        kind,
        friend: turn.friend,
        agentId: turn.agentId,
        status: turn.status,
        prompt: turn.prompt,
        reply: rawReply || null,
        workers,
        synthesis,
        createdAt: turn.createdAt,
        updatedAt: turn.updatedAt,
      });
    }
    return {
      rootId: root.id,
      target: root.target,
      host: root.host,
      agentIds: [...new Set(tasks.map((t) => t.agentId))],
      turns,
    } satisfies ThreadView;
  });

export const listSessions = Effect.gen(function* () {
  const ledger = yield* Ledger;
  return yield* ledger.listSessions();
});

// ---------------------------------------------------------------------------
// Delivery eligibility

/**
 * The completed, latest turn of one Friend's editable session with a verified worktree.
 * Publication starts only from such a task; group, chat and daemon work never edit files.
 */
export const deliverable = (taskId: number) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    yield* ledger.conversation(taskId);
    const task = yield* ledger.getTask(taskId);
    if ((task.kind !== "direct" && task.kind !== "followup") || isGroupTarget(task.target))
      return yield* failWith(
        "invalid",
        `task #${task.id} is ${task.kind} work. Only a Friend's own --edit session can be delivered.`,
      );
    if (task.status !== "completed")
      return yield* failWith(
        "conflict",
        `task #${task.id} is ${task.status}. Collect it with 'gettomo resume ${task.id}' before delivering. Nothing was published.`,
      );
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (!receiptDelivered(task, receipt))
      return yield* failWith("blocked", `Cannot verify the delivery of task #${task.id}.`);
    yield* requireHost(task.host, `task #${task.id}`);
    for (const row of (yield* ledger.tasksForSession(task.agentId)).toReversed()) {
      if (row._tag !== "Task" || row.task.id === task.id) continue;
      if (row.task.id > task.id)
        return yield* failWith(
          "conflict",
          `task #${row.task.id} (${row.task.status}) continued this session after #${task.id}. Deliver the session's latest completed task. Nothing was published.`,
        );
    }
    if (!runtime.verifyWorkspace)
      return yield* failWith(
        "unavailable",
        `the ${runtime.name} runtime has no editable sessions. Use the runtime the task ran on.`,
      );
    const state = yield* runtime.inspect(task.agentId);
    if (state?.access !== "edit" || state.status !== "idle")
      return yield* failWith(
        "conflict",
        `task #${task.id} is not an idle editable session. Nothing was published.`,
      );
    const workspace = yield* runtime.verifyWorkspace(task.agentId);
    return { task, workspace, model: state.model };
  });
