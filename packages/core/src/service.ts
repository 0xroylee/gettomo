import { Effect } from "effect";
import { planRoute, routingMembers } from "./directory.ts";
import { FriendsError, failWith } from "./errors.ts";
import {
  type Decision,
  type DeliveryReceipt,
  type FriendConfig,
  type FriendPaths,
  type FriendProfile,
  type GroupConfig,
  formatModelRef,
  isGroupTarget,
  nameProblem,
  parseModelRef,
  type ProviderInfo,
  type SessionLink,
  type Task,
  type TaskKind,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger } from "./ports.ts";
import { isPresetId, presets } from "./presets.ts";
import {
  coordinatorPrompt,
  delegatedPrompt,
  directPrompt,
  memoryEntries,
  memoryHeader,
  parseAssignments,
} from "./prompts.ts";

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const configOf = (profile: FriendProfile): FriendConfig => ({
  name: profile.name,
  preset: profile.preset,
  model: profile.model,
  description: profile.description,
  createdAt: profile.createdAt,
});

const checkName = (kind: "friend" | "group", name: string) => {
  const problem = nameProblem(kind, name);
  return problem === null ? Effect.void : failWith("invalid", problem);
};

// ---------------------------------------------------------------------------
// Home, models and friends

export const initHome = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  const ledger = yield* Ledger;
  const created = yield* registry.init();
  yield* ledger.init();
  return { home: registry.home, ledger: ledger.location, created };
});

export const listModels = (provider?: string) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const providers = yield* runtime.providers();
    return provider === undefined ? providers : providers.filter((p) => p.id === provider);
  });

export const isUsable = (provider: ProviderInfo): boolean =>
  provider.enabled && provider.status === "ready";

/** Checks `provider/model` against the runtime's live catalog and returns the canonical ID. */
export const validateModel = (value: string) =>
  Effect.gen(function* () {
    const ref = parseModelRef(value);
    if (ref === null) {
      return yield* failWith(
        "invalid",
        `model "${value}" must look like provider/model, for example claude/claude-opus-5-5`,
      );
    }
    const runtime = yield* AgentRuntime;
    const providers = yield* runtime.providers();
    const provider = providers.find((p) => p.id === ref.provider);
    if (provider === undefined) {
      return yield* failWith(
        "invalid",
        `unknown provider "${ref.provider}". Run 'friends models' to list available models.`,
      );
    }
    if (!isUsable(provider)) {
      return yield* failWith(
        "invalid",
        `provider "${provider.id}" is not available (status: ${provider.enabled ? provider.status : "disabled"})`,
      );
    }
    const model = provider.models.find((m) => m.id === ref.model || m.aliases.includes(ref.model));
    if (model === undefined) {
      return yield* failWith(
        "invalid",
        `provider "${provider.id}" has no model "${ref.model}". Run 'friends models --provider ${provider.id}'.`,
      );
    }
    return formatModelRef({ provider: provider.id, model: model.id });
  });

export interface CreateFriendInput {
  readonly name: string;
  readonly preset?: string | undefined;
  readonly role?: string | undefined;
  readonly model: string;
  readonly description?: string | undefined;
}

export const createFriend = (input: CreateFriendInput) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("friend", input.name);
    if (input.preset !== undefined && input.role !== undefined) {
      return yield* failWith("usage", "use either --preset or --role, not both");
    }
    if (input.preset === undefined && input.role === undefined) {
      return yield* failWith(
        "usage",
        "choose a role: --preset manager, --preset engineer, or --role <text>",
      );
    }
    if (input.preset !== undefined && !isPresetId(input.preset)) {
      return yield* failWith(
        "invalid",
        `unknown preset "${input.preset}" (available: ${Object.keys(presets).join(", ")})`,
      );
    }
    if (input.role?.trim() === "") return yield* failWith("invalid", "role text is empty");
    const model = yield* validateModel(input.model);
    const preset =
      input.preset !== undefined && isPresetId(input.preset) ? presets[input.preset] : null;
    const profile: FriendProfile = {
      name: input.name,
      preset: preset?.id ?? "custom",
      model,
      description: input.description ?? preset?.description ?? "",
      createdAt: host.now(),
      role: preset?.role ?? `${(input.role ?? "").trim()}\n`,
      memory: memoryHeader(input.name),
    };
    const paths = yield* registry.createFriend(profile);
    return { profile, paths };
  });

export const listFriends = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  return yield* registry.listFriends();
});

export const showFriend = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const ledger = yield* Ledger;
    yield* checkName("friend", name);
    const profile = yield* registry.readFriend(name);
    const sessions = yield* ledger.listSessions().pipe(
      Effect.map((all) => all.filter((s) => s.friend === name)),
      Effect.orElseSucceed(() => null),
    );
    return { profile, paths: registry.paths(name), sessions };
  });

export const friendSettings = ["model", "description"] as const;

export const setFriend = (name: string, key: string, value: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    const profile = yield* registry.readFriend(name);
    const config = configOf(profile);
    switch (key) {
      case "model": {
        const model = yield* validateModel(value);
        yield* registry.writeConfig({ ...config, model });
        return { key, previous: config.model, value: model };
      }
      case "description":
        yield* registry.writeConfig({ ...config, description: value });
        return { key, previous: config.description, value };
      default:
        return yield* failWith(
          "invalid",
          `unknown setting "${key}" (settable: ${friendSettings.join(", ")})`,
        );
    }
  });

export const replaceRole = (name: string, role: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    yield* registry.readFriend(name);
    if (role.trim() === "") return yield* failWith("invalid", "role text is empty");
    yield* registry.writeRole(name, role.endsWith("\n") ? role : `${role}\n`);
    return registry.paths(name);
  });

/**
 * Paths to open in an editor. An unreadable friend is still returned with its problem,
 * because editing the files is how it gets repaired.
 */
export const editablePaths = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    const read = yield* Effect.result(registry.readFriend(name));
    if (read._tag === "Failure" && read.failure.code !== "blocked") {
      return yield* Effect.fail(read.failure);
    }
    return {
      paths: registry.paths(name),
      problem: read._tag === "Failure" ? read.failure.message : null,
    };
  });

export const remember = (name: string, text: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("friend", name);
    yield* registry.readFriend(name);
    const entry = text.replace(/\s+/g, " ").trim();
    if (entry === "") return yield* failWith("usage", "nothing to remember: the text is empty");
    const line = `${host.now().slice(0, 10)}: ${entry}`;
    yield* registry.appendMemory(name, line);
    return { friend: name, entry: line, path: registry.paths(name).memory };
  });

export const readMemory = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    const profile = yield* registry.readFriend(name);
    return {
      friend: name,
      entries: memoryEntries(profile.memory),
      path: registry.paths(name).memory,
    };
  });

// ---------------------------------------------------------------------------
// Groups

export interface CreateGroupInput {
  readonly name: string;
  readonly lead: string;
  readonly members: ReadonlyArray<string>;
}

export const createGroup = (input: CreateGroupInput) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("group", input.name);
    const members = [input.lead, ...input.members].filter((m, i, all) => all.indexOf(m) === i);
    for (const member of members) {
      if (member.startsWith("@")) {
        return yield* failWith(
          "invalid",
          `"${member}" is a group; groups contain friends only, so delegation stays one level deep`,
        );
      }
      yield* checkName("friend", member);
      yield* registry.readFriend(member);
    }
    const group: GroupConfig = {
      name: input.name,
      lead: input.lead,
      members,
      createdAt: host.now(),
    };
    const path = yield* registry.createGroup(group);
    return { group, path };
  });

export const listGroups = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  return yield* registry.listGroups();
});

export const showGroup = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("group", name);
    const group = yield* registry.readGroup(name);
    return { group, path: registry.groupPath(name) };
  });

// ---------------------------------------------------------------------------
// Dispatch, delivery receipts and turns

/**
 * `sent`: delivered by this call. `already-sent`: an earlier attempt delivered it.
 * `in-progress` and `uncertain`: not sent again because an earlier attempt may have.
 */
export type Delivery = "sent" | "already-sent" | "failed" | "uncertain" | "in-progress";

export interface DispatchResult {
  readonly task: Task;
  readonly delivery: Delivery;
  readonly error: FriendsError | null;
}

export interface AssignmentReport {
  readonly ordinal: number;
  readonly member: string;
  readonly instructions: string;
  readonly outcome: "assigned" | "rejected";
  readonly reason: string | null;
  readonly child: DispatchResult | null;
}

export interface TurnReport extends DispatchResult {
  readonly assignments: ReadonlyArray<AssignmentReport>;
  readonly assignmentProblem: string | null;
}

export interface WaitOptions {
  readonly wait: boolean;
  readonly timeoutMs: number;
}

interface DispatchInput {
  readonly scope: string;
  readonly requestId: string;
  readonly kind: TaskKind;
  readonly target: string;
  readonly friend: { readonly name: string; readonly model: string };
  readonly parentId: number | null;
  readonly prompt: string;
  readonly wire: string;
  readonly session:
    | { readonly mode: "new" }
    | {
        readonly mode: "existing";
        readonly agentId: string;
        readonly host: string;
        readonly expectedMessageId?: string;
      };
}

const resumeHint = (id: number) => `Run 'friends resume ${id}' to check.`;

/** One reply per turn: a session's next turn waits until the previous task's reply is recorded. */
const unsettledMessage = (task: Task) =>
  `task #${task.id} on session ${task.agentId} has no recorded reply yet (${task.status}); nothing was sent. Run 'friends resume ${task.id}' first so each reply stays with its own task.`;

/** Refuses to resolve a stored session ID on a different runtime host. */
const requireHost = (expected: string, what: string) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const current = yield* runtime.host();
    if (current !== expected) {
      return yield* failWith(
        "conflict",
        `${what} belongs to host ${expected}, but the connected host is ${current}; refusing to continue it on a different host`,
      );
    }
    return current;
  });

const existingOutcome = (task: Task, receipt: DeliveryReceipt): DispatchResult => {
  if (receipt.status === "delivered") return { task, delivery: "already-sent", error: null };
  if (receipt.status === "sending") {
    return {
      task,
      delivery: "in-progress",
      error: new FriendsError({
        code: "conflict",
        message: `request "${receipt.requestId}" is already being delivered as task #${task.id}; it was not sent again. ${resumeHint(task.id)}`,
      }),
    };
  }
  return {
    task,
    delivery: "uncertain",
    error: new FriendsError({
      code: "uncertain",
      message: `delivery of task #${task.id} is unconfirmed; it was not sent again. ${resumeHint(task.id)}`,
    }),
  };
};

const dispatch = (
  input: DispatchInput,
): Effect.Effect<DispatchResult, FriendsError, HostEnv | Ledger | AgentRuntime> =>
  Effect.gen(function* () {
    const host = yield* HostEnv;
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    if (!REQUEST_ID.test(input.requestId)) {
      return yield* failWith(
        "invalid",
        `request ID "${input.requestId}" must be 1-128 letters, digits, dots, colons, underscores or hyphens`,
      );
    }
    // Integrity guard before any runtime call: a repeated request or a task added to a
    // conversation needs that whole conversation readable. The claim checks again atomically.
    const prior = yield* ledger.receipt(input.scope, input.requestId);
    if (prior !== null) yield* ledger.conversation(prior.taskId);
    else if (input.parentId !== null) yield* ledger.conversation(input.parentId);
    const runtimeHost =
      input.session.mode === "existing"
        ? yield* requireHost(input.session.host, `session ${input.session.agentId}`)
        : yield* runtime.host();
    const claim = yield* ledger.claim({
      scope: input.scope,
      requestId: input.requestId,
      messageId: `friends-${host.newId()}`,
      now: host.now(),
      task: {
        kind: input.kind,
        target: input.target,
        friend: input.friend.name,
        parentId: input.parentId,
        prompt: input.prompt,
        agentId: input.session.mode === "existing" ? input.session.agentId : host.newId(),
        host: runtimeHost,
        sessionMode: input.session.mode,
      },
    });
    if (claim._tag === "Mismatch") {
      return yield* failWith(
        "conflict",
        claim.field === "request"
          ? `request ID "${input.requestId}" was already used for task #${claim.task.id} with a different request; nothing was sent`
          : `request ID "${input.requestId}" belongs to task #${claim.task.id} on host ${claim.task.host}, but the connected host is ${runtimeHost}; nothing was sent`,
      );
    }
    if (claim._tag === "SessionBusy")
      return yield* failWith("conflict", unsettledMessage(claim.task));
    if (claim._tag === "Existing") return existingOutcome(claim.task, claim.receipt);
    const { task, receipt } = claim;
    const send =
      input.session.mode === "new"
        ? runtime.start({
            agentId: task.agentId,
            model: input.friend.model,
            cwd: host.cwd,
            title: `${input.friend.name} · friends task #${task.id}`,
            prompt: input.wire,
            idempotencyKey: receipt.messageId,
            labels: { "agent-friends.friend": input.friend.name },
          })
        : runtime.send({
            agentId: task.agentId,
            prompt: input.wire,
            messageId: receipt.messageId,
            expected:
              input.session.expectedMessageId === undefined
                ? undefined
                : {
                    messageId: input.session.expectedMessageId,
                    cwd: host.cwd,
                    model: input.friend.model,
                  },
          });

    const settle = (status: "delivered" | "failed" | "uncertain", detail: string | null) =>
      ledger.settleReceipt({
        scope: input.scope,
        requestId: input.requestId,
        status,
        detail,
        now: host.now(),
      });

    const delivered: Effect.Effect<DispatchResult, FriendsError> = Effect.gen(function* () {
      yield* settle("delivered", null);
      if (input.session.mode === "new") {
        yield* ledger.linkSession({
          agentId: task.agentId,
          host: task.host,
          friend: input.friend.name,
          model: input.friend.model,
          taskId: task.id,
          origin: "created",
          createdAt: host.now(),
        });
      }
      const running = yield* ledger.updateTask(
        task.id,
        { status: "running", error: null },
        host.now(),
        task,
      );
      return { task: running, delivery: "sent", error: null } satisfies DispatchResult;
    });

    const failed = (error: FriendsError): Effect.Effect<DispatchResult, FriendsError> =>
      Effect.gen(function* () {
        yield* settle("failed", error.message);
        const updated = yield* ledger.updateTask(
          task.id,
          { status: "failed", error: error.message },
          host.now(),
        );
        return { task: updated, delivery: "failed", error } satisfies DispatchResult;
      });

    const uncertain = (error: FriendsError): Effect.Effect<DispatchResult, FriendsError> =>
      Effect.gen(function* () {
        yield* settle("uncertain", error.message);
        const updated = yield* ledger.updateTask(
          task.id,
          { status: "uncertain", error: error.message },
          host.now(),
        );
        const reported = new FriendsError({
          code: "uncertain",
          message: `delivery of task #${task.id} is unconfirmed (${error.message}); it will not be sent again automatically. ${resumeHint(task.id)}`,
        });
        return { task: updated, delivery: "uncertain", error: reported } satisfies DispatchResult;
      });

    /** The session exists, so the request must never be resent, but its first prompt failed. */
    const createdButRefused = (error: FriendsError): Effect.Effect<DispatchResult, FriendsError> =>
      Effect.gen(function* () {
        const result = yield* delivered;
        const updated = yield* ledger.updateTask(
          task.id,
          { status: "failed", error: error.message },
          host.now(),
        );
        return { ...result, task: updated, error };
      });

    return yield* Effect.matchEffect(send, {
      onSuccess: () => delivered,
      onFailure: (error): Effect.Effect<DispatchResult, FriendsError> => {
        if (error.code === "unavailable") return failed(error);
        if (input.session.mode === "existing") {
          return error.code === "rejected" || error.code === "conflict"
            ? failed(error)
            : uncertain(error);
        }
        // A new session has a known ID, so ask the runtime whether it exists.
        return Effect.matchEffect(runtime.inspect(task.agentId), {
          onFailure: () => uncertain(error),
          onSuccess: (state) =>
            state === null
              ? error.code === "rejected"
                ? failed(error)
                : uncertain(error)
              : error.code === "rejected"
                ? createdButRefused(error)
                : delivered,
        });
      },
    });
  });

const awaitTask = (task: Task, timeoutMs: number) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const ledger = yield* Ledger;
    const host = yield* HostEnv;
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (
      !receipt ||
      receipt.taskId !== task.id ||
      receipt.status !== "delivered" ||
      !receipt.messageId
    )
      return yield* failWith("blocked", `Task #${task.id} has no matching delivered receipt.`);
    let messageId: string | null = receipt.messageId;
    if (task.kind === "attached" || receipt.agentId !== task.agentId) {
      const link = yield* ledger.session(task.agentId);
      if (
        !link ||
        (task.kind === "attached"
          ? task.requestId !== task.agentId ||
            receipt.agentId !== task.agentId ||
            receipt.messageId !== "attach-" + task.agentId
          : link.origin !== "linked" || link.taskId !== task.id) ||
        link.host !== task.host ||
        link.friend !== task.friend ||
        isGroupTarget(task.target)
      )
        return yield* failWith("blocked", "The receipt does not identify this session.");
      messageId = null;
    }
    yield* requireHost(task.host, `task #${task.id}`);
    const outcome = yield* runtime.awaitTurn(task.agentId, timeoutMs, messageId).pipe(
      Effect.mapError(
        (error) =>
          new FriendsError({
            code: error.code,
            message: `${error.message}. Task #${task.id} was delivered; run 'friends resume ${task.id}' later.`,
          }),
      ),
    );
    switch (outcome.status) {
      case "completed":
        return yield* ledger.updateTask(
          task.id,
          { status: "completed", result: outcome.text, error: null },
          host.now(),
          task,
        );
      case "failed":
        return yield* ledger.updateTask(
          task.id,
          { status: "failed", error: outcome.error },
          host.now(),
          task,
        );
      case "needs-attention":
        return yield* ledger.updateTask(
          task.id,
          { status: "needs-attention", error: outcome.detail },
          host.now(),
          task,
        );
      case "running":
        return task.status === "running"
          ? task
          : yield* ledger.updateTask(task.id, { status: "running" }, host.now(), task);
    }
  });

const isCoordinatorTurn = (task: Task): boolean =>
  isGroupTarget(task.target) && task.kind !== "delegated";

const awaitable = (task: Task): boolean =>
  task.status === "running" || task.status === "needs-attention";

/** 53-bit string hash (cyrb53); keeps assignment request IDs short and deterministic. */
const textHash = (text: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

const collectDispatch = (dispatched: DispatchResult, options: WaitOptions) =>
  Effect.gen(function* () {
    let task = dispatched.task;
    // A duplicate can observe a committed delivery receipt before the task
    // or its session link was saved. Recover that acknowledgement without sending.
    if (dispatched.delivery === "already-sent" && task.status === "dispatching")
      task = yield* reconcile(task);
    if (options.wait && awaitable(task)) task = yield* awaitTask(task, options.timeoutMs);
    return task;
  });

/** Validates a coordinator's assignments and dispatches each valid one exactly once. */
const settleAssignments = (turn: Task, options: WaitOptions) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const ledger = yield* Ledger;
    const host = yield* HostEnv;
    const group = yield* registry.readGroup(turn.target.slice(1));
    const parsed = parseAssignments(turn.result ?? "");
    if (parsed._tag === "None") return { assignments: [], problem: null };
    if (parsed._tag === "Malformed") return { assignments: [], problem: parsed.reason };
    // Integrity guard: every task, receipt, session link and decision of the conversation
    // must be readable before any member is contacted.
    const { root } = yield* ledger.conversation(turn.id);
    // Members' sessions start on the host that owns the lead's session, never another one.
    yield* requireHost(turn.host, `task #${turn.id}`);
    // A stored decision is authoritative: settling the turn again reports the same outcome.
    const stored = new Map((yield* ledger.decisions(turn.id)).map((d) => [d.ordinal, d]));
    // One claim per member and instruction text across the whole conversation, so turns
    // settled at the same time (or again) cannot dispatch the same assignment twice.
    const scope = `delegate:${root.id}`;

    const reports: Array<AssignmentReport> = [];
    const seen = new Set<string>();
    for (const [index, item] of parsed.assignments.entries()) {
      const ordinal = index + 1;
      const record = (
        decision: Omit<
          Decision,
          "taskId" | "ordinal" | "coordinator" | "member" | "instructions" | "createdAt"
        >,
      ) =>
        ledger.recordDecision({
          taskId: turn.id,
          ordinal,
          coordinator: turn.friend,
          member: item.member,
          instructions: item.instructions,
          createdAt: host.now(),
          ...decision,
        });
      const reason = item.member.startsWith("@")
        ? "groups cannot be assigned; delegation is one level deep"
        : item.member === turn.friend
          ? "the coordinator cannot assign work to itself"
          : !group.members.includes(item.member)
            ? `${item.member} is not a member of @${group.name}`
            : seen.has(item.member)
              ? `duplicate assignment for ${item.member} in this turn`
              : null;
      seen.add(item.member);
      const prior = stored.get(ordinal);
      const decided =
        prior !== undefined &&
        prior.member === item.member &&
        prior.instructions === item.instructions
          ? prior
          : null;
      if (decided?.outcome === "rejected") {
        reports.push({
          ordinal,
          ...item,
          outcome: "rejected",
          reason: decided.reason ?? "rejected",
          child: null,
        });
        continue;
      }
      const reject = (why: string) =>
        Effect.gen(function* () {
          yield* record({ outcome: "rejected", reason: why, childTaskId: null });
          reports.push({ ordinal, ...item, outcome: "rejected", reason: why, child: null });
        });
      if (reason !== null && decided === null) {
        yield* reject(reason);
        continue;
      }
      if (reason !== null && decided !== null && decided.childTaskId !== null) {
        // The recorded decision stands, but it never authorizes a new send: report the
        // existing child as it is, without retrying it.
        // Its delivery state comes from the receipt, exactly as for a repeated request.
        const existing = yield* ledger.getTask(decided.childTaskId);
        const receipt = yield* ledger.receipt(existing.requestScope, existing.requestId);
        const child: DispatchResult =
          receipt !== null && receipt.status !== "failed"
            ? existingOutcome(existing, receipt)
            : {
                task: existing,
                delivery: "failed",
                error: new FriendsError({
                  code: "rejected",
                  message: `task #${existing.id} was not retried: ${reason}`,
                }),
              };
        reports.push({ ordinal, ...item, outcome: "assigned", reason: null, child });
        continue;
      }
      const worker = yield* Effect.result(registry.readFriend(item.member));
      if (worker._tag === "Failure") {
        // An unreadable worker file blocks the turn (AF-02) instead of becoming a decision.
        if (worker.failure.code === "blocked") return yield* Effect.fail(worker.failure);
        yield* reject(worker.failure.message);
        continue;
      }
      const profile = worker.success;
      const child = yield* dispatch({
        scope,
        requestId: `${item.member}:${textHash(item.instructions)}`,
        kind: "delegated",
        target: item.member,
        friend: profile,
        parentId: turn.id,
        prompt: item.instructions,
        wire: delegatedPrompt(profile, turn.friend, group.name, item.instructions),
        session: { mode: "new" },
      });
      // Owned by an earlier turn and not attempted by this call: a repeat, not new work.
      const attempted = child.delivery === "sent" || child.delivery === "failed";
      if (decided === null && child.task.parentId !== turn.id && !attempted) {
        yield* reject(
          child.delivery === "already-sent"
            ? `${item.member} already received this assignment as task #${child.task.id} in an earlier turn`
            : child.delivery === "in-progress"
              ? `this assignment is already being sent to ${item.member} as task #${child.task.id} by an earlier turn`
              : `delivery of this assignment to ${item.member} as task #${child.task.id} in an earlier turn is unconfirmed; run 'friends resume ${child.task.id}'`,
        );
        continue;
      }
      yield* record({ outcome: "assigned", reason: null, childTaskId: child.task.id });
      reports.push({ ordinal, ...item, outcome: "assigned", reason: null, child });
    }

    if (!options.wait) return { assignments: reports, problem: null };
    const settled = yield* Effect.forEach(
      reports,
      (report) =>
        report.child !== null && report.child.error === null
          ? collectDispatch(report.child, options).pipe(
              Effect.map((task) => ({
                ...report,
                child: { ...(report.child as DispatchResult), task },
              })),
            )
          : Effect.succeed(report),
      { concurrency: "unbounded" },
    );
    return { assignments: settled, problem: null };
  });

const finishTurn = (dispatched: DispatchResult, options: WaitOptions) =>
  Effect.gen(function* () {
    if (dispatched.error !== null) {
      return { ...dispatched, assignments: [], assignmentProblem: null } satisfies TurnReport;
    }
    const task = yield* collectDispatch(dispatched, options);
    if (isCoordinatorTurn(task) && task.status === "completed") {
      const settled = yield* settleAssignments(task, options);
      return {
        ...dispatched,
        task,
        assignments: settled.assignments,
        assignmentProblem: settled.problem,
      } satisfies TurnReport;
    }
    return { ...dispatched, task, assignments: [], assignmentProblem: null } satisfies TurnReport;
  });

export interface AskInput extends WaitOptions {
  readonly reuse?: boolean;
  readonly target: string;
  readonly prompt: string;
  readonly requestId?: string | undefined;
}

/** Both outcomes use the ask receipt. Never re-rank work on retry. */
const askBinding = (input: AskInput, friend: FriendConfig, requestId: string) =>
  Effect.gen(function* () {
    const fresh = { session: { mode: "new" as const }, parentId: null };
    if (!input.reuse) return fresh;
    const ledger = yield* Ledger;
    const prior = yield* ledger.receipt("ask:" + input.target, requestId);
    let parentId: number;
    if (prior) {
      yield* ledger.conversation(prior.taskId);
      const old = yield* ledger.getTask(prior.taskId);
      if (old.prompt !== input.prompt || old.friend !== friend.name || old.target !== input.target)
        return yield* failWith("conflict", "Request ID already belongs to different work.");
      if (prior.status !== "failed") {
        yield* requireHost(old.host, "Original request");
        return { existing: existingOutcome(old, prior) };
      }
      if (old.parentId === null) return fresh;
      parentId = old.parentId;
    } else {
      const plan = yield* planRoute(input.target, input.prompt, friend);
      if (plan.decision === "none") return fresh;
      if (plan.decision !== "reuse" || !plan.match?.taskId)
        return yield* failWith("conflict", plan.reason + " Nothing sent.");
      parentId = plan.match.taskId;
    }
    const base = yield* ledger.getTask(parentId);
    const link = yield* ledger.session(base.agentId);
    const receipt = yield* ledger.receipt(base.requestScope, base.requestId);
    if (
      base.target !== input.target ||
      base.friend !== friend.name ||
      base.status !== "completed" ||
      link?.host !== base.host ||
      link.friend !== base.friend ||
      receipt?.status !== "delivered" ||
      receipt.taskId !== base.id ||
      receipt.agentId !== base.agentId ||
      !receipt.messageId
    )
      return yield* failWith("blocked", "Cannot verify the previous turn for reuse.");
    if (prior?.status === "failed") {
      const runtime = yield* AgentRuntime;
      const env = yield* HostEnv;
      yield* requireHost(base.host, "Original session");
      const live = (yield* runtime.discover()).find((s) => s.agentId === base.agentId);
      if (live?.cwd !== env.cwd || live.status !== "idle" || live.model !== friend.model)
        return yield* failWith("conflict", "The original session is not ready here. Nothing sent.");
    }
    return {
      session: {
        mode: "existing" as const,
        host: base.host,
        agentId: base.agentId,
        expectedMessageId: receipt.messageId,
      },
      parentId,
    };
  });

/** Sends a prompt to a friend, or to a group's coordinator, under a scoped request ID. */
export const ask = (input: AskInput) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    if (input.prompt.trim() === "") return yield* failWith("usage", "the prompt is empty");
    const requestId = input.requestId ?? host.newId();
    if (isGroupTarget(input.target)) {
      const name = input.target.slice(1);
      yield* checkName("group", name);
      const group = yield* registry.readGroup(name);
      const lead = yield* registry.readFriend(group.lead);
      const roster = [];
      for (const member of group.members) {
        if (member === group.lead) continue;
        const profile = yield* registry.readFriend(member);
        roster.push({
          name: profile.name,
          preset: profile.preset,
          description: profile.description,
        });
      }
      const binding = yield* askBinding(input, lead, requestId);
      if ("existing" in binding) return yield* finishTurn(binding.existing, input);
      const dispatched = yield* dispatch({
        scope: `ask:@${name}`,
        requestId,
        kind: binding.parentId === null ? "group" : "followup",
        target: `@${name}`,
        friend: lead,
        prompt: input.prompt,
        wire: coordinatorPrompt(lead, group, roster, input.prompt),
        ...binding,
      });
      return yield* finishTurn(dispatched, input);
    }
    yield* checkName("friend", input.target);
    const friend = yield* registry.readFriend(input.target);
    const binding = yield* askBinding(input, friend, requestId);
    if ("existing" in binding) return yield* finishTurn(binding.existing, input);
    const dispatched = yield* dispatch({
      scope: `ask:${friend.name}`,
      requestId,
      kind: binding.parentId === null ? "direct" : "followup",
      target: friend.name,
      friend,
      prompt: input.prompt,
      wire: binding.parentId === null ? directPrompt(friend, input.prompt) : input.prompt,
      ...binding,
    });
    return yield* finishTurn(dispatched, input);
  });

/** Use the receipt for follow-ups or inspect the pre-assigned new session. Never resend. */
const reconcile = (task: Task) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    if (task.sessionMode === "existing") {
      const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
      if (task.kind === "followup" && receipt?.status === "delivered") {
        const session = yield* ledger.session(task.agentId);
        if (
          receipt.taskId !== task.id ||
          receipt.agentId !== task.agentId ||
          session?.host !== task.host ||
          session.friend !== task.friend
        )
          return yield* failWith(
            "blocked",
            "Follow-up delivery does not match the original task and session.",
          );
        yield* requireHost(task.host, `task #${task.id}`);
        return yield* ledger.updateTask(
          task.id,
          { status: "running", error: null },
          host.now(),
          task,
        );
      }
      return yield* failWith(
        "uncertain",
        `follow-up task #${task.id} to session ${task.agentId} is unconfirmed and will not be resent. Check the session, then confirm it with 'friends link ${task.id} --agent ${task.agentId}'.`,
      );
    }
    yield* requireHost(task.host, `task #${task.id}`);
    const state = yield* runtime.inspect(task.agentId);
    if (state === null) {
      yield* ledger.settleReceipt({
        scope: task.requestScope,
        requestId: task.requestId,
        status: "uncertain",
        detail: "no session found when resuming",
        now: host.now(),
      });
      yield* ledger.updateTask(task.id, { status: "uncertain" }, host.now(), task);
      return yield* failWith(
        "uncertain",
        `no session ${task.agentId} exists for task #${task.id}; the request may not have arrived and will not be resent. Ask again with a new request, or attach a session with 'friends link ${task.id} --agent <id>'.`,
      );
    }
    const model =
      state.model ??
      (yield* registry.readFriend(task.friend).pipe(
        Effect.map((f) => f.model),
        Effect.orElseSucceed(() => "unknown"),
      ));
    yield* ledger.settleReceipt({
      scope: task.requestScope,
      requestId: task.requestId,
      status: "delivered",
      detail: "confirmed when resuming",
      now: host.now(),
    });
    yield* ledger.linkSession({
      agentId: task.agentId,
      host: task.host,
      friend: task.friend,
      model,
      taskId: task.id,
      origin: "created",
      createdAt: host.now(),
    });
    return yield* ledger.updateTask(task.id, { status: "running", error: null }, host.now(), task);
  });

export interface ResumeInput extends WaitOptions {
  readonly taskId: number;
  readonly prompt?: string | undefined;
  readonly requestId?: string | undefined;
}

/**
 * Without a prompt: confirm delivery, wait for the reply and settle assignments.
 * With a prompt: continue the task's linked session with a follow-up task.
 */
export const resume = (input: ResumeInput) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    // Integrity guard: the whole conversation must be readable before any runtime call.
    yield* ledger.conversation(input.taskId);
    const base = yield* ledger.getTask(input.taskId);
    if (input.prompt === undefined) {
      let task = base;
      if (task.status === "dispatching" || task.status === "uncertain")
        task = yield* reconcile(task);
      return yield* finishTurn({ task, delivery: "already-sent", error: null }, input);
    }
    if (input.prompt.trim() === "") return yield* failWith("usage", "the prompt is empty");
    if (base.status === "dispatching" || base.status === "uncertain") {
      return yield* failWith(
        "uncertain",
        `task #${base.id} has unconfirmed delivery. Run 'friends resume ${base.id}' without a prompt first.`,
      );
    }
    const session = yield* ledger.session(base.agentId);
    if (session === null) {
      return yield* failWith(
        "not-found",
        `task #${base.id} has no linked session. Ask again, or attach one with 'friends link ${base.id} --agent <id>'.`,
      );
    }
    const friend = yield* registry.readFriend(base.friend);
    const dispatched = yield* dispatch({
      scope: `resume:${base.id}`,
      requestId: input.requestId ?? host.newId(),
      kind: "followup",
      target: base.target,
      friend,
      parentId: base.id,
      prompt: input.prompt,
      wire: input.prompt,
      session: { mode: "existing", agentId: base.agentId, host: session.host },
    });
    return yield* finishTurn(dispatched, input);
  });

/** Pin retries to their original task, even if newer sessions now rank higher. */
export const route = (input: AskInput) =>
  Effect.gen(function* () {
    if (!input.prompt.trim()) return yield* failWith("usage", "the prompt is empty");
    const ledger = yield* Ledger;
    const env = yield* HostEnv;
    const registry = yield* FriendRegistry;
    const scope = `route:${input.target}`;
    const requestId = input.requestId ?? env.newId();
    const prior = yield* ledger.receipt(scope, requestId);
    let base: Task;
    if (prior) {
      yield* ledger.conversation(prior.taskId);
      const previous = yield* ledger.getTask(prior.taskId);
      if (previous.parentId === null || previous.prompt !== input.prompt)
        return yield* failWith("conflict", "This request ID already belongs to another prompt.");
      const members = yield* routingMembers(input.target);
      if (!members.includes(previous.friend))
        return yield* failWith("conflict", "The original Friend is no longer a member.");
      base = yield* ledger.getTask(previous.parentId);
      if (
        base.agentId !== previous.agentId ||
        base.host !== previous.host ||
        base.friend !== previous.friend
      )
        return yield* failWith("conflict", "The original session binding has changed.");
      yield* requireHost(base.host, `task #${base.id}`);
      // Never attempt a claim after observing an in-flight request. Another
      // process may change it to failed between this read and the transaction.
      if (prior.status !== "failed")
        return yield* finishTurn(existingOutcome(previous, prior), input);
      const runtime = yield* AgentRuntime;
      const original = (yield* runtime.discover()).find((row) => row.agentId === base.agentId);
      if (
        !original ||
        original.cwd !== env.cwd ||
        (original.status !== "idle" && original.status !== "closed")
      )
        return yield* failWith(
          "conflict",
          "The original session is not ready in this directory. Nothing sent.",
        );
    } else {
      const plan = yield* planRoute(input.target, input.prompt);
      if (plan.decision !== "reuse" || !plan.match?.taskId)
        return yield* failWith("conflict", plan.reason + " Nothing sent.");
      base = yield* ledger.getTask(plan.match.taskId);
      if (
        base.agentId !== plan.match.agentId ||
        base.host !== plan.match.host ||
        base.friend !== plan.match.friend
      )
        return yield* failWith("conflict", "Session changed, preview again.");
    }
    const friend = yield* registry.readFriend(base.friend);
    const result = yield* dispatch({
      scope,
      requestId,
      kind: "followup",
      target: base.target,
      friend,
      parentId: base.id,
      prompt: input.prompt,
      wire: input.prompt,
      session: { mode: "existing", agentId: base.agentId, host: base.host },
    });
    return yield* finishTurn(result, input);
  });

/** Attaches an existing runtime session to a task so later follow-ups continue there. */
export const link = (taskId: number, agentId: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    if (!AGENT_ID.test(agentId)) return yield* failWith("invalid", `invalid agent ID "${agentId}"`);
    // Integrity guard: the whole conversation must be readable before any runtime call.
    yield* ledger.conversation(taskId);
    const task = yield* ledger.getTask(taskId);
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    const unsettled =
      task.status === "dispatching" || task.status === "uncertain" || task.status === "failed";
    if (!unsettled && task.agentId !== agentId) {
      return yield* failWith(
        "conflict",
        `task #${task.id} is already linked to session ${task.agentId}; follow up there with 'friends resume ${task.id} <prompt>'`,
      );
    }
    const existing = yield* ledger.session(agentId);
    if (existing !== null && existing.taskId !== null) yield* ledger.conversation(existing.taskId);
    if (task.agentId !== agentId && (isGroupTarget(task.target) || existing !== null))
      return yield* failWith(
        "conflict",
        "Cannot rebind a group to another session or replace an existing task link. Nothing changed.",
      );
    if (existing !== null && existing.friend !== task.friend) {
      return yield* failWith(
        "conflict",
        `session ${agentId} belongs to ${existing.friend}, not ${task.friend}`,
      );
    }
    const runtimeHost = yield* requireHost(task.host, `task #${task.id}`);
    if (existing !== null) yield* requireHost(existing.host, `session ${agentId}`);
    const other = yield* ledger.unsettledOn(agentId, task.id);
    if (other !== null) return yield* failWith("conflict", unsettledMessage(other));
    const state = yield* runtime.inspect(agentId);
    if (state === null) {
      return yield* failWith("not-found", `no session ${agentId} exists on host ${runtimeHost}`);
    }
    const model =
      state.model ??
      (yield* registry.readFriend(task.friend).pipe(
        Effect.map((f) => f.model),
        Effect.orElseSucceed(() => "unknown"),
      ));
    const session: SessionLink = yield* ledger.linkSession({
      agentId,
      host: runtimeHost,
      friend: task.friend,
      model,
      taskId: task.id,
      origin: "linked",
      createdAt: host.now(),
    });
    // Another repair can win the unique session link during the runtime checks.
    // Only the winner may confirm a previously unlinked task's receipt.
    if (
      session.host !== task.host ||
      session.friend !== task.friend ||
      (task.agentId !== agentId && (session.taskId !== task.id || session.origin !== "linked"))
    )
      return yield* failWith(
        "conflict",
        "Another task owns that session. This task was not changed.",
      );
    if (receipt !== null && receipt.status !== "delivered") {
      yield* ledger.settleReceipt({
        scope: task.requestScope,
        requestId: task.requestId,
        status: "delivered",
        detail: `linked to session ${agentId}`,
        now: host.now(),
      });
    }
    const updated = yield* ledger.updateTask(
      task.id,
      unsettled ? { agentId, status: "running", error: null } : { agentId },
      host.now(),
    );
    return { task: updated, session };
  });

/**
 * Starts tracking an existing session for a friend without sending anything.
 * The agent ID is the request ID, so attaching the same session twice returns the same task.
 */
export const attach = (friendName: string, agentId: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("friend", friendName);
    if (!AGENT_ID.test(agentId)) return yield* failWith("invalid", `invalid agent ID "${agentId}"`);
    const friend = yield* registry.readFriend(friendName);
    const existing = yield* ledger.session(agentId);
    if (existing !== null && existing.taskId !== null) yield* ledger.conversation(existing.taskId);
    if (existing !== null && existing.friend !== friend.name) {
      return yield* failWith(
        "conflict",
        `session ${agentId} belongs to ${existing.friend}, not ${friend.name}`,
      );
    }
    const runtimeHost =
      existing !== null
        ? yield* requireHost(existing.host, `session ${agentId}`)
        : yield* runtime.host();
    const state = yield* runtime.inspect(agentId);
    if (state === null) {
      return yield* failWith("not-found", `no session ${agentId} exists on host ${runtimeHost}`);
    }
    const claim = yield* ledger.claim({
      scope: `attach:${friend.name}`,
      requestId: agentId,
      messageId: `attach-${agentId}`,
      now: host.now(),
      task: {
        kind: "attached",
        target: friend.name,
        friend: friend.name,
        parentId: null,
        prompt: "",
        agentId,
        host: runtimeHost,
        sessionMode: "existing",
      },
    });
    if (claim._tag === "Mismatch") {
      return yield* failWith(
        "conflict",
        `session ${agentId} is tracked as task #${claim.task.id} on host ${claim.task.host}, but the connected host is ${runtimeHost}`,
      );
    }
    if (claim._tag === "SessionBusy")
      return yield* failWith("conflict", unsettledMessage(claim.task));
    if (claim._tag === "Existing") {
      if (claim.receipt.status !== "delivered") {
        return yield* failWith(
          "conflict",
          `session ${agentId} is already being attached as task #${claim.task.id}`,
        );
      }
      const session = yield* ledger.session(agentId);
      return { task: claim.task, session, delivery: "already-sent" as Delivery };
    }
    yield* ledger.settleReceipt({
      scope: `attach:${friend.name}`,
      requestId: agentId,
      status: "delivered",
      detail: "attached an existing session; nothing was sent",
      now: host.now(),
    });
    const session = yield* ledger.linkSession({
      agentId,
      host: runtimeHost,
      friend: friend.name,
      model: state.model ?? friend.model,
      taskId: claim.task.id,
      origin: "linked",
      createdAt: host.now(),
    });
    const task = yield* ledger.updateTask(claim.task.id, { status: "running" }, host.now());
    return { task, session, delivery: "sent" as Delivery };
  });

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

export const listSessions = Effect.gen(function* () {
  const ledger = yield* Ledger;
  return yield* ledger.listSessions();
});

export type { FriendPaths };
