import { Context, Effect } from "effect";
import { FriendsError } from "./errors.ts";
import { HostEnv } from "./ports.ts";
import {
  checkState,
  monitorId,
  monitorLimits as limits,
  monitorRecipe,
  validateMonitorCheck,
  type MonitorCheck,
  type CheckResult,
} from "./monitor-recipes.ts";

export const monitorState = {
  watching: "watching",
  succeeded: checkState.succeeded,
  failed: checkState.failed,
  expired: "expired",
  broken: "broken",
  stopped: "stopped",
} as const;
export type MonitorState = (typeof monitorState)[keyof typeof monitorState];
export const monitorCreator = { cli: "cli", leader: "leader", chat: "chat" } as const;
export type MonitorCreator = (typeof monitorCreator)[keyof typeof monitorCreator];
export interface CreateMonitorInput {
  recipe: string;
  args: unknown;
  title?: string;
  task?: number | null;
  run?: number | null;
  creator: MonitorCreator;
  requestId?: string;
  interval?: number;
  lifetime?: number;
}
export type NewMonitor = MonitorCheck & {
  title: string;
  task: number | null;
  run: number | null;
  creator: MonitorCreator;
  requestId: string;
  interval: number;
  lifetime: number;
};
export interface MonitorProgress {
  state: MonitorState;
  lastText: string | null;
  lastCheckedAt: string | null;
  consecutiveErrors: number;
}
export type Monitor = NewMonitor &
  MonitorProgress & {
    id: number;
    createdAt: string;
    updatedAt: string;
    deadline: string;
    endedAt: string | null;
    revision: number;
  };
export type MonitorEntry = Monitor | { _tag: "UnreadableMonitor"; id: number; problem: string };
type Result<A> = Effect.Effect<A, FriendsError>;
export class MonitorStore extends Context.Service<
  MonitorStore,
  {
    add: (input: NewMonitor, now: string) => Result<Monitor>;
    // Stores whose IDs restart after a reset identify the sequence with each snapshot.
    snapshot?: () => Result<{ generation: string; entries: readonly MonitorEntry[] }>;
    list: (watchingOnly?: boolean) => Result<readonly MonitorEntry[]>;
    get: (id: number) => Result<Monitor>;
    stop: (id: number, now: string) => Result<Monitor>;
    update: (
      id: number,
      progress: MonitorProgress,
      now: string,
      expectedRevision: number,
    ) => Result<Monitor>;
  }
>()("@gettomo/core/MonitorStore") {}
export class CheckRunner extends Context.Service<
  CheckRunner,
  {
    validate: (check: MonitorCheck) => Result<void>;
    run: (check: MonitorCheck, timeoutMs: number) => Effect.Effect<CheckResult | null>;
    cancelAll: () => void;
  }
>()("@gettomo/core/CheckRunner") {}

const invalid = (message: string) => {
  throw new FriendsError({ code: "invalid", message });
};

export function validateMonitor(input: CreateMonitorInput, requestId: string): NewMonitor {
  const check = validateMonitorCheck(input.recipe, input.args);
  const { creator, interval = limits.interval, lifetime = limits.lifetime } = input;
  const requestedTitle =
    input.title === undefined
      ? check.recipe === monitorRecipe.script
        ? check.args.name
        : check.recipe + " " + check.args.repo
      : input.title;
  const title =
    typeof requestedTitle === "string"
      ? Array.from(requestedTitle).slice(0, limits.title).join("")
      : "";
  if (!title.trim() || /\p{Cc}/u.test(title))
    invalid("Use a nonempty title without control characters");
  if (!Object.values(monitorCreator).includes(creator)) invalid("Invalid monitor creator");
  if (typeof requestId !== "string" || !requestId.trim()) invalid("Expected a request ID");
  if (!Number.isInteger(interval) || interval < limits.minInterval || interval > limits.maxInterval)
    invalid("Use an interval of 30 to 3600 seconds");
  if (!Number.isInteger(lifetime) || lifetime < limits.minLifetime || lifetime > limits.maxLifetime)
    invalid("Use a lifetime of 60 to 86400 seconds");
  return {
    ...check,
    title,
    creator,
    interval,
    lifetime,
    requestId,
    task: input.task == null ? null : monitorId(input.task, "task"),
    run: input.run == null ? null : monitorId(input.run, "run"),
  };
}

export const monitorRequestConflict = "Monitor request ID already used for different inputs";

// Project both sides onto canonical creation fields, ignoring progress and delivery state.
export function sameMonitorRequest(existing: Monitor, input: CreateMonitorInput): boolean {
  if (existing.requestId !== input.requestId) return false;
  try {
    return (
      JSON.stringify(validateMonitor(existing, existing.requestId)) ===
      JSON.stringify(validateMonitor(input, input.requestId))
    );
  } catch (error) {
    if (error instanceof FriendsError) return false;
    throw error;
  }
}

export const createMonitor = (input: CreateMonitorInput) =>
  Effect.gen(function* () {
    const host = yield* HostEnv;
    const next = yield* Effect.try({
      try: () => validateMonitor(input, input.requestId ?? host.newId()),
      catch: (e) =>
        e instanceof FriendsError
          ? e
          : new FriendsError({ code: "invalid", message: "Invalid monitor" }),
    });
    // Keep legacy CLI rows readable while preventing new claims on internal keys.
    if (
      next.creator === monitorCreator.cli &&
      (next.requestId.startsWith("leader:") || next.requestId.startsWith("slack:"))
    )
      return yield* Effect.fail(
        new FriendsError({ code: "invalid", message: "Monitor request ID prefix is reserved" }),
      );
    yield* (yield* CheckRunner).validate(next);
    return yield* (yield* MonitorStore).add(next, host.now());
  });

export interface MonitorTiming {
  intervalMs?: number;
  lifetimeMs?: number;
  timeoutMs?: number;
}
const deadlineMs = (m: Monitor, timing: MonitorTiming) =>
  Math.min(Date.parse(m.deadline), Date.parse(m.createdAt) + (timing.lifetimeMs ?? Infinity));
const intervalMs = (m: Monitor, timing: MonitorTiming) => timing.intervalMs ?? m.interval * 1000;
const due = (m: Monitor, timing: MonitorTiming) =>
  m.lastCheckedAt ? Date.parse(m.lastCheckedAt) + intervalMs(m, timing) : Date.parse(m.createdAt);

export const monitorSchedule = (timing: MonitorTiming) =>
  Effect.gen(function* () {
    const rows = yield* (yield* MonitorStore).list(true);
    const now = Date.parse((yield* HostEnv).now());
    return {
      watching: new Set(rows.map((row) => row.id)),
      due: rows
        .filter((m) => "state" in m)
        .filter((m) => now >= deadlineMs(m, timing) || due(m, timing) <= now)
        .toSorted((a, b) => due(a, timing) - due(b, timing)),
    };
  });
export const dueMonitors = (timing: MonitorTiming) =>
  Effect.map(monitorSchedule(timing), (schedule) => schedule.due);

export interface PreparedMonitor {
  monitor: Monitor;
  intervalMs: number;
  deadlineMs: number;
  timeoutMs: number;
}

/** Re-read immediately before launch. A failure here never consumes a check interval. */
export const prepareMonitor = (
  id: number,
  timing: MonitorTiming = {},
): Effect.Effect<PreparedMonitor | null, FriendsError, MonitorStore | HostEnv> =>
  Effect.gen(function* () {
    const store = yield* MonitorStore;
    const host = yield* HostEnv;
    const m = yield* store.get(id);
    const start = host.now();
    if (m.state !== monitorState.watching) return null;
    const deadline = deadlineMs(m, timing);
    if (Date.parse(start) >= deadline) {
      yield* store.update(id, { ...m, state: monitorState.expired }, start, m.revision);
      return null;
    }
    if (due(m, timing) > Date.parse(start)) return null;
    return {
      monitor: m,
      intervalMs: intervalMs(m, timing),
      deadlineMs: deadline,
      timeoutMs: Math.min(limits.timeoutMs, timing.timeoutMs ?? limits.timeoutMs),
    };
  });

export const monitorOutcome = {
  stored: "Stored",
  notStored: "NotStored",
  interrupted: "Interrupted",
} as const;
export type MonitorOutcome =
  | { _tag: typeof monitorOutcome.stored; monitor: Monitor }
  | { _tag: typeof monitorOutcome.notStored }
  | { _tag: typeof monitorOutcome.interrupted };

/** Once launched, even an unsuccessful write consumes the interval. */
export const checkMonitor = ({
  monitor: m,
  deadlineMs: deadline,
  timeoutMs,
}: PreparedMonitor): Effect.Effect<MonitorOutcome, never, CheckRunner | HostEnv | MonitorStore> =>
  Effect.gen(function* () {
    const store = yield* MonitorStore;
    const host = yield* HostEnv;
    const result = yield* (yield* CheckRunner).run(m, timeoutMs);
    // Bridge shutdown leaves the stored schedule untouched.
    if (result === null) return { _tag: monitorOutcome.interrupted } as const;
    const now = host.now();
    const consecutiveErrors = "error" in result ? m.consecutiveErrors + 1 : 0;
    const state =
      "state" in result && result.state !== checkState.pending
        ? result.state
        : Date.parse(now) >= deadline
          ? monitorState.expired
          : consecutiveErrors >= limits.errors
            ? monitorState.broken
            : monitorState.watching;
    const monitor = yield* store.update(
      m.id,
      {
        state,
        lastText: "error" in result ? result.error : result.text,
        lastCheckedAt: now,
        consecutiveErrors,
      },
      now,
      m.revision,
    );
    return { _tag: monitorOutcome.stored, monitor } as const;
  }).pipe(Effect.catchCause(() => Effect.succeed({ _tag: monitorOutcome.notStored } as const)));
