import { Effect } from "effect";
import { delivered } from "./directory.ts";
import { planMemoryCompaction } from "./memory.ts";
import {
  isGroupTarget,
  nameProblem,
  parseModelRef,
  sessionLinkOrigin,
  status,
  type FriendProfile,
} from "./model.ts";
import { FriendRegistry, HostEnv, Ledger } from "./ports.ts";
import { readTarget } from "./target.ts";

const staleMinutes = 10;

interface Evidence {
  failed: number[];
  unconfirmedFailures: number[];
  possibleStalls: number[];
  retried: number[];
  attention: number[];
  // Only confirmed new sessions provide evidence about model selection.
  models: Map<string, { failed: number[]; completed: number[] }>;
}

interface Proposal {
  file: "ROLE.md" | "MEMORY.md" | "projects.db" | "friend.yaml";
  change: string;
  taskIds: number[];
  model?: string;
}

function proposals(profile: FriendProfile, evidence: Evidence) {
  const { failed, unconfirmedFailures, possibleStalls, retried, attention, models } = evidence;
  const changes: Proposal[] = [];
  const warnings: string[] = [];
  const unconfirmed = new Set(unconfirmedFailures);
  if (unconfirmed.size)
    warnings.push(
      "Check delivery and provider availability for failures without a confirmed turn.",
    );
  const role = (line: string, taskIds: number[]) => {
    if (taskIds.length && !profile.role.includes(line))
      changes.push({ file: "ROLE.md", change: "+ " + line, taskIds });
  };
  role(
    "Before reporting completion, run the agreed check and report its result or why it could not run.",
    failed.filter((id) => !unconfirmed.has(id)),
  );
  role(
    "If blocked, report the last completed step, the blocker and the smallest decision needed to continue.",
    [...possibleStalls, ...attention],
  );
  role(
    "Before retrying, identify the failed step and explain what will change on this attempt.",
    retried,
  );
  if (retried.length)
    changes.push({
      file: "projects.db",
      change:
        "+ Agree on one reproducible acceptance command and its expected result before delegating work.",
      taskIds: retried,
    });

  const affected = [...new Set([...failed, ...possibleStalls, ...retried, ...attention])];
  try {
    const { removals } = planMemoryCompaction(profile.memory, null);
    if (removals.length)
      changes.push({
        file: "MEMORY.md",
        change:
          "Remove duplicate entries on lines " +
          removals.map((r) => r.line).join(", ") +
          ". Keep the last occurrence.",
        taskIds: affected,
      });
  } catch {
    warnings.push("Review unsupported MEMORY.md formatting before compacting.");
  }

  const current = models.get(profile.model);
  if (current && current.failed.length >= 2 && current.failed.length > current.completed.length) {
    const alternative = [...models.entries()]
      .filter(
        ([model, sample]) =>
          model !== profile.model &&
          parseModelRef(model) &&
          /^[a-zA-Z0-9._:/+-]+$/.test(model) &&
          sample.completed.length > sample.failed.length,
      )
      .toSorted((a, b) => b[1].completed.length - a[1].completed.length)[0];
    if (alternative) {
      const [model, sample] = alternative;
      changes.push({
        file: "friend.yaml",
        change: "Try setting model to " + model + " for a fresh session.",
        model,
        taskIds: [...current.failed, ...sample.completed],
      });
    }
  }
  return { proposals: changes, warnings };
}

export const proposeOptimizations = (target?: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const ledger = yield* Ledger;
    const host = yield* HostEnv;
    const filter = target === undefined ? undefined : yield* readTarget(target, "usage");
    const cutoff = Date.parse(host.now()) - staleMinutes * 60000;
    const history = yield* ledger.evaluationHistory();
    const receipts = new Map(history.receipts.map((r) => [r.taskId, r]));
    const sessions = new Map(history.sessions.map((s) => [s.agentId, s]));
    // Tasks are ordered by ID. Inherit team scope through delegated tasks and follow-ups.
    const roots = new Map<number, string | undefined>();
    const byFriend = new Map<string, Evidence>();
    let unreadable = 0;
    for (const row of history.tasks) {
      if (row._tag !== "Task" || nameProblem("friend", row.task.friend)) {
        unreadable++;
        continue;
      }
      const task = row.task;
      const root = task.parentId === null ? task.target : roots.get(task.parentId);
      roots.set(task.id, root);
      if (filter?.kind === "friend" && task.friend !== filter.friend.name) continue;
      if (filter?.kind === "group" && root !== target) continue;
      const receipt = receipts.get(task.id);
      const matching =
        receipt &&
        receipt.requestScope === task.requestScope &&
        receipt.requestId === task.requestId &&
        receipt.agentId === task.agentId
          ? receipt
          : null;
      const stats: Evidence = byFriend.get(task.friend) ?? {
        failed: [],
        unconfirmedFailures: [],
        possibleStalls: [],
        retried: [],
        attention: [],
        models: new Map(),
      };
      byFriend.set(task.friend, stats);
      if (task.status === status.failed) {
        stats.failed.push(task.id);
        if (!delivered(task, matching)) stats.unconfirmedFailures.push(task.id);
      }
      if (
        (task.status === status.running || task.status === status.dispatching) &&
        Date.parse(task.updatedAt) <= cutoff
      )
        stats.possibleStalls.push(task.id);
      if (task.status === status.uncertain || task.status === status.needsAttention)
        stats.attention.push(task.id);
      if ((matching && matching.attempts > 1) || history.retried.has(task.id))
        stats.retried.push(task.id);

      const session = sessions.get(task.agentId);
      if (
        session?.origin !== sessionLinkOrigin.created ||
        session.taskId !== task.id ||
        session.host !== task.host ||
        session.friend !== task.friend ||
        isGroupTarget(task.target) ||
        !delivered(task, matching)
      )
        continue;
      const sample = stats.models.get(session.model) ?? { failed: [], completed: [] };
      if (task.status === status.failed) sample.failed.push(task.id);
      if (task.status === status.completed) sample.completed.push(task.id);
      stats.models.set(session.model, sample);
    }

    const friends = [];
    for (const [friend, stats] of byFriend) {
      const { failed, unconfirmedFailures, possibleStalls, retried, attention } = stats;
      if (!(failed.length || possibleStalls.length || retried.length || attention.length)) continue;
      const evidence = { failed, unconfirmedFailures, possibleStalls, retried, attention };
      const profile = yield* Effect.result(registry.readFriend(friend));
      const review =
        profile._tag === "Success"
          ? proposals(profile.success, stats)
          : {
              proposals: [],
              warnings: ["Profile unavailable. Restore it before reviewing changes."],
            };
      friends.push({ friend, evidence, ...review });
    }
    return {
      target: target ?? null,
      applied: false,
      staleMinutes,
      unreadable,
      friends,
    };
  });
