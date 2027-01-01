import { existsSync } from "node:fs";
import { resolveEffectiveAvatar } from "@gettomo/channels";
import { Effect } from "effect";
import {
  AgentRuntime,
  orcaRemoved,
  orcaWorkRemoved,
  FriendRegistry,
  Friends,
  FriendsError,
  HostEnv,
  Ledger,
  RunQueue,
  discoverSessions,
  isCollectableLead,
  isPresetId,
  runtimeLabel,
  stripAssignmentBlocks,
  failWith,
  type FriendPreset,
  type Task,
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
    readonly avatar?: string | undefined;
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

const listDispatchFailures = (host: string) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    if (!runtime.unclaimedStarts) return [];
    const { cwd } = yield* HostEnv;
    const starts = yield* runtime.unclaimedStarts(cwd);
    if (!starts.length) return [];
    const ledger = yield* Ledger;
    const failures = [];
    for (const start of starts) {
      const entries = yield* ledger.tasksForSession(start.agentId);
      for (const entry of entries) {
        if (entry._tag !== "Task") continue;
        const task = entry.task;
        if (task.host !== host || task.status !== "failed" || task.sessionMode !== "new") continue;
        const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
        if (
          receipt?.status === "failed" &&
          receipt.taskId === task.id &&
          receipt.agentId === task.agentId &&
          receipt.messageId === start.messageId
        ) {
          failures.push({
            taskId: task.id,
            status: task.status,
            action: `Inspect: gettomo task ${task.id}`,
          });
        }
      }
    }
    return failures.toSorted((a, b) => a.taskId - b.taskId);
  });

export const loadAgents = Effect.gen(function* () {
  const providers = yield* Friends.listModels();
  const models = providers.filter(Friends.isUsable).flatMap((p) =>
    p.models.map((m) => ({
      id: `${p.id}/${m.id}`,
      label: `${p.label} · ${m.label}`,
      isDefault: m.isDefault,
    })),
  );
  const friendEntries = yield* Friends.listFriends;
  const homeConfig = yield* FriendRegistry.use((reg) =>
    reg.readHomeConfig ? reg.readHomeConfig() : Effect.succeed(null),
  ).pipe(Effect.orElseSucceed(() => null));
  const avatarStyle =
    homeConfig?.avatarStyle && homeConfig.avatarStyle !== "builtin"
      ? homeConfig.avatarStyle
      : undefined;
  const roster =
    avatarStyle !== undefined
      ? friendEntries.flatMap((entry) => (entry._tag === "Readable" ? [entry.friend] : []))
      : [];
  const friends: Array<PanelAgents["friends"][number]> = [];
  for (const entry of friendEntries) {
    if (entry._tag === "Readable") {
      const { profile } = yield* Friends.showFriend(entry.friend.name);
      const avatar =
        profile.avatar ??
        (avatarStyle !== undefined
          ? resolveEffectiveAvatar(profile.name, profile.preset, undefined, avatarStyle, roster)
          : undefined);
      friends.push({
        name: profile.name,
        preset: profile.preset,
        model: profile.model,
        description: profile.description,
        ...(avatar !== undefined ? { avatar } : {}),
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

export const inspectWorkspaceSessions = Effect.gen(function* () {
  const { cwd } = yield* HostEnv;
  const allHostSessions = yield* discoverSessions({ all: true, inbox: false });
  const local = allHostSessions.filter((s) => s.cwd === cwd);
  const localIds = new Set(local.map((s) => s.agentId));
  const visibleIds = new Set(local.flatMap((s) => (s.friend ? [s.agentId] : [])));
  const offWorkspaceIds = new Set(
    allHostSessions.filter((s) => s.cwd !== cwd).map((s) => s.agentId),
  );
  return { local, localIds, visibleIds, offWorkspaceIds };
});

export const checkOwningRunWorkspace = (root: Task) =>
  Effect.gen(function* () {
    if (root.requestScope !== `run:${root.target}` || !root.requestId.startsWith("run:")) {
      return;
    }
    const runs = yield* RunQueue;
    if (!existsSync(runs.location)) {
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
    }
    const runReqId = root.requestId.slice("run:".length);
    const env = yield* HostEnv;
    const entries = yield* runs.list();
    let matched = false;
    for (const entry of entries) {
      if (entry._tag === "UnreadableRun") {
        return yield* failWith("blocked", "Run queue is unreadable and was left unchanged.");
      }
      if (
        entry.run.leadTask === root.id ||
        (`@${entry.run.group}` === root.target && entry.run.requestId === runReqId)
      ) {
        matched = true;
        if (entry.run.cwd !== env.cwd) {
          return yield* failWith("conflict", "Session no longer visible in this workspace.");
        }
      }
    }
    if (!matched)
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
  });

export type WorkspaceSessionsSnapshot = Effect.Success<typeof inspectWorkspaceSessions>;

export const checkWorkspaceVisibility = (
  agentIds: ReadonlyArray<string>,
  options?: {
    readonly allowUnlinkedLocal?: boolean | undefined;
    readonly snapshot?: WorkspaceSessionsSnapshot | undefined;
  },
) =>
  Effect.gen(function* () {
    const { local, localIds, visibleIds, offWorkspaceIds } =
      options?.snapshot ?? (yield* inspectWorkspaceSessions);
    const allowedIds = options?.allowUnlinkedLocal ? localIds : visibleIds;
    if (
      !agentIds.some((id) => allowedIds.has(id)) ||
      agentIds.some((id) => offWorkspaceIds.has(id))
    ) {
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
    }
    return local;
  });

const cleanThreadReply = (value: string | null): string | null => {
  if (value === null) return null;
  const stripped = stripAssignmentBlocks(value, true).trim();
  return stripped === "" ? null : stripped;
};

const stripThreadTurnFences = (turn: ThreadTurn): ThreadTurn => ({
  ...turn,
  reply: cleanThreadReply(turn.reply),
  workers: turn.workers.map((w) => ({ ...w, reply: cleanThreadReply(w.reply) })),
  synthesis:
    turn.synthesis === null
      ? null
      : { ...turn.synthesis, reply: cleanThreadReply(turn.synthesis.reply) },
});

export const sanitizePanelError = (
  error: FriendsError,
  scope: "panel" | "rpc" | "activity" = "panel",
): FriendsError => {
  if (error.message === orcaRemoved || error.message === orcaWorkRemoved) return error;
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
      if (
        error.message === "Session no longer visible in this workspace." ||
        /^[A-Za-z0-9 ]+ host mismatch\.$/u.test(error.message)
      ) {
        return error;
      }
      const exists = error.message.match(/^((?:friend|group) "[a-z0-9-]+" already exists)/u);
      if (exists) {
        return new FriendsError({ code: "conflict", message: `${exists[1]}.` });
      }
      if (scope === "rpc") {
        if (
          error.message.includes("has no recorded reply yet") ||
          error.message.includes("unsettled") ||
          error.message.includes("is busy")
        ) {
          return new FriendsError({
            code: "conflict",
            message: "Session has an unsettled turn. Collect it with resume first.",
          });
        }
        if (
          error.message.includes("edit access") ||
          error.message.includes("editable") ||
          error.message.includes("read-only") ||
          error.message.includes("--edit")
        ) {
          return new FriendsError({
            code: "conflict",
            message: "Session access mismatch; RPC supports read-only sessions only.",
          });
        }
      }
      return new FriendsError({
        code: "conflict",
        message: "Request conflicts with current state.",
      });
    }
    case "not-found": {
      const missing = error.message.match(/^no (?:friend|group) named "[a-z0-9-]+"/u);
      if (missing) {
        return new FriendsError({ code: "not-found", message: `${missing[0]}.` });
      }
      return new FriendsError({ code: "not-found", message: "Requested item was not found." });
    }
    case "invalid": {
      if (error.message.startsWith("unknown preset ")) {
        return new FriendsError({ code: "invalid", message: "Unknown preset." });
      }
      if (error.message.startsWith("unknown provider ")) {
        return new FriendsError({ code: "invalid", message: "Unknown model provider." });
      }
      if (error.message.startsWith("provider ")) {
        return new FriendsError({ code: "invalid", message: "Selected model is not available." });
      }
      if (error.message.startsWith("model ")) {
        return new FriendsError({
          code: "invalid",
          message: "Model must use provider/model format.",
        });
      }
      if (error.message === "role text is empty") {
        return new FriendsError({ code: "invalid", message: "Role text is empty." });
      }
      if (/^"[^"]+" is a group/u.test(error.message)) {
        return new FriendsError({
          code: "invalid",
          message: "Group members must be individual Friends.",
        });
      }
      if (/^(?:friend|group) name /u.test(error.message)) {
        return new FriendsError({ code: "invalid", message: "Invalid profile name." });
      }
      return new FriendsError({ code: "invalid", message: "Invalid request." });
    }
    case "usage": {
      if (scope === "activity")
        return new FriendsError({
          code: "usage",
          message: "Use gettomo activity [--watch] [--json].",
        });
      if (error.message === "Use gettomo panel [--host-id <id>] --json") {
        return error;
      }
      if (
        error.message.startsWith("choose a role:") ||
        error.message.startsWith("use either --preset or --role")
      ) {
        return new FriendsError({
          code: "usage",
          message: "Choose a preset or supply role text.",
        });
      }
      if (error.message.startsWith("unknown GETTOMO_RUNTIME")) {
        return new FriendsError({ code: "usage", message: "Unknown runtime selection." });
      }
      if (error.message.startsWith("cannot find a data directory")) {
        return new FriendsError({ code: "usage", message: "Data directory is not configured." });
      }
      return new FriendsError({
        code: "usage",
        message: scope === "rpc" ? "Invalid RPC parameters." : "Invalid panel arguments.",
      });
    }
  }
};

// This narrow projection crosses the headless client boundary. Default snapshots
// omit prompts and replies; local paths, memory and provider errors never cross.
export function panel(host: string | undefined, action: PanelAction) {
  return Effect.gen(function* () {
    const threadConv =
      action.kind === "thread" ? yield* (yield* Ledger).conversation(action.taskId) : undefined;
    if (threadConv !== undefined) {
      if (threadConv.tasks.some((task) => task.host !== threadConv.root.host))
        return yield* failWith(
          "blocked",
          `conversation #${threadConv.root.id} spans multiple hosts`,
        );
      yield* checkOwningRunWorkspace(threadConv.root);
    }
    const runtime = yield* AgentRuntime;
    const runtimeHost = yield* runtime.host();
    if (threadConv !== undefined && threadConv.root.host !== runtimeHost)
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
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
      const directory = yield* inspectWorkspaceSessions;
      const ids = [...new Set(threadConv!.tasks.map((task) => task.agentId))];
      sessionsSnapshot = yield* checkWorkspaceVisibility(ids, { snapshot: directory });
      const view = yield* Friends.readThread(action.taskId);
      if (view.host !== runtimeHost)
        return yield* failWith("conflict", "Session no longer visible in this workspace.");
      yield* checkWorkspaceVisibility(view.agentIds, { snapshot: directory });
      thread = {
        rootId: view.rootId,
        target: view.target,
        turns: view.turns.map(stripThreadTurnFences),
      };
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
    const ledger = yield* Ledger;
    const leads = new Set<number>();
    for (const session of sessionsSnapshot ?? []) {
      if (!session.friend || !session.taskId || session.taskStatus !== "completed") continue;
      const task = yield* ledger.getTask(session.taskId);
      if (isCollectableLead(task)) leads.add(task.id);
    }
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
    const dispatchFailures = action.kind === "list" ? yield* listDispatchFailures(runtimeHost) : [];
    return {
      targets,
      sessions,
      receipt: report ? { id: report.task.id, status: report.task.status } : null,
      ...(dispatchFailures.length ? { dispatchFailures } : {}),
      ...(thread ? { thread } : {}),
      ...(agents ? { agents } : {}),
    };
  });
}
