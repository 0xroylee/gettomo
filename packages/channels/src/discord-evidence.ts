import {
  ASSIGNMENT_FENCE,
  Friends,
  FriendsError,
  Ledger,
  nameProblem,
  parseAssignments,
  sessionOrigin,
  linkedSessionReplacement,
  type Task,
} from "@gettomo/core";
import { Effect } from "effect";
import type { Execute } from "./config.ts";

const unreadableConversation = () =>
  new FriendsError({
    code: "blocked",
    message: "Discord conversation has inconsistent saved task, receipt or session links.",
  });

const blockMissingEvidence = <A, R>(effect: Effect.Effect<A, FriendsError, R>) =>
  effect.pipe(
    Effect.catchTag("FriendsError", (error) =>
      Effect.fail(error.code === "not-found" ? unreadableConversation() : error),
    ),
  );

export const discordTaskEvidence = (ledger: typeof Ledger.Service, task: Task) =>
  Effect.gen(function* () {
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (
      !receipt ||
      !receipt.messageId ||
      receipt.requestScope !== task.requestScope ||
      receipt.requestId !== task.requestId ||
      receipt.taskId !== task.id
    )
      return null;
    if (receipt.status !== "delivered") {
      if (
        receipt.agentId !== task.agentId ||
        task.status === "completed" ||
        task.status === "running" ||
        task.status === "needs-attention" ||
        (task.status === "failed" && receipt.status !== "failed") ||
        (receipt.status === "failed" && task.status !== "failed" && task.status !== "dispatching")
      )
        return null;
    }
    const session = yield* ledger.session(task.agentId);
    // Creation records the receipt before the new session link. While the
    // task is unsettled, core can reconcile that cut point without resending.
    if (
      !session &&
      (task.sessionMode === "new" || task.kind === "attached") &&
      (receipt.status !== "delivered" ||
        task.status === "dispatching" ||
        task.status === "uncertain") &&
      receipt.agentId === task.agentId
    )
      return { linkedReplacement: false };
    const origin = yield* Effect.provideService(sessionOrigin(task, session), Ledger, ledger);
    if (!origin) return null;
    const linkedReplacement = linkedSessionReplacement(task, session, origin);
    if (receipt.agentId !== task.agentId && !linkedReplacement) return null;
    return { linkedReplacement: receipt.status === "delivered" && linkedReplacement };
  }).pipe(blockMissingEvidence);

export const discordRequestTask = (ledger: typeof Ledger.Service, requestId: string) =>
  Effect.gen(function* () {
    const { tasks, receipts } = yield* ledger.requestEvidence(requestId);
    if (tasks.length === 0 && receipts.length === 0) return null;
    const id = tasks[0];
    if (
      tasks.length !== 1 ||
      receipts.length !== 1 ||
      id === undefined ||
      !Number.isSafeInteger(id) ||
      id < 1 ||
      id !== receipts[0]
    )
      return yield* Effect.fail(unreadableConversation());
    const task = yield* ledger.getTask(id);
    if (task.requestId !== requestId || !(yield* discordTaskEvidence(ledger, task)))
      return yield* Effect.fail(unreadableConversation());
    return task;
  }).pipe(blockMissingEvidence);

const verifiedConversation = (ledger: typeof Ledger.Service, id: number) =>
  Effect.gen(function* () {
    const conversation = yield* ledger.conversation(id);
    const tasks = new Map(conversation.tasks.map((task) => [task.id, task]));
    for (const task of conversation.tasks) {
      const evidence = yield* discordTaskEvidence(ledger, task);
      if (!evidence || nameProblem("friend", task.friend))
        return yield* Effect.fail(unreadableConversation());
      if (task.parentId !== null) {
        const parent = tasks.get(task.parentId);
        if (!parent || parent.host !== task.host)
          return yield* Effect.fail(unreadableConversation());
        if (task.kind === "delegated") {
          if (
            !parent.target.startsWith("@") ||
            (parent.kind !== "group" && parent.kind !== "followup") ||
            task.target !== task.friend ||
            task.requestScope !== "delegate:" + conversation.root.id
          )
            return yield* Effect.fail(unreadableConversation());
        } else if (
          task.target !== parent.target ||
          task.friend !== parent.friend ||
          (task.agentId !== parent.agentId && !evidence.linkedReplacement) ||
          (task.kind === "synthesis"
            ? !parent.target.startsWith("@") ||
              task.requestScope !== "synthesis:" + parent.id ||
              task.requestId !== "final"
            : task.kind !== "followup" || task.sessionMode !== "existing")
        ) {
          return yield* Effect.fail(unreadableConversation());
        }
      } else if (
        task.id !== conversation.root.id ||
        (task.kind !== "direct" && task.kind !== "group" && task.kind !== "attached")
      ) {
        return yield* Effect.fail(unreadableConversation());
      }
      if (!task.target.startsWith("@") || (task.kind !== "group" && task.kind !== "followup"))
        continue;
      const result = task.result ?? "";
      // The core parser reads complete blocks. A partial block is evidence of
      // a plan even when no assignment has been claimed yet.
      for (const block of result.split("```" + ASSIGNMENT_FENCE).slice(1)) {
        const newline = block.indexOf("\n");
        if (newline < 0 || !block.includes("```", newline + 1))
          return yield* Effect.fail(unreadableConversation());
      }
      const parsed = parseAssignments(result);
      const plan = parsed._tag === "Found" ? parsed.assignments : [];
      const children = conversation.tasks.filter((child) => child.parentId === task.id);
      const workers = children.filter((child) => child.kind === "delegated");
      const hasSynthesis = children.some((child) => child.kind === "synthesis");
      const decisions = yield* ledger.decisions(task.id);
      if (
        (!plan.length && (workers.length > 0 || hasSynthesis)) ||
        (hasSynthesis && decisions.length !== plan.length)
      )
        return yield* Effect.fail(unreadableConversation());
      const claimed = new Set(decisions.map((decision) => decision.childTaskId));
      const predecessors = new Map(
        workers.map((worker) => [Friends.retryRequestId(worker.id), worker]),
      );
      for (const worker of workers) {
        // Initial claims write their decision atomically. A replacement has
        // an earlier attempt in the same turn and keeps that slot's decision.
        const predecessor = predecessors.get(worker.requestId);
        if (
          predecessor
            ? predecessor.id >= worker.id || predecessor.prompt !== worker.prompt
            : !claimed.has(worker.id)
        )
          return yield* Effect.fail(unreadableConversation());
      }
      for (const decision of decisions) {
        const assignment = plan[decision.ordinal - 1];
        const child = decision.childTaskId === null ? null : tasks.get(decision.childTaskId);
        if (
          !assignment ||
          assignment.instructions !== decision.instructions ||
          (!assignment.capability && assignment.member !== decision.member) ||
          decision.taskId !== task.id ||
          decision.coordinator !== task.friend ||
          (decision.outcome === "assigned"
            ? !child ||
              child.kind !== "delegated" ||
              child.friend !== decision.member ||
              child.prompt !== decision.instructions
            : decision.childTaskId !== null || hasSynthesis)
        )
          return yield* Effect.fail(unreadableConversation());
        if (hasSynthesis && child) {
          const worker = yield* Friends.latestAttempt(child);
          if (!tasks.has(worker.id) || worker.status !== "completed" || worker.result === null)
            return yield* Effect.fail(unreadableConversation());
        }
      }
    }
    return conversation;
  });

// Core uses the ledger's conversation guard before recovery and settlement.
// Tighten that guard only for Discord, including each claim made during settlement.
export const withDiscordEvidence =
  (execute: Execute, requestId: string): Execute =>
  (program) =>
    execute(
      Ledger.use((ledger) =>
        Effect.provideService(program, Ledger, {
          ...ledger,
          conversation: (id) => verifiedConversation(ledger, id),
          claim: (input) =>
            Effect.gen(function* () {
              if (input.requestId === requestId) {
                const task = yield* discordRequestTask(ledger, requestId);
                if (task && task.requestScope !== input.scope)
                  return yield* Effect.fail(unreadableConversation());
              }
              const prior = yield* ledger.receipt(input.scope, input.requestId);
              const id = prior?.taskId ?? input.task.parentId;
              if (id !== null) {
                const { tasks } = yield* verifiedConversation(ledger, id);
                if (
                  prior &&
                  !tasks.some(
                    (task) =>
                      task.id === id &&
                      task.requestScope === input.scope &&
                      task.requestId === input.requestId,
                  )
                )
                  return yield* Effect.fail(unreadableConversation());
                const guard = input.guard;
                // A settled slot can report its existing worker. An altered
                // prerequisite can change the request key without changing the slot.
                if (
                  guard &&
                  tasks.some((task) => task.parentId === guard.taskId && task.kind === "synthesis")
                ) {
                  const decisions = yield* ledger.decisions(guard.taskId);
                  const slot = decisions.find((decision) => decision.ordinal === guard.ordinal);
                  if (prior?.status !== "delivered" || prior.taskId !== slot?.childTaskId)
                    return yield* Effect.fail(unreadableConversation());
                }
              }
              return yield* ledger.claim(input);
            }),
        }),
      ),
    );
