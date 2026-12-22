import { Effect } from "effect";
import {
  AgentRuntime,
  Friends,
  FriendsError,
  HostEnv,
  discoverSessions,
  isGroupTarget,
  isPresetId,
  parseAssignments,
  runtimeLabel,
  failWith,
  type FriendPreset,
  type ThreadTurn,
  type TurnReport,
} from "@gettomo/core";

export type PanelAction =
  | { readonly kind: "list" }
  | {
      readonly kind: "ask";
      readonly requestId: string;
      readonly target: string;
      readonly prompt: string;
    }
  | { readonly kind: "collect"; readonly taskId: number }
  | { readonly kind: "thread"; readonly taskId: number }
  | { readonly kind: "agents" }
  | {
      readonly kind: "create-friend";
      readonly name: string;
      readonly model: string;
      readonly preset?: string | undefined;
      readonly description: string;
      readonly role: string;
    }
  | {
      readonly kind: "update-friend";
      readonly name: string;
      readonly model: string;
      readonly description: string;
      readonly role: string;
    }
  | {
      readonly kind: "create-group";
      readonly name: string;
      readonly lead: string;
      readonly members: ReadonlyArray<string>;
    };

export interface PanelAgents {
  readonly models: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly isDefault: boolean;
  }>;
  readonly friends: ReadonlyArray<{
    readonly name: string;
    readonly preset: FriendPreset;
    readonly model: string;
    readonly description: string;
    readonly role: string;
    readonly readable: boolean;
  }>;
  readonly groups: ReadonlyArray<{
    readonly name: string;
    readonly lead: string;
    readonly members: ReadonlyArray<string>;
    readonly readable: boolean;
  }>;
}

export interface PanelThread {
  readonly rootId: number;
  readonly target: string;
  readonly turns: ReadonlyArray<ThreadTurn>;
}

const loadAgents = Effect.gen(function* () {
  const providers = yield* Friends.listModels();
  const models = providers.filter(Friends.isUsable).flatMap((p) =>
    p.models.map((m) => ({
      id: `${p.id}/${m.id}`,
      label: `${p.label} · ${m.label}`,
      isDefault: m.isDefault,
    })),
  );
  const friendEntries = yield* Friends.listFriends;
  const friends: Array<PanelAgents["friends"][number]> = [];
  for (const entry of friendEntries) {
    if (entry._tag === "Readable") {
      const { profile } = yield* Friends.showFriend(entry.friend.name);
      friends.push({
        name: profile.name,
        preset: profile.preset,
        model: profile.model,
        description: profile.description,
        role: profile.role,
        readable: true,
      });
    } else {
      friends.push({
        name: entry.name,
        preset: "custom",
        model: "",
        description: "",
        role: "",
        readable: false,
      });
    }
  }
  const groupEntries = yield* Friends.listGroups;
  const groups: Array<PanelAgents["groups"][number]> = groupEntries.map((entry) =>
    entry._tag === "Readable"
      ? {
          name: entry.group.name,
          lead: entry.group.lead,
          members: [...entry.group.members],
          readable: true,
        }
      : {
          name: entry.name,
          lead: "",
          members: [],
          readable: false,
        },
  );
  return { models, friends, groups } satisfies PanelAgents;
});

const ABS_PATH = /(?:^|[\s("'])(?:\/[A-Za-z0-9._-]+){2,}/u;

const sanitizePanelError = (error: FriendsError): FriendsError => {
  switch (error.code) {
    case "storage":
      return new FriendsError({ code: "storage", message: "Local storage error." });
    case "unavailable":
      return new FriendsError({ code: "unavailable", message: "Runtime is unavailable." });
    case "failed":
      return new FriendsError({ code: "failed", message: "Runtime request failed." });
    case "uncertain":
      return new FriendsError({ code: "uncertain", message: "Delivery is unconfirmed." });
    case "rejected":
      return new FriendsError({ code: "rejected", message: "Runtime rejected the request." });
    case "blocked": {
      if (error.message.startsWith("the task database ")) {
        return new FriendsError({
          code: "blocked",
          message: "Task database is unreadable and was left unchanged.",
        });
      }
      if (error.message.startsWith("friend ")) {
        return new FriendsError({
          code: "blocked",
          message: "Friend data is unreadable and was left unchanged.",
        });
      }
      if (error.message.startsWith("group ")) {
        return new FriendsError({
          code: "blocked",
          message: "Group data is unreadable and was left unchanged.",
        });
      }
      if (
        error.message.startsWith("the notes database ") ||
        error.message.startsWith("project note ")
      ) {
        return new FriendsError({
          code: "blocked",
          message: "Project notes are unreadable and were left unchanged.",
        });
      }
      return new FriendsError({
        code: "blocked",
        message: "Local data is unreadable and was left unchanged.",
      });
    }
    case "conflict": {
      const exists = error.message.match(/^(friend "[^"]+" already exists) \(.+\)$/u);
      const message = exists ? `${exists[1]}.` : error.message;
      return ABS_PATH.test(message)
        ? new FriendsError({ code: "conflict", message: "Request conflicts with current state." })
        : new FriendsError({ code: "conflict", message });
    }
    case "not-found":
      return ABS_PATH.test(error.message)
        ? new FriendsError({ code: "not-found", message: "Requested item was not found." })
        : error;
    case "invalid":
      return ABS_PATH.test(error.message)
        ? new FriendsError({ code: "invalid", message: "Invalid request." })
        : error;
    case "usage":
      return ABS_PATH.test(error.message)
        ? new FriendsError({ code: "usage", message: "Invalid usage." })
        : error;
  }
};

// This narrow projection crosses the plugin RPC boundary. Default snapshots
// omit prompts and replies; local paths, memory and provider errors never cross.
export function panel(host: string | undefined, action: PanelAction) {
  return Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const runtimeHost = yield* runtime.host();
    if (host !== undefined && runtimeHost !== host) {
      return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
    }
    const localSessions =
      action.kind === "ask" || action.kind === "thread"
        ? undefined
        : yield* discoverSessions({ all: false, inbox: false });
    let sessionsSnapshot = localSessions;
    let report: TurnReport | undefined;
    let thread: PanelThread | undefined;
    let agents: PanelAgents | undefined;

    if (action.kind === "collect") {
      const visible = localSessions!.some((s) => s.friend && s.taskId === action.taskId);
      if (!visible)
        return yield* failWith("conflict", "Session no longer visible in this workspace.");
      report = yield* Friends.resume({ taskId: action.taskId, wait: true, timeoutMs: 500 });
      sessionsSnapshot = yield* discoverSessions({ all: false, inbox: false });
    } else if (action.kind === "ask") {
      report = yield* Friends.ask({
        target: action.target,
        prompt: action.prompt,
        requestId: "panel:" + action.requestId,
        wait: false,
        timeoutMs: 1000,
      });
      sessionsSnapshot = yield* discoverSessions({ all: false, inbox: false });
    } else if (action.kind === "thread") {
      const view = yield* Friends.readThread(action.taskId);
      const { cwd } = yield* HostEnv;
      const allHostSessions = yield* discoverSessions({ all: true, inbox: false });
      const local = allHostSessions.filter((s) => s.cwd === cwd);
      sessionsSnapshot = local;
      const visibleIds = new Set(local.flatMap((s) => (s.friend ? [s.agentId] : [])));
      const offWorkspaceIds = new Set(
        allHostSessions.filter((s) => s.cwd !== cwd).map((s) => s.agentId),
      );
      if (
        view.host !== runtimeHost ||
        !view.agentIds.some((id) => visibleIds.has(id)) ||
        view.agentIds.some((id) => offWorkspaceIds.has(id))
      ) {
        return yield* failWith("conflict", "Session no longer visible in this workspace.");
      }
      thread = { rootId: view.rootId, target: view.target, turns: view.turns };
    } else if (action.kind === "agents") {
      agents = yield* loadAgents;
    } else if (action.kind === "create-friend") {
      if (action.preset !== undefined && !isPresetId(action.preset)) {
        return yield* failWith("invalid", `unknown preset "${action.preset}"`);
      }
      yield* Friends.initHome;
      yield* Friends.createFriend({
        name: action.name,
        model: action.model,
        ...(action.preset !== undefined ? { preset: action.preset } : { role: action.role }),
        ...(action.description ? { description: action.description } : {}),
      });
      if (action.preset !== undefined && action.role.trim() !== "") {
        yield* Friends.replaceRole(action.name, action.role);
      }
      agents = yield* loadAgents;
    } else if (action.kind === "update-friend") {
      yield* Friends.updateFriend({
        name: action.name,
        model: action.model,
        description: action.description,
        ...(action.role.trim() !== "" ? { role: action.role } : {}),
      });
      agents = yield* loadAgents;
    } else if (action.kind === "create-group") {
      yield* Friends.initHome;
      yield* Friends.createGroup({
        name: action.name,
        lead: action.lead,
        members: action.members,
      });
      agents = yield* loadAgents;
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
    const sessions = (sessionsSnapshot ?? []).flatMap((s) =>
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
      ...(thread ? { thread } : {}),
      ...(agents ? { agents } : {}),
    };
  }).pipe(Effect.mapError(sanitizePanelError));
}
