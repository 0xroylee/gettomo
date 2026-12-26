import { Effect } from "effect";
import { recoverUnreadableSession, sessionBlockerKind, verifiedSessionTask } from "./directory.ts";
import { failWith, type FriendsError } from "./errors.ts";
import { nameProblem, runtimeLabel, sessionRuntime, type LiveSession, type Task } from "./model.ts";
import { coordinatorPlanState } from "./plans.ts";
import { AgentRuntime, HostEnv, Ledger } from "./ports.ts";
import { isCoordinatorTurn } from "./recorded-plan.ts";
import { RECENTLY_FINISHED_WINDOW_MS } from "./views.ts";

export const ACTIVITY_GROUPS = [
  ["needsYou", "Needs you", "needs-you"],
  ["running", "Running", "running"],
  ["waiting", "Waiting", "waiting"],
  ["recentlyFinished", "Recently finished", "recently-finished"],
] as const;

type Group = (typeof ACTIVITY_GROUPS)[number][2] | "quiet";
type Reason =
  | "permission"
  | "unavailable"
  | "error"
  | "attention"
  | "delivery-unconfirmed"
  | "failed"
  | "blocked"
  | "active-turn"
  | "attached"
  | "uncollected"
  | "awaiting-team"
  | "completed";

export interface ActivityItem {
  readonly taskId: number;
  readonly originTaskId: number;
  readonly friend: string;
  readonly target: string;
  readonly group: Group;
  readonly reason: Reason;
  readonly liveStatus: LiveSession["status"] | "missing";
  readonly taskStatus: Task["status"] | "unreadable";
  readonly origin: "created" | "linked";
  readonly runtimeLabel: string;
  readonly updatedAt: string;
  readonly revision: number;
}

export interface ActivitySnapshot {
  readonly version: 1;
  readonly runtimeLabel: string;
  readonly followedCount: number;
  readonly groups: Readonly<Record<(typeof ACTIVITY_GROUPS)[number][0], readonly ActivityItem[]>>;
}

const classify = (
  live: LiveSession | null,
  task: Task,
  root: Task,
  now: number,
  view: ActivityView,
) =>
  Effect.gen(function* (): Effect.fn.Return<readonly [Group, Reason], FriendsError, Ledger> {
    const status = live?.status;
    const blocker = status && sessionBlockerKind(status, task.status);
    if (blocker && blocker !== "blocked") return ["needs-you", blocker];
    // In the inbox a concrete next step takes precedence over a generic attention flag.
    const attached = task.status === "running" && task.kind === "attached";
    if (
      live?.attention &&
      (view !== "inbox" || status === "running" || task.status === "completed" || attached)
    )
      return ["needs-you", "attention"];
    if (status !== "running") {
      if (task.status === "uncertain" || task.status === "dispatching")
        return ["needs-you", "delivery-unconfirmed"];
      if (task.status === "failed") return ["needs-you", "failed"];
      if (!live && (task.status === "needs-attention" || task.status === "running"))
        return ["needs-you", "blocked"];
      if (task.status === "completed" && isCoordinatorTurn(task)) {
        const team = yield* coordinatorPlanState(task, root);
        if (team === "blocked") return ["needs-you", "blocked"];
        if (team === "waiting") return ["waiting", "awaiting-team"];
      }
    }
    if (status === "running") return ["running", "active-turn"];
    if (attached) return ["waiting", "attached"];
    if (task.status === "running" || task.status === "needs-attention")
      return ["waiting", "uncollected"];
    return [
      now - Date.parse(task.updatedAt) < RECENTLY_FINISHED_WINDOW_MS
        ? "recently-finished"
        : "quiet",
      "completed",
    ];
  });

const matchesRuntime = (recorded: string | null | undefined, name: string) =>
  recorded == null || recorded === name;

const discoveryTimeout = <A, E>(operation: Effect.Effect<A, E>) =>
  operation.pipe(
    Effect.timeoutOption("8 seconds"),
    Effect.flatMap((result) =>
      result._tag === "Some"
        ? Effect.succeed(result.value)
        : failWith("unavailable", "Runtime discovery timed out."),
    ),
  );

export interface ActivityWatchHandle {
  readonly host: string;
  readonly agentId: string;
  readonly originTaskId: number | null;
  readonly expectedRevision: number;
}

interface ActivityEntry {
  readonly item: ActivityItem;
  readonly followed: boolean;
  readonly handle: ActivityWatchHandle;
  readonly projectPath: string | null;
}

type ActivityView = "watchlist" | "find" | "inbox";

const recentEnough = (now: number, updatedAt: string) =>
  now - Date.parse(updatedAt) < RECENTLY_FINISHED_WINDOW_MS;

const scanActivity = (view: ActivityView) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const { now } = yield* HostEnv;
    const label = runtimeLabel(runtime.name);
    const sessionIds = yield* ledger.listSessionIds();
    const [host, sessions] = yield* discoveryTimeout(
      Effect.gen(function* () {
        const activeHost = yield* runtime.host();
        return [activeHost, yield* runtime.discover()] as const;
      }),
    );
    const liveById = new Map(sessions.map((live) => [live.agentId, live]));
    const watches = new Map(
      (view === "inbox" ? [] : yield* ledger.listSessionWatches(host))
        .filter((watch) => matchesRuntime(watch.runtime, runtime.name))
        .map((watch) => [watch.agentId, watch]),
    );
    // Scan identity separately so a corrupt link cannot hide healthy cards.
    const followedIds = [...watches.values()]
      .filter((watch) => watch.followed)
      .map((watch) => watch.agentId);
    const ids =
      view === "inbox"
        ? sessionIds
        : view === "find"
          ? new Set([...followedIds, ...sessionIds])
          : followedIds;
    const rows: ActivityEntry[] = [];
    const nowMs = Date.parse(now());
    for (const agentId of ids) {
      const watch = watches.get(agentId);
      const followed = watch?.followed ?? false;
      const live = liveById.get(agentId) ?? null;
      const link = yield* recoverUnreadableSession(ledger.session(agentId));
      const eligible = link && link.host === host && matchesRuntime(link.runtime, runtime.name);
      const resolved = eligible
        ? yield* recoverUnreadableSession(verifiedSessionTask(link, { isolateDamaged: true }))
        : null;
      if (
        resolved &&
        view === "find" &&
        !followed &&
        !live &&
        !recentEnough(nowMs, resolved.latest.updatedAt)
      )
        continue;
      const status = resolved
        ? yield* recoverUnreadableSession(
            classify(live, resolved.latest, resolved.root, nowMs, view),
          )
        : null;
      const revision = watch?.revision ?? 0;
      const base = {
        runtimeLabel: label,
        liveStatus: live?.status ?? ("missing" as const),
        revision,
      };
      const originTaskId =
        link?.taskId != null && Number.isSafeInteger(link.taskId) && link.taskId > 0
          ? link.taskId
          : null;
      let item: ActivityItem;
      if (resolved && status) {
        item = {
          ...base,
          taskId: resolved.latest.id,
          originTaskId: resolved.origin.id,
          friend: resolved.latest.friend,
          target: resolved.latest.target,
          group: status[0],
          reason: status[1],
          taskStatus: resolved.latest.status,
          origin: link!.origin,
          updatedAt: resolved.latest.updatedAt,
        };
      } else {
        if (!followed || !watch) continue;
        const friend = link && !nameProblem("friend", link.friend) ? link.friend : "unknown";
        item = {
          ...base,
          taskId: originTaskId ?? 0,
          originTaskId: originTaskId ?? 0,
          friend,
          target: friend,
          group: "needs-you",
          reason: "blocked",
          taskStatus: "unreadable",
          origin: link?.origin ?? "created",
          updatedAt: watch.updatedAt,
        };
      }
      rows.push({
        item,
        followed,
        projectPath: live?.workspace?.source ?? live?.cwd ?? null,
        handle: {
          host,
          agentId,
          originTaskId: eligible ? originTaskId : null,
          expectedRevision: revision,
        },
      });
    }
    rows.sort(
      ({ item: a }, { item: b }) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.taskId - a.taskId ||
        a.originTaskId - b.originTaskId,
    );
    return { label, rows };
  });

const activity = (view: ActivityView) =>
  Ledger.use((ledger) => {
    const reader = ledger.readOnly?.();
    return reader ? Effect.provide(scanActivity(view), reader) : scanActivity(view);
  });

export const readActivity = Effect.map(
  activity("watchlist"),
  ({ label, rows }): ActivitySnapshot => {
    const followed = rows.map((row) => row.item);
    const groups: Record<(typeof ACTIVITY_GROUPS)[number][0], ActivityItem[]> = {
      needsYou: [],
      running: [],
      waiting: [],
      recentlyFinished: [],
    };
    for (const [key, , group] of ACTIVITY_GROUPS)
      groups[key] = followed.filter((item) => item.group === group);
    return { version: 1, runtimeLabel: label, followedCount: followed.length, groups };
  },
);

export const findActivityCandidates = Effect.map(activity("find"), ({ rows }) =>
  rows.map(({ followed, item }) => ({ ...item, followed })),
);

// Channel buttons retain session identity in memory. CLI projections omit it.
const activityCard = (find: boolean) =>
  Effect.map(activity(find ? "find" : "watchlist"), ({ label, rows }) => {
    const followed = rows.filter((row) => row.followed);
    const groups = ACTIVITY_GROUPS.map(
      ([key, , group]) => [key, followed.filter(({ item }) => item.group === group)] as const,
    );
    return {
      runtimeLabel: label,
      counts: Object.fromEntries(groups.map(([key, groupRows]) => [key, groupRows.length])),
      followedCount: followed.length,
      rows: (find ? rows : groups.flatMap(([, groupRows]) => groupRows)).map((row) => ({
        item: row.item,
        followed: row.followed,
        handle: row.handle,
      })),
    };
  });
const watchCard = activityCard(false);
const candidateCard = activityCard(true);
export const readActivityCard = (find: boolean) => (find ? candidateCard : watchCard);

const inboxNextSteps: Partial<Record<Reason, (id: number) => string>> = {
  permission: () => "Resolve permission in the runtime.",
  unavailable: () => "Runtime unavailable. Check the provider.",
  error: (id: number) => `Session error. Inspect with gettomo task ${id}.`,
  attention: () => "Review the session in the runtime.",
  "delivery-unconfirmed": (id: number) => `Delivery unconfirmed. Check with gettomo resume ${id}.`,
  failed: (id: number) => `Task failed. Inspect with gettomo task ${id}.`,
  blocked: (id: number) => `Task blocked. Inspect with gettomo task ${id}.`,
  uncollected: (id: number) => `Collect reply with gettomo resume ${id}.`,
};

const projectBasename = (path: string | null) => {
  const name = path
    ?.split(/[\\/]/u)
    .at(-1)
    ?.replace(/[^\p{L}\p{N} ._-]+/gu, "_")
    .trim();
  return name ? Array.from(name).slice(0, 64).join("") : "Unknown project";
};

// Only the display label and the action needed cross the chat boundary.
export const readActivityInbox = Effect.map(activity("inbox"), ({ rows }) => {
  const projects = new Map<string | null, { taskId: number; friend: string; nextStep: string }[]>();
  // Include quiet projects when assigning labels so clearing a blocker doesn't rename its peers.
  const names = new Map<string, Set<string | null>>();
  for (const { item, projectPath } of rows) {
    const path = projectPath?.replace(/[\\/]+$/u, "") || null;
    const name = projectBasename(path);
    const paths = names.get(name) ?? new Set<string | null>();
    paths.add(path);
    names.set(name, paths);
    if (item.group !== "needs-you" && item.reason !== "uncollected") continue;
    const nextStep = inboxNextSteps[item.reason]?.(item.taskId);
    if (!nextStep) continue;
    const tasks = projects.get(path) ?? [];
    if (!projects.has(path)) projects.set(path, tasks);
    tasks.push({ taskId: item.taskId, friend: item.friend, nextStep });
  }
  const labels = new Map<string | null, string>();
  for (const [name, paths] of names)
    [...paths].toSorted().forEach((path, index) => {
      labels.set(path, paths.size === 1 ? name : `${name} (${index + 1})`);
    });
  return Array.from(projects, ([path, tasks]) => ({ project: labels.get(path)!, tasks }));
});

const sessionChanged = () => failWith("conflict", "Session link or host changed.");

export const setActivityWatch = (
  input: ActivityWatchHandle & {
    readonly followed: boolean;
    readonly authorized?: (() => boolean) | undefined;
  },
) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const { now } = yield* HostEnv;
    const validateLink = Effect.gen(function* () {
      const reader = yield* Ledger;
      const link = yield* reader.session(input.agentId);
      if (!link) return yield* failWith("not-found", "Session link is missing.");
      if (link.host !== input.host || !matchesRuntime(link.runtime, runtime.name))
        return yield* sessionChanged();
      if (link.taskId === null) return yield* failWith("not-found", "Session has no task.");
      if (input.originTaskId !== null && link.taskId !== input.originTaskId)
        return yield* sessionChanged();
      yield* reader.conversation(link.taskId);
      const source = yield* reader.getTask(link.taskId);
      if (source.agentId !== input.agentId) return yield* sessionChanged();
      if (!(yield* verifiedSessionTask(link)))
        return yield* failWith("blocked", "Missing or inconsistent session receipt.");
      return link.taskId;
    });
    const reader = ledger.readOnly?.();
    const originTaskId = yield* reader ? Effect.provide(validateLink, reader) : validateLink;
    const host = yield* discoveryTimeout(runtime.host());
    if (host !== input.host) return yield* sessionChanged();
    return yield* ledger.setSessionWatch({
      host,
      agentId: input.agentId,
      originTaskId,
      followed: input.followed,
      runtime: sessionRuntime(runtime.name),
      updatedAt: now(),
      expectedRevision: input.expectedRevision,
      authorized: input.authorized,
    });
  });
