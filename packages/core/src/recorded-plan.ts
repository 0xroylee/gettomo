import { Effect } from "effect";
import { failWith } from "./errors.ts";
import { isGroupTarget, type Decision, type Task } from "./model.ts";
import { Ledger } from "./ports.ts";
import { parseAssignments } from "./prompts.ts";

export const isCoordinatorTurn = (task: Task): boolean =>
  isGroupTarget(task.target) && task.kind !== "delegated" && task.kind !== "synthesis";

export const planMarkup = (turn: Task) =>
  isCoordinatorTurn(turn) ? parseAssignments(turn.result ?? "") : ({ _tag: "None" } as const);

export const isCollectableLead = (task: Task) =>
  task.status === "completed" && planMarkup(task)._tag === "Found";

export const recordedDecisions = (leadId: number) =>
  Ledger.use((ledger) =>
    Effect.map(ledger.decisions(leadId), (rows) => new Map(rows.map((d) => [d.ordinal, d]))),
  );

export const recordedSynthesis = (tasks: readonly Task[], leadId: number) =>
  tasks.find((task) => task.parentId === leadId && task.kind === "synthesis") ?? null;

export const retryRequestId = (taskId: number) => `retry-of:${taskId}`;

/** The first claim and every verified replacement in send order, including reassignments. */
export const assignmentAttempts = (first: Task) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const attempts = [first];
    let current = first;
    while (attempts.length <= 100) {
      const next = yield* ledger.retryAfter(current);
      if (!next) return attempts;
      if (
        next.id <= current.id ||
        next.parentId !== first.parentId ||
        next.kind !== "delegated" ||
        next.prompt !== first.prompt ||
        next.requestScope !== first.requestScope ||
        next.host !== first.host
      )
        return yield* failWith(
          "blocked",
          `Retry of task #${current.id} does not match the original assignment.`,
        );
      attempts.push(next);
      current = next;
    }
    return yield* failWith("blocked", `Too many retries of task #${first.id}.`);
  });

export const latestAttempt = (first: Task) =>
  Effect.map(assignmentAttempts(first), (attempts) => attempts.at(-1)!);

/** Index a verified conversation and resolve the workers referenced by its decisions. */
export const recordedConversation = ({ root, tasks }: { root: Task; tasks: readonly Task[] }) =>
  Effect.gen(function* () {
    if (tasks.some((task) => task.host !== root.host))
      return yield* failWith("blocked", `conversation #${root.id} spans multiple hosts`);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const trunk = tasks.filter((task) => task.id === root.id || task.kind === "followup");
    const trunkIds = new Set(trunk.map((task) => task.id));
    const isWorker = (task: Task) =>
      task.kind === "delegated" &&
      task.host === root.host &&
      task.parentId !== null &&
      trunkIds.has(task.parentId);
    const assignedWorker = (decision: Decision) =>
      Effect.gen(function* () {
        const outside = () =>
          failWith(
            "blocked",
            `task #${decision.taskId} decision #${decision.ordinal} references a task outside this conversation`,
          );
        const first = decision.childTaskId === null ? undefined : byId.get(decision.childTaskId);
        if (!first || !isWorker(first)) return yield* outside();
        const worker = yield* latestAttempt(first);
        if (!byId.has(worker.id) || !isWorker(worker)) return yield* outside();
        return { first, worker };
      });
    return { byId, trunk, assignedWorker };
  });
