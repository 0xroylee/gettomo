import { Effect } from "effect";
import {
  AgentRuntime,
  Friends,
  discoverSessions,
  isGroupTarget,
  parseAssignments,
  failWith,
  type TurnReport,
} from "@uragentfriends/core";

// This narrow projection crosses the plugin RPC boundary. Do not return
// local prompts, transcripts, paths, profile contents or provider errors.
export function panel(
  host: string,
  requestId: string | undefined,
  collect: number | null,
  args: readonly string[],
) {
  return Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    if ((yield* runtime.host()) !== host)
      return yield* failWith("conflict", "Paseo host mismatch.");
    const directory = discoverSessions({ all: false, inbox: false });
    let report: TurnReport | undefined;
    if (collect !== null) {
      const visible = (yield* directory).some((s) => s.friend && s.taskId === collect);
      if (!visible)
        return yield* failWith("conflict", "Session no longer visible in this workspace.");
      report = yield* Friends.resume({ taskId: collect, wait: true, timeoutMs: 500 });
    } else if (requestId) {
      report = yield* Friends.ask({
        target: args[0]!,
        prompt: args[1]!,
        requestId: "panel:" + requestId,
        wait: false,
        timeoutMs: 1000,
      });
    }
    const friends = yield* Friends.listFriends;
    const groups = yield* Friends.listGroups;
    const targets = [
      ...groups.flatMap((e) =>
        e._tag === "Readable"
          ? [
              {
                name: "@" + e.group.name,
                detail: e.group.lead + " leads · " + e.group.members.length + " members",
              },
            ]
          : [],
      ),
      ...friends.flatMap((e) =>
        e._tag === "Readable" ? [{ name: e.friend.name, detail: e.friend.model }] : [],
      ),
    ];
    // A completed lead may still have workers to collect, dependencies to
    // release or synthesis to start. Settlement is idempotent for this turn.
    const leads = new Set(
      (yield* Friends.listTasks).flatMap((e) => {
        if (e._tag !== "Task") return [];
        const t = e.task;
        return t.status === "completed" &&
          t.kind !== "synthesis" &&
          isGroupTarget(t.target) &&
          parseAssignments(t.result ?? "")._tag === "Found"
          ? [t.id]
          : [];
      }),
    );
    const sessions = (yield* directory).flatMap((s) =>
      s.friend && s.taskId && s.taskStatus
        ? [
            {
              agentId: s.agentId,
              friend: s.friend,
              taskId: s.taskId,
              status: s.status,
              taskStatus: s.taskStatus,
              canCollect:
                leads.has(s.taskId) ||
                ["running", "needs-attention", "dispatching", "uncertain"].includes(s.taskStatus),
            },
          ]
        : [],
    );
    return {
      targets,
      sessions,
      receipt: report ? { id: report.task.id, status: report.task.status } : null,
    };
  });
}
