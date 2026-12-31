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
  const title =
    input.title === undefined
      ? check.recipe === monitorRecipe.script
        ? check.args.name
        : (check.recipe + " " + check.args.repo).slice(0, limits.title)
      : input.title;
  if (
    typeof title !== "string" ||
    !title.trim() ||
    Array.from(title).length > limits.title ||
    /\p{Cc}/u.test(title)
  )
    invalid("Use a nonempty title up to 120 characters");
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
    yield* (yield* CheckRunner).validate(next);
    return yield* (yield* MonitorStore).add(next, host.now());
  });

export interface MonitorTiming {
  intervalMs?: number;
  lifetimeMs?: number;
  timeoutMs?: number;
}
const expired = (m: Monitor, now: string, timing: MonitorTiming) =>
  Date.parse(now) >=
  Math.min(Date.parse(m.deadline), Date.parse(m.createdAt) + (timing.lifetimeMs ?? Infinity));
const due = (m: Monitor, timing: MonitorTiming) =>
  m.lastCheckedAt
    ? Date.parse(m.lastCheckedAt) + (timing.intervalMs ?? m.interval * 1000)
    : Date.parse(m.createdAt);
export const dueMonitors = (timing: MonitorTiming) =>
  Effect.gen(function* () {
    const rows = yield* (yield* MonitorStore).list(true);
    const now = (yield* HostEnv).now();
    return rows
      .filter((m) => "state" in m)
      .filter((m) => expired(m, now, timing) || due(m, timing) <= Date.parse(now))
      .toSorted((a, b) => due(a, timing) - due(b, timing));
  });
export const stepMonitor = (id: number, timing: MonitorTiming = {}) =>
  Effect.gen(function* () {
    const store = yield* MonitorStore;
    const host = yield* HostEnv;
    const m = yield* store.get(id);
    const start = host.now();
    if (m.state !== monitorState.watching) return m;
    if (expired(m, start, timing))
      return yield* store.update(id, { ...m, state: monitorState.expired }, start, m.revision);
    if (due(m, timing) > Date.parse(start)) return m;
    const result = yield* (yield* CheckRunner).run(
      m,
      Math.min(limits.timeoutMs, timing.timeoutMs ?? limits.timeoutMs),
    );
    // Bridge shutdown leaves the stored schedule untouched.
    if (result === null) return m;
    const now = host.now();
    const consecutiveErrors = "error" in result ? m.consecutiveErrors + 1 : 0;
    const state =
      "state" in result && result.state !== checkState.pending
        ? result.state
        : expired(m, now, timing)
          ? monitorState.expired
          : consecutiveErrors >= limits.errors
            ? monitorState.broken
            : monitorState.watching;
    return yield* store.update(
      id,
      {
        state,
        lastText: "error" in result ? result.error : result.text,
        lastCheckedAt: now,
        consecutiveErrors,
      },
      now,
      m.revision,
    );
  });
