import { Effect } from "effect";
import { type Blocker, isGroupTarget } from "./model.ts";
import { AgentRuntime, FriendRegistry, Ledger, type ToolDecision } from "./ports.ts";

// A visible permission may belong to another client on the same session.
// Only a delivered, still open GetTomo turn may be answered remotely.
const permissionTurn = (alert: Blocker) =>
  Effect.gen(function* () {
    if (alert.kind !== "permission") return null;
    const ledger = yield* Ledger;
    const { tasks } = yield* ledger.conversation(alert.task);
    const task = tasks.find((t) => t.id === alert.task);
    if (
      !task ||
      task.kind === "attached" ||
      task.agentId !== alert.agent ||
      task.host !== alert.host ||
      task.friend !== alert.friend ||
      (task.status !== "running" && task.status !== "needs-attention")
    )
      return null;
    const link = yield* ledger.session(task.agentId);
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (
      link?.host !== task.host ||
      link.friend !== task.friend ||
      receipt?.status !== "delivered" ||
      receipt.taskId !== task.id ||
      receipt.agentId !== task.agentId ||
      !receipt.messageId
    )
      return null;
    const registry = yield* FriendRegistry;
    yield* registry.readFriend(task.friend);
    const parent = task.kind === "delegated" ? tasks.find((t) => t.id === task.parentId) : task;
    if (!parent) return null;
    if (isGroupTarget(parent.target)) {
      const group = yield* registry.readGroup(parent.target.slice(1));
      if (group.lead !== parent.friend || !group.members.includes(task.friend)) return null;
    }
    const runtime = yield* AgentRuntime;
    if ((yield* runtime.host()) !== task.host) return null;
    return {
      runtime,
      ref: { agentId: task.agentId, host: task.host, messageId: receipt.messageId },
    };
  });

export const pendingTools = (alert: Blocker) =>
  Effect.gen(function* () {
    const turn = yield* permissionTurn(alert);
    if (!turn?.runtime.pendingTools || !turn.runtime.decideTool) return null;
    return yield* turn.runtime.pendingTools(turn.ref);
  });

export const decideTool = (alert: Blocker, decision: ToolDecision) =>
  Effect.gen(function* () {
    const turn = yield* permissionTurn(alert);
    if (!turn?.runtime.decideTool || !decision.authorized()) return false;
    return yield* turn.runtime.decideTool(turn.ref, decision);
  });
