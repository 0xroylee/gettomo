import { Effect, Option, Result, Semaphore } from "effect";
import { settleMonitors, type MonitorRequestOutcome } from "./leader-monitors.ts";
import { delivered } from "./directory.ts";
import { FriendsError, failWith } from "./errors.ts";
import {
  EDIT_WORKERS_MESSAGE_PREFIX,
  isAdapterRequestId,
  sessionAccess,
  sessionLinkOrigin,
  taskKind,
  runState,
  status,
  type Decision,
  type GroupConfig,
  type GroupRun,
  type Task,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger, RunQueue } from "./ports.ts";
import {
  type Assignment,
  assignmentKey,
  DEFAULT_LIMIT,
  type WorkerResult,
  synthesisPrompt,
  delegatedPrompt,
} from "./prompts.ts";
import {
  assignmentAttempts,
  isCoordinatorTurn,
  latestAttempt,
  planMarkup,
  recordedConversation,
  recordedDecisions,
  recordedSynthesis,
  retryRequestId,
} from "./recorded-plan.ts";
import {
  AT_CAPACITY,
  type AssignmentReport,
  CANCELLED,
  collectDispatch,
  dispatch,
  type DispatchResult,
  existingOutcome,
  notesForWork,
  promptContextChars,
  requireHost,
  requireSessionRuntime,
  runtimeMismatch,
  textHash,
  type TurnReport as DispatchReport,
  type WaitOptions,
} from "./dispatch.ts";
import { checkName } from "./roster.ts";

type AssignmentEffect = Effect.Effect<
  AssignmentReport,
  FriendsError,
  FriendRegistry | AgentRuntime | HostEnv | Ledger
>;
const succeeded = (a: AssignmentReport) =>
  a.child?.error === null && a.child.task.status === "completed";
const liveWorkerStatuses: readonly Task["status"][] = ["dispatching", "running", "needs-attention"];
export const delegatedSlotStatuses: readonly Task["status"][] = [
  ...liveWorkerStatuses,
  "uncertain",
];

const assignmentRejectionReason = (
  item: Assignment,
  index: number,
  plan: readonly Assignment[],
  group: GroupConfig | undefined,
  leadFriend: string,
  cancelled: boolean,
) =>
  cancelled
    ? CANCELLED
    : !item.member || item.member.startsWith("capability:")
      ? `no free member of @${group?.name ?? "the group"} offers ${item.capability}`
      : item.member.startsWith("@")
        ? "groups cannot be assigned; delegation is one level deep"
        : item.member === leadFriend
          ? "the coordinator cannot assign work to itself"
          : group && !group.members.includes(item.member)
            ? `${item.member} is not a member of @${group.name}`
            : group && plan.findIndex((a) => a.member === item.member) !== index
              ? `duplicate assignment for ${item.member} in this turn`
              : null;

const matchingDecision = (prior: Decision | undefined, item: Assignment) =>
  prior?.member === item.member && prior.instructions === item.instructions ? prior : null;

// Manual links allow local inspection of a snapshot. Forwarding it requires evidence
// that it came from the assignment's original delivery.
const verifyWorkerResult = (member: string, task?: Task, group?: GroupConfig) =>
  Effect.gen(function* () {
    if (group && !group.members.includes(member))
      return Result.fail(
        new FriendsError({
          code: "conflict",
          message: member + " is no longer in the group. Results were not shared.",
        }),
      );
    if (
      !task ||
      task.kind !== "delegated" ||
      task.friend !== member ||
      task.status !== "completed" ||
      task.result === null
    )
      return Result.fail(
        new FriendsError({ code: "blocked", message: "Missing worker result for " + member }),
      );
    const ledger = yield* Ledger;
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (!delivered(task, receipt))
      return Result.fail(
        new FriendsError({
          code: "blocked",
          message: `Cannot verify the original delivery of worker task #${task.id}. Results were not shared.`,
        }),
      );
    return Result.succeed({ member, taskId: task.id, result: task.result } satisfies WorkerResult);
  });

const checkWorkerResults = (reports: readonly AssignmentReport[], group?: GroupConfig) =>
  Effect.gen(function* () {
    const inputs: WorkerResult[] = [];
    for (const report of reports) {
      const checked = yield* verifyWorkerResult(report.member, report.child?.task, group);
      if (checked._tag === "Failure") return Result.fail(checked.failure);
      inputs.push(checked.success);
    }
    return Result.succeed(inputs);
  });

const verifiedResults = (reports: readonly AssignmentReport[], group?: GroupConfig) =>
  Effect.flatMap(checkWorkerResults(reports, group), (checked) =>
    checked._tag === "Success" ? Effect.succeed(checked.success) : Effect.fail(checked.failure),
  );

const verifySynthesisInputs = <Lead, E>(
  turn: Task,
  reports: readonly AssignmentReport[],
  group: GroupConfig | undefined,
  readLead: Effect.Effect<Lead, E>,
) =>
  Effect.gen(function* () {
    if (
      group &&
      (group.lead !== turn.friend || reports.some((a) => !group.members.includes(a.member)))
    )
      return Result.fail(
        new FriendsError({
          code: "conflict",
          message: "Group membership changed before the final report.",
        }),
      );
    const lead = yield* readLead;
    const ledger = yield* Ledger;
    const receipt = yield* ledger.receipt(turn.requestScope, turn.requestId);
    if (!receipt || !delivered(turn, receipt))
      return Result.fail(
        new FriendsError({ code: "blocked", message: "Cannot verify the lead's original turn." }),
      );
    const checked = yield* checkWorkerResults(reports, group);
    return Result.map(checked, (inputs) => ({ lead, receipt, inputs }));
  });

// Cache each node per settlement. Dependents wait outside the semaphore, so a
// plan listing its last step first cannot starve the workers it depends on.
const remaining = (options: WaitOptions): WaitOptions => {
  if (!options.wait || options.deadlineMs === undefined) return options;
  const ms = options.deadlineMs - Date.now();
  return { ...options, wait: ms > 0, timeoutMs: Math.max(1, ms) };
};

const executePlan = (
  items: readonly Assignment[],
  run: (item: Assignment, index: number, deps: readonly AssignmentReport[]) => AssignmentEffect,
  options: WaitOptions,
) =>
  Effect.gen(function* () {
    const permits = yield* Semaphore.make(options.limit ?? DEFAULT_LIMIT);
    const jobs: AssignmentEffect[] = [];
    const byName = new Map(items.map((item, i) => [item.member, i]));
    for (const [index, item] of items.entries()) {
      const job: AssignmentEffect = Effect.gen(function* () {
        const deps = yield* Effect.forEach(
          item.dependsOn ?? [],
          (name) => jobs[byName.get(name)!]!,
        );
        const pending = deps.filter((a) => !succeeded(a));
        if (pending.length) {
          const blocked = pending.some(
            (a) =>
              a.outcome === "blocked" ||
              a.outcome === "rejected" ||
              a.child?.error ||
              a.child?.task.status === "failed" ||
              a.child?.task.status === "uncertain",
          );
          return {
            ordinal: index + 1,
            ...item,
            outcome: blocked ? ("blocked" as const) : ("waiting" as const),
            reason: "Prerequisites: " + pending.map((d) => d.member).join(", "),
            child: null,
          };
        }
        return yield* permits.withPermits(1)(
          Effect.gen(function* () {
            const report = yield* run(item, index, deps);
            if (!options.wait || !report.child || report.child.error) return report;
            const task = yield* collectDispatch(report.child, remaining(options));
            return { ...report, child: { ...report.child, task } };
          }),
        );
      });
      jobs.push(yield* Effect.cached(job));
    }
    // A failing sibling must not interrupt another worker after its claim.
    const results = yield* Effect.forEach(jobs, (job) => Effect.result(job), {
      concurrency: "unbounded",
    });
    const reports: AssignmentReport[] = [];
    for (const result of results) {
      if (result._tag === "Failure") return yield* Effect.fail(result.failure);
      reports.push(result.success);
    }
    return reports;
  });

const finalizeGroup = (turn: Task, reports: readonly AssignmentReport[], options: WaitOptions) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const group = yield* registry.readGroup(turn.target.slice(1));
    const checked = yield* verifySynthesisInputs(
      turn,
      reports,
      group,
      registry.readFriend(turn.friend),
    );
    if (checked._tag === "Failure") return yield* Effect.fail(checked.failure);
    const { lead, receipt, inputs } = checked.success;
    const final = yield* dispatch({
      onClaimed: options.onClaimed,
      scope: "synthesis:" + turn.id,
      requestId: "final",
      kind: "synthesis",
      target: turn.target,
      friend: lead,
      parentId: turn.id,
      prompt: "Summarize the worker results for task #" + turn.id,
      wire: synthesisPrompt(turn.prompt, inputs, yield* promptContextChars),
      access: "read-only",
      session: {
        mode: "existing",
        host: turn.host,
        agentId: turn.agentId,
        expectedMessageId: receipt.messageId,
        ...(turn.result ? { synthesisReply: turn.result } : {}),
      },
    });
    if (final.error) return final;
    return { ...final, task: yield* collectDispatch(final, remaining(options)) };
  });

const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9-]+/u)
      .filter(Boolean),
  );

/** Members offering a capability, in roster order. The lead never takes assignments. */
export const capableMembers = (group: GroupConfig, capability: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const found: string[] = [];
    for (const member of group.members) {
      if (member === group.lead) continue;
      const profile = yield* registry.readFriend(member);
      if (tokens(profile.preset + " " + profile.description).has(capability)) found.push(member);
    }
    return found;
  });

/**
 * Turns capability assignments into members. A slot keeps the member in its decision, which
 * the ledger records atomically with the slot's first claim. Only an undecided slot picks a
 * member, the first capable one not already used, so roster or description changes never move
 * work that may have been sent. `dependsOn` is rewritten to member names.
 */
export const resolvePlan = (
  items: readonly Assignment[],
  group: GroupConfig,
  stored: ReadonlyMap<number, Decision>,
) =>
  Effect.gen(function* () {
    const used = new Set(items.filter((a) => !a.capability).map((a) => a.member));
    for (const [index, item] of items.entries()) {
      const prior = stored.get(index + 1);
      if (item.capability && prior?.instructions === item.instructions) used.add(prior.member);
    }
    const resolved: Assignment[] = [];
    for (const [index, item] of items.entries()) {
      if (!item.capability) {
        resolved.push(item);
        continue;
      }
      const prior = stored.get(index + 1);
      let member = prior?.instructions === item.instructions ? prior.member : "";
      if (!member) {
        member = (yield* capableMembers(group, item.capability)).find((m) => !used.has(m)) ?? "";
        if (member) used.add(member);
      }
      resolved.push({ ...item, member: member || "capability:" + item.capability });
    }
    const keys = new Map(items.map((a, i) => [assignmentKey(a), resolved[i]!.member]));
    return resolved.map((a) =>
      a.dependsOn ? { ...a, dependsOn: a.dependsOn.map((d) => keys.get(d) ?? d) } : a,
    );
  });

/** Scope of a queued run's lead request. No other caller's request ID can land in it. */
export const runScope = (group: string) => "run:@" + group;

/**
 * The queued run that owns a group conversation, found by its lead request in the queue's own
 * scope. Its limit, directory, cancellation and final report apply to every caller that settles
 * the conversation: `run step`, a bare `resume`, Slack or the daemon. An unreadable run that
 * might own it blocks the settle.
 */
const owningRun = (root: Task) =>
  Effect.gen(function* () {
    if (root.requestScope !== "run:" + root.target || !root.requestId.startsWith("run:"))
      return null;
    const queue = yield* Effect.serviceOption(RunQueue);
    if (Option.isNone(queue)) return null;
    const entries = yield* queue.value.list();
    const requestId = root.requestId.slice("run:".length);
    for (const entry of entries)
      if (
        entry._tag === "Run" &&
        entry.run.requestId === requestId &&
        "@" + entry.run.group === root.target
      )
        return entry.run;
    if (entries.some((entry) => entry._tag === "UnreadableRun"))
      return yield* failWith(
        "blocked",
        `task #${root.id} may belong to an unreadable queued run; repair runs.db before continuing it.`,
      );
    return null;
  });

// External coordinator state can stop settlement without invalidating the task history.
const coordinatorUnavailable = Symbol("coordinator unavailable");

const readCoordinatorConfig = <A, R>(operation: Effect.Effect<A, FriendsError, R>) =>
  Effect.catch(
    operation,
    (error): Effect.Effect<never, FriendsError | typeof coordinatorUnavailable> =>
      error.code === "blocked" || error.code === "not-found" || error.code === "conflict"
        ? Effect.fail(coordinatorUnavailable)
        : Effect.fail(error),
  );

const assignmentRequestId = (item: Assignment, inputs: readonly WorkerResult[]) =>
  `${item.member}:${textHash(
    inputs.length
      ? JSON.stringify([item.instructions, inputs.map((input) => input.taskId)])
      : item.instructions,
  )}`;

/** Read-only projection of the coordinator's recorded work and possible next actions. */
export const coordinatorPlanState = (
  turn: Task,
  conversationRoot: Task,
): Effect.Effect<"waiting" | "blocked" | null, FriendsError, Ledger> =>
  Effect.gen(function* () {
    const parsed = planMarkup(turn);
    if (parsed._tag === "Malformed") return "blocked";
    if (parsed._tag === "None") return null;
    const ledger = yield* Ledger;
    const owner = yield* readCoordinatorConfig(owningRun(conversationRoot));
    const cancelled = owner?.state === "cancelled";
    const synthesize =
      !cancelled &&
      (Boolean(parsed.synthesize) ||
        owner !== null ||
        (conversationRoot.requestScope === "run:" + conversationRoot.target &&
          conversationRoot.requestId.startsWith("run:")));
    const stored = yield* recordedDecisions(turn.id);
    const { root, tasks } = yield* ledger.conversation(turn.id);
    const { byId, assignedWorker } = yield* recordedConversation({ root, tasks });
    const children = tasks.filter((task) => task.parentId === turn.id);
    const synthesis = synthesize ? recordedSynthesis(children, turn.id) : null;
    const attempts = yield* Effect.forEach(parsed.assignments, (_, index) => {
      const decision = stored.get(index + 1);
      return decision?.outcome === "assigned" ? assignedWorker(decision) : Effect.succeed(null);
    });
    if (
      attempts.every((attempt) => attempt?.worker.status === "completed") &&
      (!synthesize || !parsed.assignments.length || synthesis?.status === "completed")
    )
      return null;

    const registry = Option.getOrUndefined(yield* Effect.serviceOption(FriendRegistry));
    const group = registry
      ? yield* readCoordinatorConfig(registry.readGroup(turn.target.slice(1)))
      : undefined;
    const groupViable = group === undefined || group.lead === turn.friend;
    const plan =
      group && registry
        ? yield* readCoordinatorConfig(
            Effect.provideService(
              resolvePlan(parsed.assignments, group, stored),
              FriendRegistry,
              registry,
            ),
          )
        : parsed.assignments;
    const jobs: Effect.Effect<
      AssignmentReport,
      FriendsError | typeof coordinatorUnavailable,
      Ledger
    >[] = [];
    const byKey = new Map(parsed.assignments.map((item, index) => [assignmentKey(item), index]));
    for (const [index, raw] of parsed.assignments.entries()) {
      const item = plan[index]!;
      const ordinal = index + 1;
      const job = Effect.gen(function* (): Effect.fn.Return<
        AssignmentReport,
        FriendsError | typeof coordinatorUnavailable,
        Ledger
      > {
        const unavailable = !groupViable;
        const prior = stored.get(ordinal);
        const decided = group && !unavailable ? matchingDecision(prior, item) : (prior ?? null);
        const reason = unavailable
          ? "Group or assignment unavailable."
          : assignmentRejectionReason(item, index, plan, group, turn.friend, cancelled);
        const noChild = (outcome: "blocked" | "rejected" | "waiting") =>
          ({ ...item, ordinal, outcome, reason, child: null }) satisfies AssignmentReport;
        const deps = yield* Effect.forEach(raw.dependsOn ?? [], (key) => jobs[byKey.get(key)!]!);
        if (!deps.every(succeeded)) return noChild("blocked");
        if (decided?.outcome === "rejected" || (reason !== null && !decided))
          return noChild("rejected");

        const attempt = decided ? attempts[index] : null;
        const readInputs = !attempt || (reason === null && attempt.first.id === attempt.worker.id);
        if (readInputs) {
          if (registry) {
            const profile = yield* readCoordinatorConfig(
              Effect.catchIf(
                registry.readFriend(item.member),
                (error) => error.code === "not-found",
                () => Effect.succeed(null),
              ),
            );
            if (!profile) return noChild("rejected");
          }
          const inputs = yield* checkWorkerResults(deps, group);
          if (inputs._tag === "Failure") return noChild("blocked");
          if (!attempt && turn.id !== root.id) {
            const receipt = yield* ledger.receipt(
              "delegate:" + root.id,
              assignmentRequestId(item, inputs.success),
            );
            const previous = receipt && byId.get(receipt.taskId);
            if (
              receipt &&
              previous &&
              previous.parentId !== turn.id &&
              !(receipt.status === "failed" && !receipt.messageId.startsWith("friends-retry-"))
            )
              return noChild("rejected");
          }
        }
        if (!attempt) return noChild("waiting");
        const { worker, first } = attempt;
        const receipt = yield* ledger.receipt(worker.requestScope, worker.requestId);
        const child = receipt
          ? existingOutcome(worker, receipt)
          : { task: worker, delivery: "uncertain" as const, error: null };
        return {
          ...item,
          member: worker.id === first.id ? item.member : worker.friend,
          ordinal,
          outcome: "assigned",
          reason: null,
          child,
        };
      });
      jobs.push(yield* Effect.cached(job));
    }
    const reports = yield* Effect.forEach(jobs, (job) => job);
    if (attempts.some((attempt) => attempt && liveWorkerStatuses.includes(attempt.worker.status)))
      return "waiting";

    const occupiedSlots = children.filter(
      (child) => child.kind === "delegated" && delegatedSlotStatuses.includes(child.status),
    ).length;
    if (owner) {
      if (
        children.some((child) => child.status === "uncertain") ||
        reports.some(
          ({ child }) => child?.task.status === "uncertain" || child?.delivery === "uncertain",
        )
      )
        return "blocked";
      if (owner.state === "uncertain") {
        for (const task of tasks) {
          if (task.status === "uncertain") return "blocked";
          const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
          if (!receipt || receipt.status === "uncertain" || receipt.status === "sending")
            return "blocked";
        }
      }
    }
    if (
      reports.some((report) => report.outcome === "waiting") &&
      occupiedSlots < (owner?.limit ?? DEFAULT_LIMIT)
    )
      return "waiting";
    if (!reports.every(succeeded)) return "blocked";
    if (!synthesize || !reports.length) return null;
    if (synthesis?.status === "completed") return null;
    if (synthesis?.status === "failed" || synthesis?.status === "uncertain") return "blocked";
    if (!groupViable) return "blocked";
    const inputs = yield* verifySynthesisInputs(
      turn,
      reports,
      group,
      registry ? readCoordinatorConfig(registry.readFriend(turn.friend)) : Effect.succeed(null),
    );
    return inputs._tag === "Success" ? "waiting" : "blocked";
  }).pipe(
    Effect.catch((error) =>
      error === coordinatorUnavailable ? Effect.succeed("blocked" as const) : Effect.fail(error),
    ),
  );

/**
 * Settles a coordinator turn. A queued run that owns the conversation settles it in the run's
 * directory, so its workers and project notes never depend on the caller's checkout.
 */
const settleAssignments = (turn: Task, requested: WaitOptions) =>
  Effect.gen(function* () {
    const host = yield* HostEnv;
    if (planMarkup(turn)._tag !== "Found") return yield* settleIn(turn, requested, null);
    const { root } = yield* (yield* Ledger).conversation(turn.id);
    const owner = yield* owningRun(root);
    const settle = settleIn(turn, requested, owner);
    return owner !== null && owner.cwd !== host.cwd
      ? yield* Effect.provideService(settle, HostEnv, { ...host, cwd: owner.cwd })
      : yield* settle;
  });

/** Validates a coordinator's assignments and dispatches each valid one exactly once. */
const settleIn = (turn: Task, requested: WaitOptions, owner: GroupRun | null) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const ledger = yield* Ledger;
    const host = yield* HostEnv;
    const parsed = planMarkup(turn);
    if (parsed._tag === "None") return { assignments: [], problem: null, cancelled: false };
    if (parsed._tag === "Malformed")
      return { assignments: [], problem: parsed.reason, cancelled: false };
    // Integrity guard: every task, receipt, session link and decision of the conversation
    // must be readable before any member is contacted.
    const { root } = yield* ledger.conversation(turn.id);
    // A queued run's cap, cancellation and final report hold whoever settles it.
    const cancelled = owner?.state === "cancelled";
    const options: WaitOptions =
      owner === null ? requested : { ...requested, limit: owner.limit, synthesize: true };
    // Both resume and request replay can dispatch new work for a recorded plan.
    if (parsed.assignments.length || parsed.monitors?.length || requested.editWorkers)
      yield* requireSessionRuntime(turn.agentId);
    yield* requireHost(turn.host, `task #${turn.id}`);
    // Neither a recorded grant nor a caller flag alone may authorize an editable dispatch.
    const leadReceipt = yield* ledger.receipt(turn.requestScope, turn.requestId);
    const editable = leadReceipt?.messageId.startsWith(EDIT_WORKERS_MESSAGE_PREFIX) ?? false;
    if (editable !== Boolean(requested.editWorkers))
      return yield* failWith(
        "conflict",
        "Repeat the original --edit-workers setting to collect this team request.",
      );
    if (editable) {
      const runtime = yield* AgentRuntime;
      const session = yield* ledger.session(turn.agentId);
      if (
        owner ||
        root.id !== turn.id ||
        turn.kind !== taskKind.group ||
        turn.requestScope !== "ask:" + turn.target ||
        isAdapterRequestId(turn.requestId) ||
        !delivered(turn, leadReceipt) ||
        !runtime.editing ||
        session?.origin !== sessionLinkOrigin.created ||
        session.taskId !== turn.id ||
        session.host !== turn.host ||
        session.friend !== turn.friend
      )
        return yield* failWith("blocked", "Cannot verify the original local team request.");
      const state = yield* runtime.inspect(turn.agentId);
      if (
        state?.agentId !== turn.agentId ||
        state.cwd !== host.cwd ||
        state.access === sessionAccess.edit
      )
        return yield* failWith(
          "conflict",
          "Collect editable workers from the leader's original directory.",
        );
    }
    // A stored decision is authoritative: settling the turn again reports the same outcome.
    const stored = yield* recordedDecisions(turn.id);
    const plan = yield* resolvePlan(
      parsed.assignments,
      yield* registry.readGroup(turn.target.slice(1)),
      stored,
    );
    const notes = yield* notesForWork;
    const budget = yield* promptContextChars;
    // One claim per member and instruction text across the whole conversation, so turns
    // settled at the same time (or again) cannot dispatch the same assignment twice.
    const scope = `delegate:${root.id}`;

    const run = (
      item: Assignment,
      index: number,
      deps: readonly AssignmentReport[],
    ): AssignmentEffect =>
      Effect.gen(function* () {
        const ordinal = index + 1;
        const group = yield* registry.readGroup(turn.target.slice(1));
        if (group.lead !== turn.friend)
          return yield* failWith("conflict", "The group lead changed. Start a new group request.");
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
        // A cancelled run sends nothing more: undecided slots are cancelled, decided ones are
        // reported as they are.
        const reason = assignmentRejectionReason(item, index, plan, group, turn.friend, cancelled);
        const decided = matchingDecision(stored.get(ordinal), item);
        if (decided?.outcome === "rejected") {
          return {
            ordinal,
            ...item,
            outcome: "rejected" as const,
            reason: decided.reason ?? "rejected",
            child: null,
          };
        }
        const reject = (why: string) =>
          Effect.gen(function* () {
            yield* record({ outcome: "rejected", reason: why, childTaskId: null });
            return { ordinal, ...item, outcome: "rejected" as const, reason: why, child: null };
          });
        // An owner retry replaces a failed attempt. Report the latest one, possibly by another member.
        const latest = (child: DispatchResult) =>
          Effect.gen(function* () {
            const task = yield* latestAttempt(child.task);
            if (task.id === child.task.id)
              return { ordinal, ...item, outcome: "assigned" as const, reason: null, child };
            const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
            const next: DispatchResult =
              receipt === null
                ? { task, delivery: "uncertain", error: null }
                : receipt.status === "failed"
                  ? {
                      task,
                      delivery: "failed",
                      error: new FriendsError({
                        code: "rejected",
                        message: `retry task #${task.id} was not delivered: ${receipt.detail ?? "failed"}`,
                      }),
                    }
                  : existingOutcome(task, receipt);
            return {
              ordinal,
              ...item,
              member: task.friend,
              outcome: "assigned" as const,
              reason: null,
              child: next,
            };
          });
        if (reason !== null && decided === null) {
          return yield* reject(reason);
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
          return yield* latest(child);
        }
        if (decided?.childTaskId) {
          // A replaced attempt is never reclaimed, even when its delivery definitely failed.
          const first = yield* ledger.getTask(decided.childTaskId);
          if ((yield* latestAttempt(first)).id !== first.id)
            return yield* latest({ task: first, delivery: "already-sent", error: null });
        }
        const worker = yield* Effect.result(registry.readFriend(item.member));
        if (worker._tag === "Failure") {
          // An unreadable worker file blocks the turn (AF-02) instead of becoming a decision.
          if (worker.failure.code === "blocked") return yield* Effect.fail(worker.failure);
          return yield* reject(worker.failure.message);
        }
        const profile = worker.success;
        const inputs = yield* verifiedResults(deps, group);
        const sent = yield* Effect.result(
          dispatch({
            onClaimed: options.onClaimed,
            scope,
            requestId: assignmentRequestId(item, inputs),
            kind: "delegated",
            target: item.member,
            friend: profile,
            parentId: turn.id,
            prompt: item.instructions,
            wire: delegatedPrompt(
              profile,
              turn.friend,
              group.name,
              item.instructions,
              inputs,
              notes,
              budget,
            ),
            access: editable ? sessionAccess.edit : sessionAccess.readOnly,
            ...(editable ? { messageId: EDIT_WORKERS_MESSAGE_PREFIX + host.newId() } : {}),
            session: { mode: "new" },
            guard: {
              taskId: turn.id,
              ordinal,
              coordinator: turn.friend,
              limit: options.limit ?? DEFAULT_LIMIT,
            },
          }),
        );
        if (sent._tag === "Failure") {
          if (sent.failure.message.startsWith(AT_CAPACITY))
            return {
              ordinal,
              ...item,
              outcome: "waiting" as const,
              reason: `${AT_CAPACITY} (limit ${options.limit ?? DEFAULT_LIMIT})`,
              child: null,
            };
          if (sent.failure.message !== CANCELLED) return yield* Effect.fail(sent.failure);
          return { ordinal, ...item, outcome: "rejected" as const, reason: CANCELLED, child: null };
        }
        const child = sent.success;
        // Owned by an earlier turn and not attempted by this call: a repeat, not new work.
        const attempted = child.delivery === "sent" || child.delivery === "failed";
        if (decided === null && child.task.parentId !== turn.id && !attempted) {
          return yield* reject(
            child.delivery === "already-sent"
              ? `${item.member} already received this assignment as task #${child.task.id} in an earlier turn`
              : child.delivery === "in-progress"
                ? `this assignment is already being sent to ${item.member} as task #${child.task.id} by an earlier turn`
                : `delivery of this assignment to ${item.member} as task #${child.task.id} in an earlier turn is unconfirmed; run 'gettomo resume ${child.task.id}'`,
          );
        }
        yield* record({ outcome: "assigned", reason: null, childTaskId: child.task.id });
        return yield* latest(child);
      });

    const reports = yield* executePlan(plan, run, options);
    const synthesize = !cancelled && (!!parsed.synthesize || options.synthesize === true);
    if (!synthesize || !reports.length || !reports.every(succeeded))
      return {
        assignments: reports,
        cancelled,
        problem: null,
        synthesisRequested: synthesize && reports.length > 0,
      };
    const synthesis = yield* finalizeGroup(turn, reports, options);
    return { assignments: reports, cancelled, problem: null, synthesis, synthesisRequested: true };
  });

export interface TurnReport extends DispatchReport {
  readonly monitors?: readonly MonitorRequestOutcome[];
}

const monitorReport = (lead: Task, cancelled?: boolean) =>
  Effect.gen(function* () {
    const plan = planMarkup(lead);
    if (lead.status !== status.completed || plan._tag === "None" || !plan.monitors?.length)
      return {};
    // Direct synthesis collection skips the lead’s run, runtime and host checks in settleIn.
    const direct = cancelled === undefined;
    if (direct) {
      const { root } = yield* (yield* Ledger).conversation(lead.id);
      cancelled = (yield* owningRun(root))?.state === runState.cancelled;
    }
    let rejection =
      plan._tag === "Malformed"
        ? "the plan was rejected"
        : cancelled
          ? "the run was cancelled"
          : undefined;
    if (direct && !rejection) {
      if (yield* runtimeMismatch(lead.agentId)) rejection = "the leader belongs to another runtime";
      else {
        const checked = yield* Effect.result(requireHost(lead.host, `task #${lead.id}`));
        if (checked._tag === "Failure") rejection = "could not verify the leader's host";
      }
    }
    return { monitors: yield* settleMonitors(lead.id, plan.monitors, rejection) };
  });

export const finishTurn = (dispatched: DispatchResult, options: WaitOptions) =>
  Effect.gen(function* () {
    const report = options.editWorkers ? { ...dispatched, editWorkers: true as const } : dispatched;
    if (dispatched.error !== null) {
      return { ...report, assignments: [], assignmentProblem: null } satisfies TurnReport;
    }
    const timed = options;
    const task = yield* collectDispatch(dispatched, remaining(timed));
    if (
      isCoordinatorTurn(task) &&
      task.status === "completed" &&
      (!timed.wait || remaining(timed).wait)
    ) {
      const settled = yield* settleAssignments(task, timed);
      return {
        ...report,
        task,
        ...("synthesis" in settled ? { synthesis: settled.synthesis } : {}),
        ...("synthesisRequested" in settled
          ? { synthesisRequested: settled.synthesisRequested }
          : {}),
        assignments: settled.assignments,
        assignmentProblem: settled.problem,
        ...(yield* monitorReport(task, settled.cancelled)),
      } satisfies TurnReport;
    }
    if (task.kind === taskKind.synthesis && task.parentId !== null) {
      const lead = yield* (yield* Ledger).getTask(task.parentId);
      return {
        ...report,
        task,
        assignments: [],
        assignmentProblem: null,
        ...(yield* monitorReport(lead)),
      } satisfies TurnReport;
    }
    return { ...report, task, assignments: [], assignmentProblem: null } satisfies TurnReport;
  });

// ---------------------------------------------------------------------------
// Group plans: progress, cancellation and owner retries

export type SlotState =
  | "ready"
  | "waiting"
  | "blocked"
  | "sending"
  | "running"
  | "needs-attention"
  | "completed"
  | "failed"
  | "uncertain"
  | "rejected"
  | "cancelled";

export interface PlanSlot {
  readonly ordinal: number;
  readonly key: string;
  /** Who runs the latest attempt. */
  readonly member: string;
  /** The member chosen by the plan; `dependsOn` uses these names. */
  readonly planned: string;
  readonly capability: string | null;
  readonly dependsOn: readonly string[];
  readonly instructions: string;
  readonly state: SlotState;
  /** The latest attempt; earlier attempts are in `attempts`. */
  readonly taskId: number | null;
  readonly attempts: readonly number[];
  readonly reason: string | null;
}

export interface PlanView {
  readonly lead: Task;
  readonly problem: string | null;
  readonly slots: readonly PlanSlot[];
  readonly synthesis: Task | null;
  readonly synthesisRequested: boolean;
}

const slotState = (task: Task): SlotState =>
  task.status === "dispatching" ? "sending" : task.status;

/** Projects a ledger-only `PlanView` and its conversation tasks into a `TurnReport`. */
export const turnReportFromPlan = (plan: PlanView, tasks: ReadonlyArray<Task>): TurnReport => {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return {
    task: plan.lead,
    delivery: "sent",
    error: null,
    assignmentProblem: plan.problem,
    ...(plan.synthesis
      ? { synthesis: { task: plan.synthesis, delivery: "sent", error: null } }
      : {}),
    ...(plan.synthesisRequested ? { synthesisRequested: true } : {}),
    assignments: plan.slots.map((slot): AssignmentReport => {
      const childTask = slot.taskId !== null ? byId.get(slot.taskId) : undefined;
      return {
        ordinal: slot.ordinal,
        member: slot.member,
        ...(slot.capability ? { capability: slot.capability } : {}),
        instructions: slot.instructions,
        ...(slot.dependsOn.length ? { dependsOn: slot.dependsOn } : {}),
        outcome:
          slot.state === "cancelled" || slot.state === "rejected"
            ? "rejected"
            : slot.state === "waiting" || slot.state === "ready"
              ? "waiting"
              : childTask
                ? "assigned"
                : "blocked",
        reason: slot.state === "cancelled" ? CANCELLED : slot.reason,
        child: childTask ? { task: childTask, delivery: "sent", error: null } : null,
      };
    }),
  };
};

/** Reads a lead turn's plan from the ledger only. No runtime call, no send. */
export const planView = (leadId: number, options: { readonly synthesize?: boolean } = {}) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const registry = yield* FriendRegistry;
    const { tasks } = yield* ledger.conversation(leadId);
    const lead = tasks.find((t) => t.id === leadId)!;
    const synthesis = recordedSynthesis(tasks, leadId);
    const empty = { lead, slots: [], synthesis, synthesisRequested: false };
    if (!isCoordinatorTurn(lead) || lead.status !== "completed")
      return { ...empty, problem: null } satisfies PlanView;
    const parsed = planMarkup(lead);
    if (parsed._tag !== "Found")
      return {
        ...empty,
        problem: parsed._tag === "Malformed" ? parsed.reason : null,
      } satisfies PlanView;
    const stored = yield* recordedDecisions(leadId);
    const group = yield* registry.readGroup(lead.target.slice(1));
    const plan = yield* resolvePlan(parsed.assignments, group, stored);
    const slots: PlanSlot[] = [];
    for (const [index, item] of plan.entries()) {
      const decision = stored.get(index + 1);
      const original = parsed.assignments[index]!;
      let state: SlotState;
      let taskId: number | null = null;
      const attempts: number[] = [];
      let member = item.member;
      // The ledger records a slot's decision together with its first claim.
      const childId = decision?.childTaskId ?? null;
      if (decision?.outcome === "rejected")
        state = decision.reason === CANCELLED ? "cancelled" : "rejected";
      else if (childId) {
        const chain = yield* assignmentAttempts(yield* ledger.getTask(childId));
        attempts.push(...chain.map((task) => task.id));
        const last = chain.at(-1)!;
        taskId = last.id;
        member = last.friend;
        state = slotState(last);
      } else {
        const deps = (item.dependsOn ?? []).map((d) => slots.find((s) => s.planned === d));
        state = deps.some(
          (d) =>
            !d ||
            !["completed", "waiting", "ready", "running", "sending", "needs-attention"].includes(
              d.state,
            ),
        )
          ? "blocked"
          : deps.every((d) => d!.state === "completed")
            ? "ready"
            : "waiting";
      }
      slots.push({
        ordinal: index + 1,
        key: assignmentKey(original),
        member,
        planned: item.member,
        capability: item.capability ?? null,
        dependsOn: item.dependsOn ?? [],
        instructions: item.instructions,
        state,
        taskId,
        attempts,
        reason: decision?.reason ?? null,
      });
    }
    return {
      lead,
      problem: null,
      slots,
      synthesis,
      synthesisRequested: !!parsed.synthesize || options.synthesize === true,
    } satisfies PlanView;
  });

const findSlot = (view: PlanView, key: string) => {
  const slot = view.slots.find((s) => s.key === key) ?? view.slots.find((s) => s.member === key);
  return slot
    ? Effect.succeed(slot)
    : failWith(
        "not-found",
        `task #${view.lead.id} has no planned assignment for "${key}". Run 'gettomo run show' to see the plan.`,
      );
};

/** Cancels assignments that have not been sent. A running turn is never interrupted. */
export const cancelPlan = (leadId: number, key?: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const host = yield* HostEnv;
    const view = yield* planView(leadId);
    const targets = key === undefined ? view.slots : [yield* findSlot(view, key)];
    const cancelled: number[] = [];
    const kept: { ordinal: number; member: string; state: SlotState; taskId: number | null }[] = [];
    for (const slot of targets) {
      const outcome = yield* ledger.cancelAssignment({
        taskId: leadId,
        ordinal: slot.ordinal,
        coordinator: view.lead.friend,
        member: slot.member,
        instructions: slot.instructions,
        outcome: "rejected",
        reason: CANCELLED,
        childTaskId: null,
        createdAt: host.now(),
      });
      if (outcome._tag === "Cancelled") cancelled.push(slot.ordinal);
      else
        kept.push({
          ordinal: slot.ordinal,
          member: slot.member,
          state:
            outcome._tag === "Decided" && outcome.decision.outcome === "rejected"
              ? outcome.decision.reason === CANCELLED
                ? "cancelled"
                : "rejected"
              : slot.state === "ready" || slot.state === "waiting" || slot.state === "blocked"
                ? "sending"
                : slot.state,
          taskId: outcome._tag === "Dispatched" ? outcome.task.id : slot.taskId,
        });
    }
    if (key !== undefined && !cancelled.length) {
      const k = kept[0]!;
      if (k.state !== "cancelled")
        return yield* failWith(
          "conflict",
          `${k.member} already has ${k.taskId ? "task #" + k.taskId : "a decision"} (${k.state}); only unsent work can be cancelled. Manage a running turn in its host.`,
        );
    }
    return { lead: leadId, cancelled, kept };
  });

export interface RetryOptions {
  /**
   * Identifies the owner's request. Repeating it returns the attempt it made, even if that
   * attempt has failed since, so a lost reply never starts a second replacement.
   */
  readonly requestId?: string | undefined;
  /** Most assignments of the turn in flight; the replacement waits for a free slot. */
  readonly limit?: number | undefined;
}

/**
 * Starts a replacement for an assignment whose latest attempt definitely failed, optionally
 * on another capable member. An unconfirmed delivery is never replayed. Repeating the same
 * retry returns the same task; a different retry of the same attempt is refused.
 */
export const retryPlan = (leadId: number, key: string, to?: string, options: RetryOptions = {}) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const registry = yield* FriendRegistry;
    const view = yield* planView(leadId);
    const leadReceipt = yield* ledger.receipt(view.lead.requestScope, view.lead.requestId);
    if (leadReceipt?.messageId.startsWith(EDIT_WORKERS_MESSAGE_PREFIX))
      return yield* failWith("conflict", "Start a new team request to replace an editable worker.");
    const marker =
      options.requestId === undefined
        ? undefined
        : `friends-retry-${textHash(`${leadId}:${options.requestId}`)}`;
    if (marker !== undefined) {
      // The same owner request already made an attempt: report it, whatever happened since,
      // before resolving the key, which a reassignment may have moved to another member.
      for (const made of view.slots) {
        for (const [index, id] of made.attempts.entries()) {
          if (index === 0) continue;
          const attempt = yield* ledger.getTask(id);
          const receipt = yield* ledger.receipt(attempt.requestScope, attempt.requestId);
          if (receipt?.messageId !== marker) continue;
          // The key may name the slot or any member that held it.
          const names: string[] = [made.key, made.planned, made.member];
          for (const prior of made.attempts) names.push((yield* ledger.getTask(prior)).friend);
          if (!names.includes(key) || (to ?? attempt.friend) !== attempt.friend)
            return yield* failWith(
              "conflict",
              `request "${options.requestId}" already retried task #${made.attempts[index - 1]} on ${attempt.friend}; nothing was sent.`,
            );
          return {
            retried: made.attempts[index - 1]!,
            member: attempt.friend,
            result: existingOutcome(attempt, receipt),
          };
        }
      }
    }
    const slot = yield* findSlot(view, key);
    if (slot.taskId === null)
      return yield* failWith(
        "conflict",
        `${slot.member} has no attempt to retry (${slot.state}). Cancelled, rejected and unsent work is not retried.`,
      );
    const latest = yield* ledger.getTask(slot.taskId);
    const receipt = yield* ledger.receipt(latest.requestScope, latest.requestId);
    // Repeating a retry, for example after a lost acknowledgement, reports the same attempt.
    const predecessor = slot.attempts.at(-2);
    if (
      predecessor !== undefined &&
      latest.status !== "failed" &&
      (to ?? latest.friend) === latest.friend
    )
      return {
        retried: predecessor,
        member: latest.friend,
        result:
          receipt === null
            ? ({ task: latest, delivery: "uncertain", error: null } satisfies DispatchResult)
            : existingOutcome(latest, receipt),
      };
    const existing = yield* ledger.receipt(latest.requestScope, retryRequestId(latest.id));
    if (!existing) {
      if (
        latest.status !== "failed" ||
        (receipt?.status !== "failed" && receipt?.status !== "delivered")
      )
        return yield* failWith(
          latest.status === "uncertain" ||
            receipt?.status === "uncertain" ||
            receipt?.status === "sending"
            ? "uncertain"
            : "conflict",
          `task #${latest.id} is ${latest.status} (delivery ${receipt?.status ?? "unknown"}); only a definite failure can be retried. An unconfirmed delivery is never replayed: run 'gettomo resume ${latest.id}' to check it.`,
        );
    }
    const group = yield* registry.readGroup(view.lead.target.slice(1));
    if (group.lead !== view.lead.friend)
      return yield* failWith("conflict", "The group lead changed. Start a new group request.");
    const member = to ?? latest.friend;
    yield* checkName("friend", member);
    if (member === group.lead || !group.members.includes(member))
      return yield* failWith("invalid", `${member} is not a worker of @${group.name}`);
    if (slot.capability && !(yield* capableMembers(group, slot.capability)).includes(member))
      return yield* failWith("invalid", `${member} does not offer ${slot.capability}`);
    const profile = yield* registry.readFriend(member);
    // Prerequisites are already verified results; collect their latest attempts again.
    const deps: AssignmentReport[] = [];
    for (const name of slot.dependsOn) {
      const dep = view.slots.find((s) => s.planned === name);
      const task = dep?.taskId ? yield* ledger.getTask(dep.taskId) : null;
      deps.push({
        ordinal: dep?.ordinal ?? 0,
        member: task?.friend ?? name,
        instructions: dep?.instructions ?? "",
        outcome: "assigned",
        reason: null,
        child: task ? { task, delivery: "already-sent", error: null } : null,
      });
    }
    const inputs = yield* verifiedResults(deps, group);
    const notes = yield* notesForWork;
    const budget = yield* promptContextChars;
    const result = yield* dispatch({
      scope: latest.requestScope,
      requestId: retryRequestId(latest.id),
      kind: "delegated",
      target: member,
      friend: profile,
      parentId: leadId,
      prompt: latest.prompt,
      wire: delegatedPrompt(
        profile,
        view.lead.friend,
        group.name,
        latest.prompt,
        inputs,
        notes,
        budget,
      ),
      access: "read-only",
      session: { mode: "new" },
      ...(marker === undefined ? {} : { messageId: marker }),
      guard: {
        taskId: leadId,
        ordinal: slot.ordinal,
        coordinator: view.lead.friend,
        retryOf: latest.id,
        limit: options.limit,
      },
    }).pipe(
      Effect.mapError((error) =>
        error.code === "conflict" && error.message.includes("different request")
          ? new FriendsError({
              code: "conflict",
              message: `task #${latest.id} was already retried with different settings; nothing was sent. Run 'gettomo run show' to see the attempt.`,
            })
          : error,
      ),
    );
    return { retried: latest.id, member, result };
  });
