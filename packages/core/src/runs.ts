import { reconcile } from "./dispatch.ts";
import { planMarkup } from "./recorded-plan.ts";
import { parseTarget } from "./target.ts";
import { Effect } from "effect";
import { failWith } from "./errors.ts";
import { type GroupRun, retiredRuntime, orcaWorkRemoved, type RunState } from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger, RunQueue } from "./ports.ts";
import { DEFAULT_LIMIT } from "./prompts.ts";
import {
  ask,
  cancelPlan,
  checkLimit,
  type PlanView,
  planView,
  resume,
  retryPlan,
  runScope,
  type TurnReport,
} from "./service.ts";

/** A run's lead request. Unique per run, so a restart finds the same task instead of sending again. */
export const leadRequestId = (run: GroupRun) => "run:" + run.requestId;

export const SDK_PREFIX = "sdk:";

export interface SubmitRun {
  /** Accept only exact replays for IDs in this namespace. */
  readonly reservedPrefix?: string;
  readonly group: string;
  readonly prompt: string;
  readonly limit?: number | undefined;
  readonly requestId?: string | undefined;
}

/** A host or roster change alone cannot be fixed by restoring the original request. */
export const runInputsDiffer = (input: SubmitRun, run: GroupRun) =>
  input.group !== "@" + run.group ||
  input.prompt !== run.prompt ||
  (input.limit ?? DEFAULT_LIMIT) !== run.limit;

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;

/** Queues a group request for the coordinator. Nothing is sent. */
export const trySubmitRun = (input: SubmitRun) =>
  Effect.gen(function* () {
    const env = yield* HostEnv;
    const registry = yield* FriendRegistry;
    const queue = yield* RunQueue;
    const target = parseTarget(input.group);
    if (target.kind !== "group")
      return yield* failWith("usage", "Queue a group run with @group, for example @delivery.");
    const { name, problem } = target;
    if (problem) return yield* failWith("invalid", problem);
    if (!input.prompt.trim()) return yield* failWith("usage", "the prompt is empty");
    yield* checkLimit(input.limit);
    const requestId = input.requestId ?? env.newId();
    if (!REQUEST_ID.test(requestId))
      return yield* failWith(
        "invalid",
        `request ID "${requestId}" must be 1-121 letters, digits, dots, colons, underscores or hyphens`,
      );
    const group = yield* registry.readGroup(name);
    for (const member of group.members) yield* registry.readFriend(member);
    // Pin the runtime now. Work queued for one host is never sent through another.
    const runtime = yield* AgentRuntime;
    const host = yield* runtime.host();
    const run = {
      group: name,
      prompt: input.prompt,
      cwd: env.cwd,
      limit: input.limit ?? DEFAULT_LIMIT,
      requestId,
      lead: group.lead,
      runtime: runtime.name,
      host,
    };
    const prior =
      input.reservedPrefix && requestId.startsWith(input.reservedPrefix)
        ? yield* queue.replay(run)
        : yield* queue.add(run, env.now());
    if (!prior)
      return yield* failWith(
        "invalid",
        `The ${input.reservedPrefix} prefix is reserved. Choose a different request ID for new work.`,
      );
    // SDK callers must not learn which runtime owns a key outside this checkout.
    if (input.reservedPrefix || prior.run.cwd === env.cwd) yield* checkRunRuntime(prior.run);
    return prior;
  });

export const submitRun = (input: SubmitRun) =>
  Effect.gen(function* () {
    const added = yield* trySubmitRun(input);
    if (added._tag === "Mismatch")
      return yield* failWith(
        "conflict",
        `request ID "${added.run.requestId}" already belongs to run #${added.run.id} with different settings; nothing was queued`,
      );
    return added;
  });

export interface RunView {
  readonly run: GroupRun;
  readonly plan: PlanView | null;
}

/** Progress from the queue and the ledger only. No runtime call. */
export const runView = (id: number) =>
  Effect.gen(function* () {
    const queue = yield* RunQueue;
    const run = yield* queue.get(id);
    const plan = run.leadTask === null ? null : yield* planView(run.leadTask, { synthesize: true });
    return { run, plan } satisfies RunView;
  });

export const listRuns = Effect.gen(function* () {
  const queue = yield* RunQueue;
  return yield* queue.list();
});

/** True when this process is connected to the run's pinned runtime host. */
export const ownsRun = (run: GroupRun) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    return runtime.name === run.runtime && (yield* runtime.host()) === run.host;
  });

export const isRetiredRun = (run: GroupRun) => run.runtime === retiredRuntime.orca;

export const checkRunRuntime = (run: GroupRun) =>
  isRetiredRun(run) ? failWith("conflict", orcaWorkRemoved) : Effect.void;

const requireOwner = (run: GroupRun) =>
  Effect.gen(function* () {
    yield* checkRunRuntime(run);
    if (yield* ownsRun(run)) return;
    const runtime = yield* AgentRuntime;
    return yield* failWith(
      "conflict",
      `run #${run.id} was queued for the ${run.runtime} runtime on host ${run.host}, but this command uses ${runtime.name}. Nothing was sent. Use --runtime ${run.runtime}.`,
    );
  });

/** Whether the lead request already has a receipt: then the run must follow that task. */
const leadSent = (run: GroupRun) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    return (yield* ledger.receipt(runScope(run.group), leadRequestId(run))) !== null;
  });

/** Whether no task or receipt in the run's conversation is unconfirmed or mid-send. */
const confirmed = (leadTask: number) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const { tasks } = yield* ledger.conversation(leadTask);
    for (const task of tasks) {
      if (task.status === "uncertain" || task.status === "dispatching") return false;
      const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
      if (receipt === null || receipt.status === "uncertain" || receipt.status === "sending")
        return false;
    }
    return true;
  });

const inProject = <A, E, R>(run: GroupRun, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const env = yield* HostEnv;
    return yield* Effect.provideService(effect, HostEnv, { ...env, cwd: run.cwd });
  });

const live = (status: string) =>
  status === "running" || status === "dispatching" || status === "needs-attention";

/** The run state implied by a collected lead turn. */
const stateOf = (report: TurnReport): { state: RunState; note: string | null } => {
  // Another process is delivering this turn right now: not a failure, look again later.
  if (report.delivery === "in-progress")
    return { state: "active", note: "Another step is still delivering the lead request." };
  if (report.error)
    return {
      state: report.error.code === "uncertain" ? "uncertain" : "failed",
      note: report.error.message,
    };
  const lead = report.task;
  if (lead.status === "failed") return { state: "failed", note: lead.error };
  if (lead.status === "uncertain") return { state: "uncertain", note: lead.error };
  if (lead.status !== "completed") return { state: "active", note: null };
  if (report.assignmentProblem) return { state: "failed", note: report.assignmentProblem };
  // Collection can finish just as the caller's deadline expires, before settlement.
  if (!report.assignments.length) {
    const plan = planMarkup(lead);
    if (plan._tag === "Malformed") return { state: "failed", note: plan.reason };
    if (
      plan._tag === "Found" &&
      (plan.assignments.length > 0 || (plan.monitors?.length && !report.monitors))
    )
      return { state: "active", note: null };
  }
  if (report.synthesis) {
    const task = report.synthesis.task;
    if (report.synthesis.delivery === "in-progress") return { state: "active", note: null };
    if (report.synthesis.error)
      return {
        state: report.synthesis.error.code === "uncertain" ? "uncertain" : "failed",
        note: report.synthesis.error.message,
      };
    if (task.status === "completed") return { state: "completed", note: null };
    if (task.status === "failed") return { state: "failed", note: task.error };
    if (task.status === "uncertain") return { state: "uncertain", note: task.error };
    return { state: "active", note: null };
  }
  const children = report.assignments.flatMap((a) => (a.child ? [a.child] : []));
  if (children.some((c) => (live(c.task.status) && !c.error) || c.delivery === "in-progress"))
    return { state: "active", note: null };
  // An unconfirmed delivery holds a slot of the limit, so it outranks work waiting for one.
  if (children.some((c) => c.error?.code === "uncertain" || c.task.status === "uncertain"))
    return {
      state: "uncertain",
      note: "An assignment's delivery is unconfirmed. Check it with 'gettomo resume <task>', then run 'gettomo run step' again.",
    };
  if (report.assignments.some((a) => a.outcome === "waiting"))
    return { state: "active", note: null };
  const stopped = report.assignments.filter(
    (a) => a.outcome !== "assigned" || a.child?.error || a.child?.task.status !== "completed",
  );
  if (!stopped.length) return { state: "completed", note: null };
  return {
    state: "blocked",
    note: stopped
      .map((a) => `${a.member}: ${a.reason ?? a.child?.task.status ?? a.outcome}`)
      .join("; "),
  };
};

/** States a run leaves only through an explicit owner retry. */
export const TERMINAL: readonly RunState[] = [
  "completed",
  "failed",
  "blocked",
  "cancelled",
  "uncertain",
];

/**
 * Advances one run without waiting long: sends the lead request once, then collects replies,
 * dispatches ready assignments up to the run's limit and requests the final report.
 * Restarting at any point finds the same tasks through their receipts. Nothing is resent.
 */
export const stepRun = (id: number, waitMs = 500, deadlineMs?: number) =>
  Effect.gen(function* () {
    const queue = yield* RunQueue;
    const env = yield* HostEnv;
    let run = yield* queue.get(id);
    yield* checkRunRuntime(run);
    if (run.state === "cancelled") {
      // A run cancelled while planning: cancel its plan once the lead has answered.
      if (run.leadTask !== null && run.note !== "closed") {
        const view = yield* planView(run.leadTask);
        if (view.lead.status === "completed" || view.lead.status === "failed") {
          if (view.slots.length) yield* cancelPlan(run.leadTask);
          run = yield* queue.update(run.id, { note: "closed" }, env.now(), "cancelled");
        }
      }
      return run;
    }
    // An unconfirmed run resumes once every delivery in it is confirmed, for example after
    // 'gettomo resume <task>'. Nothing unconfirmed is ever sent again.
    if (run.state === "uncertain" && run.leadTask !== null && (yield* confirmed(run.leadTask)))
      run = yield* queue.update(run.id, { state: "active", note: null }, env.now(), "uncertain");
    if (TERMINAL.includes(run.state)) return run;
    // Checked before every state change, so a wrong runtime leaves the run queued.
    yield* requireOwner(run);
    // A queued run always ends with the lead's final report over the verified results.
    const options = {
      wait: false,
      timeoutMs: waitMs,
      limit: run.limit,
      synthesize: true,
      deadlineMs,
    };
    if (run.state === "queued") {
      run = yield* queue.update(run.id, { state: "starting" }, env.now(), "queued");
      if (run.state !== "starting") return run;
    }
    if (run.state === "starting") {
      // The owner queued work for a specific lead. A changed or missing group stops it unsent.
      const group = yield* Effect.result(
        FriendRegistry.use((registry) => registry.readGroup(run.group)),
      );
      const changed =
        group._tag === "Failure"
          ? group.failure.message
          : group.success.lead !== run.lead
            ? `the lead of @${run.group} changed from ${run.lead} to ${group.success.lead} after the run was queued`
            : null;
      if (changed !== null && !(yield* leadSent(run)))
        return yield* queue.update(
          run.id,
          {
            state:
              group._tag === "Failure" && group.failure.code === "blocked" ? "blocked" : "failed",
            note: changed + ". Nothing was sent. Queue a new run.",
          },
          env.now(),
          "starting",
        );
      const sent = yield* Effect.result(
        inProject(
          run,
          ask({
            target: "@" + run.group,
            prompt: run.prompt,
            requestId: leadRequestId(run),
            queued: true,
            ...options,
          }),
        ),
      );
      if (sent._tag === "Failure") {
        const error = sent.failure;
        // Only a definite non-send that may clear by itself is retried automatically.
        // Damaged data, doubt and refusals stop the run, so a repair never sends unasked.
        const state: RunState =
          error.code === "uncertain" || error.code === "conflict"
            ? "uncertain"
            : error.code === "blocked"
              ? "blocked"
              : error.code === "unavailable" || error.code === "storage"
                ? "starting"
                : "failed";
        return yield* queue.update(run.id, { state, note: error.message }, env.now(), "starting");
      }
      // Another step holds the lead request mid-send. Leave the run to that step: it records
      // the outcome, and a later step finds the delivered task. Nothing is marked or resent.
      if (sent.success.delivery === "in-progress")
        return yield* queue.update(
          run.id,
          {
            note: `Another step is still delivering the lead request as task #${sent.success.task.id}. If no step is running, check it with 'gettomo resume ${sent.success.task.id}'.`,
          },
          env.now(),
          "starting",
        );
      run = yield* queue.update(
        run.id,
        { state: "active", leadTask: sent.success.task.id, note: null },
        env.now(),
        "starting",
      );
      if (sent.success.error) {
        const next = stateOf(sent.success);
        return yield* queue.update(run.id, next, env.now(), "active");
      }
    }
    // A submit-only caller starts the leader and leaves collection for the next step.
    if (run.state !== "active" || run.leadTask === null || waitMs === 0) return run;
    const report = yield* inProject(run, resume({ taskId: run.leadTask, ...options, wait: true }));
    const next = stateOf(report);
    if (next.state === run.state && next.note === run.note) return run;
    return yield* queue.update(run.id, next, env.now(), "active");
  });

/** Explicit collection may confirm a lost acknowledgement. Never start a replacement session. */
export const reconcileRun = (run: GroupRun) =>
  Effect.gen(function* () {
    if (run.leadTask === null) return;
    const ledger = yield* Ledger;
    const { root, tasks } = yield* ledger.conversation(run.leadTask);
    if (
      root.id !== run.leadTask ||
      root.requestId !== leadRequestId(run) ||
      root.requestScope !== runScope(run.group)
    )
      return yield* failWith("blocked", "Inconsistent team run.");
    yield* requireOwner(run);
    for (const task of tasks) {
      if (task.status !== "uncertain") continue;
      yield* Effect.catchIf(
        reconcile(task, { requireSameCwd: true }),
        (error) => error.code === "uncertain",
        () => Effect.void,
      );
    }
  });

/** Cancels a queued run, or unsent assignments of an active one. Running turns keep running. */
export const cancelRun = (id: number, key?: string) =>
  Effect.gen(function* () {
    const queue = yield* RunQueue;
    const env = yield* HostEnv;
    const run = yield* queue.get(id);
    yield* checkRunRuntime(run);
    if (run.state === "queued" && key === undefined) {
      const after = yield* queue.update(
        run.id,
        { state: "cancelled", note: "closed" },
        env.now(),
        "queued",
      );
      if (after.state === "cancelled") return { run: after, cancelled: [], kept: [] };
    }
    const current = yield* queue.get(id);
    if (current.leadTask === null)
      return yield* failWith(
        "conflict",
        `run #${id} is ${current.state}; its lead request may be in flight. Cancel again once it is planning.`,
      );
    const lead = yield* (yield* Ledger).getTask(current.leadTask);
    if (lead.status !== "completed") {
      if (key !== undefined)
        return yield* failWith(
          "conflict",
          `run #${id} has no plan yet; cancel the whole run instead.`,
        );
      const after = TERMINAL.includes(current.state)
        ? current
        : yield* queue.update(run.id, { state: "cancelled", note: null }, env.now(), current.state);
      return { run: after, cancelled: [], kept: [] };
    }
    const result = yield* cancelPlan(current.leadTask, key);
    const after =
      key === undefined && !TERMINAL.includes(current.state)
        ? yield* queue.update(
            run.id,
            { state: "cancelled", note: "closed" },
            env.now(),
            current.state,
          )
        : current;
    return { run: after, cancelled: result.cancelled, kept: result.kept };
  });

/**
 * Retries or reassigns a definitively failed assignment and reopens the run. With a request
 * ID, repeating the same request returns the attempt it made instead of starting another.
 */
export const retryRun = (id: number, key: string, to?: string, requestId?: string) =>
  Effect.gen(function* () {
    const queue = yield* RunQueue;
    const env = yield* HostEnv;
    const run = yield* queue.get(id);
    if (run.leadTask === null) return yield* failWith("conflict", `run #${id} has no plan yet.`);
    if (run.state === "cancelled")
      return yield* failWith("conflict", `run #${id} was cancelled. Queue a new run instead.`);
    yield* requireOwner(run);
    const result = yield* inProject(
      run,
      retryPlan(run.leadTask, key, to, { requestId, limit: run.limit }),
    );
    if (result.result.error && result.result.error.code !== "conflict")
      return yield* Effect.fail(result.result.error);
    const reopened =
      run.state === "active"
        ? run
        : yield* queue.update(run.id, { state: "active", note: null }, env.now(), run.state);
    return { run: reopened, ...result };
  });
