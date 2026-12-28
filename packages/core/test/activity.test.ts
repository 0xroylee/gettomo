import { expect, test } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { textHash } from "../src/dispatch.ts";
import {
  ADAPTER_REQUEST_PREFIXES,
  AgentRuntime,
  discoverSessions,
  findActivityCandidates,
  FriendRegistry,
  FriendsError,
  readActivityCard,
  readActivityInbox,
  HostEnv,
  isAdapterRequestId,
  Ledger,
  planRoute,
  RunQueue,
  readActivity,
  setActivityWatch,
  type DeliveryReceipt,
  type LiveSession,
  type Task,
} from "../src/index.ts";

const now = "2026-01-02T00:00:00.000Z";
const original: Task = {
  id: 1,
  kind: "direct",
  target: "max",
  friend: "max",
  status: "completed",
  parentId: null,
  prompt: "SECRET PROMPT",
  result: "SECRET RESULT",
  error: "SECRET ERROR",
  agentId: "SECRET ID",
  host: "SECRET HOST",
  sessionMode: "new",
  requestId: "one",
  requestScope: "ask:max",
  createdAt: now,
  updatedAt: now,
};
const live: LiveSession = {
  agentId: original.agentId,
  model: "test",
  cwd: "SECRET CWD",
  title: "SECRET TITLE",
  updatedAt: now,
  status: "idle",
  attention: false,
};
const forbidden = () => {
  throw new Error("Unexpected runtime side effect");
};

const fixture = (
  task: Task,
  session: LiveSession | null,
  host = original.host,
  latest?: Task,
  confirmed = true,
  followed = true,
  override?: (ledger: typeof Ledger.Service) => Partial<typeof Ledger.Service>,
) => {
  const link = {
    taskId: task.id,
    agentId: task.agentId,
    host: task.host,
    friend: task.friend,
    model: "test",
    origin: "created" as const,
    runtime: "scripted" as const,
    createdAt: now,
  };
  const watch = {
    host: task.host,
    agentId: task.agentId,
    revision: 1,
    followed,
    runtime: "scripted" as const,
    updatedAt: now,
  };
  const tasks = latest ? [latest, task] : [task];
  const ledger = {
    listSessions: () => Effect.succeed([link]),
    listSessionIds: () => Effect.succeed([link.agentId]),
    session: () => Effect.succeed(link),
    getTask: (id: number) => Effect.succeed(tasks.find((item) => item.id === id)!),
    tasksForSession: () =>
      Effect.succeed(tasks.map((item) => ({ _tag: "Task" as const, task: item, local: true }))),
    conversation: () => Effect.succeed({ root: task, tasks }),
    receipt: (_scope: string, requestId: string) =>
      Effect.succeed(
        confirmed
          ? {
              status: "delivered",
              taskId: tasks.find((item) => item.requestId === requestId)?.id,
              agentId: task.agentId,
              messageId: "sent",
            }
          : null,
      ),
    listSessionWatches: (scope?: string) =>
      Effect.succeed(!scope || scope === task.host ? [watch] : []),
    decisions: () => Effect.succeed([]),
    children: () => Effect.succeed([]),
  };
  const layer = Layer.mergeAll(
    Layer.succeed(Ledger, {
      ...ledger,
      ...override?.(ledger as unknown as typeof Ledger.Service),
    } as unknown as typeof Ledger.Service),
    Layer.succeed(HostEnv, { now: () => now } as typeof HostEnv.Service),
    Layer.succeed(AgentRuntime, {
      name: "scripted",
      host: () => Effect.succeed(host),
      discover: () =>
        Effect.succeed([...(session ? [session] : []), { ...live, agentId: "other" }]),
      start: forbidden,
      send: forbidden,
      awaitTurn: forbidden,
      pendingTools: forbidden,
      decideTool: forbidden,
    } as unknown as typeof AgentRuntime.Service),
  );
  return <A, E>(effect: Effect.Effect<A, E, Ledger | AgentRuntime | HostEnv>) =>
    Effect.runPromise(Effect.provide(effect, layer));
};

test("Activity classifies by live signal first for every task status", async () => {
  for (const status of [
    "dispatching",
    "running",
    "needs-attention",
    "completed",
    "failed",
    "uncertain",
  ] as const) {
    for (const signal of ["permission", "unavailable", "error", "running"] as const) {
      const run = fixture({ ...original, status }, { ...live, status: signal });
      expect(await run(findActivityCandidates)).toMatchObject([
        signal === "running"
          ? { group: "running", reason: "active-turn" }
          : { group: "needs-you", reason: signal },
      ]);
    }
    const reason = {
      dispatching: "delivery-unconfirmed",
      running: "uncollected",
      "needs-attention": "uncollected",
      completed: "completed",
      failed: "failed",
      uncertain: "delivery-unconfirmed",
    }[status];
    for (const liveStatus of ["idle", "closed"] as const)
      expect(
        await fixture(
          { ...original, status },
          { ...live, status: liveStatus },
        )(findActivityCandidates),
      ).toMatchObject([{ reason }]);
    expect(await fixture({ ...original, status }, null)(findActivityCandidates)).toMatchObject([
      { reason: reason === "uncollected" ? "blocked" : reason },
    ]);
    expect(
      await fixture(
        { ...original, status },
        { ...live, status: "running", attention: true },
      )(findActivityCandidates),
    ).toMatchObject([{ group: "needs-you", reason: "attention" }]);
  }
  expect(
    await fixture(
      { ...original, kind: "attached", status: "running" },
      live,
    )(findActivityCandidates),
  ).toMatchObject([{ group: "waiting", reason: "attached" }]);
});

test("Inbox keeps explicit attention on linked sessions and hides their private context", async () => {
  const task = { ...original, kind: "attached", status: "running" } as const;
  const session = { ...live, cwd: "/SECRET/PAYMENTS/" };
  expect(await fixture(task, session)(readActivityInbox)).toEqual([]);
  const rows = await fixture(task, { ...session, attention: true })(readActivityInbox);
  expect(rows).toMatchObject([
    {
      project: "PAYMENTS",
      tasks: [{ taskId: 1, friend: "max", nextStep: expect.stringContaining("Review") }],
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain("SECRET");
  expect(
    await fixture(task, { ...session, attention: true }, "other-host")(readActivityInbox),
  ).toEqual([]);
});

test("Activity advances the task, excludes unlinked sessions, and projects only public fields", async () => {
  const run = fixture(original, live, original.host, {
    ...original,
    id: 2,
    requestId: "two",
    kind: "followup",
    parentId: 1,
  });
  const snapshot = await run(readActivity);
  expect(snapshot.groups.recentlyFinished).toMatchObject([{ taskId: 2, originTaskId: 1 }]);
  expect(snapshot.followedCount).toBe(1);
  expect(JSON.stringify(snapshot)).not.toContain("SECRET");
  expect(Object.keys(snapshot.groups.recentlyFinished[0]!).toSorted()).toEqual([
    "friend",
    "group",
    "liveStatus",
    "origin",
    "originTaskId",
    "reason",
    "revision",
    "runtimeLabel",
    "target",
    "taskId",
    "taskStatus",
    "updatedAt",
  ]);
  const orphan = fixture(original, live, original.host, undefined, false, false);
  expect(await orphan(findActivityCandidates)).toEqual([]);
  const elsewhere = fixture(original, live, "other host");
  expect(await elsewhere(findActivityCandidates)).toEqual([]);
  expect(
    await elsewhere(
      Effect.flip(
        setActivityWatch({
          host: original.host,
          agentId: original.agentId,
          originTaskId: 1,
          expectedRevision: 1,
          followed: true,
        }),
      ),
    ),
  ).toMatchObject({ code: "conflict" });
});

test("Activity handles team plans and the half-open 24-hour window", async () => {
  const old = fixture({ ...original, updatedAt: "2026-01-01T00:00:00.000Z" }, live);
  expect(await old(readActivity)).toMatchObject({
    followedCount: 1,
    groups: { recentlyFinished: [] },
  });
  expect(await old(findActivityCandidates)).toMatchObject([{ group: "quiet", followed: true }]);
  const plan = (body: string) =>
    fixture(
      {
        ...original,
        kind: "group",
        target: "@team",
        result: "Plan\n```friends-assignments\n" + body + "\n```",
      },
      live,
    )(findActivityCandidates);
  expect(await plan('{"assignments":[{"member":"dev","instructions":"do work"}]}')).toMatchObject([
    { group: "waiting", reason: "awaiting-team" },
  ]);
  expect(
    await plan('{"assignments":[{"member":"dev","instructions":"do work","dependsOn":["dev"]}]}'),
  ).toMatchObject([{ group: "needs-you", reason: "blocked" }]);
});

test("Activity shares one eight-second deadline across runtime host and discovery", async () => {
  const program = Effect.gen(function* () {
    const read = Effect.flip(readActivity).pipe(
      Effect.provideService(Ledger, {
        listSessionIds: () => Effect.succeed([]),
      } as unknown as typeof Ledger.Service),
      Effect.provideService(HostEnv, { now: () => now } as typeof HostEnv.Service),
      Effect.provideService(AgentRuntime, {
        name: "scripted",
        host: () => Effect.as(Effect.sleep("4 seconds"), original.host),
        discover: () => Effect.as(Effect.sleep("5 seconds"), []),
      } as unknown as typeof AgentRuntime.Service),
    );
    const fiber = yield* Effect.forkChild(read);
    yield* TestClock.adjust("8 seconds");
    return yield* Fiber.join(fiber);
  });
  const error = await Effect.runPromise(Effect.provide(program, TestClock.layer()));
  expect(error).toMatchObject({ code: "unavailable", message: "Runtime discovery timed out." });
});

test("Activity and the directory agree on verified session ownership", async () => {
  for (const confirmed of [true, false]) {
    const run = fixture(original, live, original.host, undefined, confirmed, false);
    const rows = await run(discoverSessions({ all: true, inbox: false }));
    expect(rows.find((row) => row.agentId === live.agentId)).toMatchObject({
      friend: confirmed ? "max" : null,
      taskId: 1,
      summary: original.prompt,
    });
    expect(rows.find((row) => row.agentId === "other")?.friend).toBeNull();
    expect(await run(findActivityCandidates)).toHaveLength(confirmed ? 1 : 0);
  }
});

test("Activity isolates broken conversations and retains a private Unfollow handle", async () => {
  const blocked = new FriendsError({ code: "blocked", message: "PRIVATE CORRUPT VALUE" });
  for (const kind of [
    "missing-link",
    "unreadable-link",
    "bad-origin",
    "conversation",
    "history",
    "receipt",
    "team",
  ] as const) {
    for (const followed of [true, false]) {
      const brokenId = original.agentId;
      const healthy = { ...original, id: 2, agentId: "healthy", requestId: "healthy" };
      const broken =
        kind === "team"
          ? {
              ...original,
              kind: "group" as const,
              target: "@test",
              result:
                'Plan\n```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```',
            }
          : original;
      const run = fixture(
        broken,
        { ...live, status: kind === "team" ? "idle" : "permission" },
        original.host,
        undefined,
        true,
        followed,
        (ledger) => ({
          listSessionIds: () => Effect.succeed([brokenId, healthy.agentId]),
          listSessionWatches: () =>
            Effect.map(ledger.listSessionWatches(), (rows) => [
              ...rows,
              { ...rows[0]!, agentId: healthy.agentId, followed: true },
            ]),
          session: (id) =>
            id === healthy.agentId
              ? Effect.map(ledger.session(id), (link) => ({
                  ...link!,
                  agentId: id,
                  taskId: healthy.id,
                }))
              : kind === "missing-link"
                ? Effect.succeed(null)
                : kind === "unreadable-link"
                  ? Effect.fail(blocked)
                  : kind === "bad-origin"
                    ? Effect.map(ledger.session(id), (link) => ({
                        ...link!,
                        friend: "PRIVATE CORRUPT VALUE",
                      }))
                    : ledger.session(id),
          getTask: (id) => (id === healthy.id ? Effect.succeed(healthy) : ledger.getTask(id)),
          conversation: (id) =>
            id === healthy.id
              ? Effect.succeed({ root: healthy, tasks: [healthy] })
              : kind === "conversation"
                ? Effect.fail(blocked)
                : ledger.conversation(id),
          tasksForSession: (id) =>
            id === healthy.agentId
              ? Effect.succeed([{ _tag: "Task", task: healthy, local: true }])
              : kind === "history"
                ? Effect.fail(blocked)
                : ledger.tasksForSession(id),
          receipt: (scope, id) =>
            id === "healthy"
              ? Effect.succeed({
                  requestScope: scope,
                  requestId: id,
                  taskId: 2,
                  status: "delivered",
                  agentId: "healthy",
                  messageId: "m2",
                  attempts: 1,
                  detail: null,
                  updatedAt: now,
                })
              : kind === "receipt"
                ? Effect.fail(blocked)
                : ledger.receipt(scope, id),
          decisions: () => (kind === "team" ? Effect.fail(blocked) : Effect.succeed([])),
        }),
      );
      const snapshot = await run(readActivity);
      expect(snapshot.groups.recentlyFinished).toMatchObject([{ taskId: 2 }]);
      const rows = await run(findActivityCandidates);
      expect(rows.map((row) => row.taskId)).toContain(2);
      expect(snapshot.groups.needsYou).toHaveLength(followed ? 1 : 0);
      expect(rows).toHaveLength(followed ? 2 : 1);
      if (followed) {
        expect(snapshot.groups.needsYou[0]).toMatchObject({
          reason: "blocked",
          taskStatus: "unreadable",
          liveStatus: kind === "team" ? "idle" : "permission",
          revision: 1,
        });
        const card = await run(readActivityCard(false));
        expect(card.rows[0]?.handle).toMatchObject({
          host: original.host,
          agentId: brokenId,
          expectedRevision: 1,
        });
      }
      expect(JSON.stringify(snapshot)).not.toContain("PRIVATE CORRUPT VALUE");
    }
  }
});

test("Activity candidate freshness applies equally to failed and uncertain missing sessions", async () => {
  for (const status of ["failed", "uncertain", "completed"] as const) {
    const task = { ...original, status, updatedAt: "2025-12-26T00:00:00.000Z" };
    const hidden = fixture(task, null, original.host, undefined, true, false);
    expect(await hidden(findActivityCandidates)).toEqual([]);
    const followed = fixture(task, null);
    expect((await followed(readActivity)).followedCount).toBe(1);
    if (status !== "completed")
      expect((await followed(readActivity)).groups.needsYou).toHaveLength(1);
    expect(await followed(findActivityCandidates)).toMatchObject([{ followed: true }]);
    const present = fixture(task, live, original.host, undefined, true, false);
    expect(await present(findActivityCandidates)).toMatchObject([{ followed: false }]);
    const fresh = fixture({ ...task, updatedAt: now }, null, original.host, undefined, true, false);
    expect(await fresh(findActivityCandidates)).toHaveLength(1);
  }
});

test("Activity and the live directory rank reclaimed turns by execution rather than task ID", async () => {
  const old = "2026-01-01T23:00:00.000Z";
  for (const [status, retryAt, nextAt, retryReceipt, nextReceipt] of [
    ["running", old, now, "delivered", "delivered"],
    ["completed", now, old, "delivered", "delivered"],
    ["completed", now, now, "delivered", "failed"],
    ["completed", now, now, "delivered", "delivered"],
  ] as const) {
    const retry = { ...original, id: 2, requestId: "retry", status, updatedAt: old };
    const next = { ...original, id: 3, requestId: "next", updatedAt: nextAt };
    const tasks = [next, retry, { ...original, updatedAt: old }];
    const run = fixture(tasks[2]!, live, original.host, undefined, true, true, () => ({
      tasksForSession: (agentId) =>
        Effect.succeed(
          agentId === original.agentId
            ? tasks.map((task) => ({ _tag: "Task" as const, task, local: true }))
            : [],
        ),
      receipt: (requestScope, requestId) =>
        Effect.succeed({
          requestScope,
          requestId,
          taskId: tasks.find((task) => task.requestId === requestId)!.id,
          agentId: original.agentId,
          messageId: requestId,
          attempts: requestId === "retry" ? 2 : 1,
          status: requestId === "next" ? nextReceipt : retryReceipt,
          updatedAt: requestId === "retry" ? retryAt : requestId === "next" ? nextAt : old,
          detail: null,
        }),
    }));
    const expected =
      status === "completed" && retryAt === nextAt && nextReceipt === "delivered" ? 3 : 2;
    expect(await run(findActivityCandidates)).toMatchObject([
      { taskId: expected, originTaskId: 1 },
    ]);
    expect(Object.values((await run(readActivity)).groups).flat()).toMatchObject([
      { taskId: expected },
    ]);
    const directory = await run(discoverSessions({ all: true, inbox: false }));
    expect(directory.find(({ agentId }) => agentId === original.agentId)?.taskId).toBe(expected);
  }
});

test("Activity refuses Unfollow when its link is missing or its conversation is unreadable", async () => {
  for (const missing of [true, false]) {
    let writes = 0;
    const run = fixture(original, live, original.host, undefined, true, true, () => ({
      ...(missing
        ? { session: () => Effect.succeed(null) }
        : {
            conversation: () =>
              Effect.fail(new FriendsError({ code: "blocked", message: "Damaged conversation" })),
          }),
      setSessionWatch: () =>
        Effect.sync(() => {
          writes++;
          return { changed: true, watch: null };
        }),
    }));
    expect((await run(readActivity)).groups.needsYou).toMatchObject([
      { taskStatus: "unreadable", revision: 1 },
    ]);
    expect(
      await run(
        Effect.result(
          setActivityWatch({
            host: original.host,
            agentId: original.agentId,
            originTaskId: 1,
            expectedRevision: 1,
            followed: false,
          }),
        ),
      ),
    ).toMatchObject({ _tag: "Failure", failure: { code: missing ? "not-found" : "blocked" } });
    expect(writes).toBe(0);
  }
});

test("Activity and live sessions ignore metadata changes after execution", async () => {
  const early = "2026-01-01T20:00:00.000Z";
  const later = "2026-01-01T21:00:00.000Z";
  const first = { ...original, updatedAt: now };
  const second = {
    ...original,
    id: 2,
    requestId: "two",
    parentId: 1,
    kind: "followup" as const,
    updatedAt: later,
  };
  const run = fixture(first, live, original.host, second, true, true, (ledger) => ({
    receipt: (scope, id) =>
      Effect.map(
        ledger.receipt(scope, id),
        (receipt) => receipt && { ...receipt, updatedAt: id === first.requestId ? early : later },
      ),
  }));
  expect((await run(readActivity)).groups.recentlyFinished).toMatchObject([{ taskId: 2 }]);
  const directory = await run(discoverSessions({ all: true, inbox: false }));
  expect(directory.find(({ agentId }) => agentId === first.agentId)?.taskId).toBe(2);
});

const fixtureReceipt = (task: Task, agentId: string): DeliveryReceipt => ({
  taskId: task.id,
  requestScope: task.requestScope,
  requestId: task.requestId,
  agentId,
  messageId: "sent",
  status: "delivered",
  updatedAt: task.updatedAt,
  attempts: 1,
  detail: null,
});

test("Activity only waits for team work that can still progress", async () => {
  for (const [mode, workerState, synthesisStatus, group, reason] of [
    ["synthesis", "rejected", null, "needsYou", "blocked"],
    ["synthesis", "failed", null, "needsYou", "blocked"],
    ["synthesis", "completed", "failed", "needsYou", "blocked"],
    ["synthesis", "completed", "uncertain", "needsYou", "blocked"],
    ["synthesis", "completed", null, "waiting", "awaiting-team"],
    ["synthesis", "completed", "running", "waiting", "awaiting-team"],
    ["synthesis", "completed", "completed", "recentlyFinished", "completed"],
    ["dependent", "completed", null, "waiting", "awaiting-team"],
    ["dependent", "repaired", null, "needsYou", "blocked"],
    ["dependent", "uncertain", null, "needsYou", "blocked"],
    ["dependent", "running", null, "waiting", "awaiting-team"],
    ["synthesis", "repaired", null, "needsYou", "blocked"],
    ["queued", "completed", null, "waiting", "awaiting-team"],
    ["queued", "repaired", null, "needsYou", "blocked"],
  ] as const) {
    const assignments = [{ member: "dev", instructions: "work" }];
    const plan = {
      assignments:
        mode === "dependent"
          ? [...assignments, { member: "qa", instructions: "review", dependsOn: ["dev"] }]
          : assignments,
      synthesize: mode === "synthesis",
    };
    const lead: Task = {
      ...original,
      kind: "group",
      target: "@team",
      result: "Plan\n```friends-assignments\n" + JSON.stringify(plan) + "\n```",
    };
    const worker: Task = {
      ...original,
      id: 2,
      kind: "delegated",
      parentId: 1,
      friend: "dev",
      agentId: "worker-agent",
      requestId: "worker",
      status:
        workerState === "repaired"
          ? "completed"
          : workerState === "rejected"
            ? "failed"
            : workerState,
    };
    const children: Task[] = workerState === "rejected" ? [] : [worker];
    if (synthesisStatus)
      children.push({
        ...original,
        id: 3,
        kind: "synthesis",
        parentId: 1,
        requestId: "synthesis",
        status: synthesisStatus,
      });
    const run = fixture(lead, live, original.host, undefined, true, true, (ledger) => ({
      decisions: () =>
        Effect.succeed([
          {
            taskId: 1,
            ordinal: 1,
            coordinator: lead.friend,
            member: worker.friend,
            instructions: "work",
            outcome: workerState === "rejected" ? "rejected" : "assigned",
            childTaskId: workerState === "rejected" ? null : worker.id,
            reason: workerState === "rejected" ? "Not a group member" : null,
            createdAt: now,
          },
        ]),
      children: () => Effect.succeed(children),
      conversation: () =>
        Effect.succeed({
          root:
            mode === "queued" ? { ...lead, requestScope: "run:@team", requestId: "run:one" } : lead,
          tasks: [lead, ...children],
        }),
      session: (id) =>
        id !== worker.agentId
          ? ledger.session(id)
          : Effect.map(ledger.session(lead.agentId), (link) => ({
              ...link!,
              taskId: worker.id,
              agentId: worker.agentId,
              friend: worker.friend,
              origin: "linked",
            })),
      receipt: (scope, id) => {
        const child = children.find((item) => item.requestId === id);
        return child
          ? Effect.succeed(
              fixtureReceipt(
                child,
                child === worker && workerState === "repaired" ? "original-agent" : child.agentId,
              ),
            )
          : ledger.receipt(scope, id);
      },
      retryAfter: () => Effect.succeed(null),
    }));
    expect(
      (await run(readActivity)).groups[group],
      `${mode} / ${workerState} / ${synthesisStatus}`,
    ).toMatchObject([{ taskId: 1, taskStatus: "completed", reason }]);
  }
});

test("Activity shares worker eligibility across capability dependencies and reassigned retries", async () => {
  for (const variant of ["healthy", "duplicate", "missing", "unreadable", "reassigned"] as const) {
    const duplicate = variant === "duplicate";
    const reassigned = variant === "reassigned";
    const assignments = [
      { capability: "engineer", instructions: "audit" },
      duplicate
        ? { member: "dev", instructions: "repeat audit" }
        : { member: "qa", instructions: "review", dependsOn: ["engineer"] },
    ];
    const lead: Task = {
      ...original,
      kind: "group",
      target: "@team",
      result: "Plan\n```friends-assignments\n" + JSON.stringify({ assignments }) + "\n```",
    };
    const worker: Task = {
      ...original,
      id: 2,
      kind: "delegated",
      parentId: lead.id,
      friend: "dev",
      agentId: "worker",
      requestId: "worker",
      status: reassigned ? "failed" : "completed",
    };
    const replacement: Task = {
      ...worker,
      id: 3,
      requestId: "replacement",
      agentId: "backup-session",
      friend: "backup",
      status: "completed",
    };
    const children = duplicate ? [] : reassigned ? [worker, replacement] : [worker];
    const run = fixture(lead, live, lead.host, undefined, true, true, (ledger) => ({
      conversation: () => Effect.succeed({ root: lead, tasks: [lead, ...children] }),
      decisions: () =>
        Effect.succeed([
          {
            taskId: lead.id,
            ordinal: 1,
            coordinator: lead.friend,
            member: worker.friend,
            instructions: "audit",
            outcome: duplicate ? "rejected" : "assigned",
            childTaskId: duplicate ? null : worker.id,
            reason: duplicate ? "rejected" : null,
            createdAt: now,
          },
        ]),
      children: () => Effect.succeed(children),
      session: (id) => (id === lead.agentId ? ledger.session(id) : Effect.succeed(null)),
      receipt: (scope, id) => {
        const task = children.find((child) => child.requestId === id);
        return task
          ? Effect.succeed(fixtureReceipt(task, task.agentId))
          : ledger.receipt(scope, id);
      },
      retryAfter: (task) =>
        Effect.succeed(reassigned && task.id === worker.id ? replacement : null),
    }));
    const snapshot = await run(
      Effect.provideService(readActivity, FriendRegistry, {
        readGroup: () =>
          Effect.succeed({
            name: "team",
            lead: lead.friend,
            members: [lead.friend, "dev", "qa", "backup"],
          }),
        readFriend: (member: string) =>
          member === "dev" && (variant === "unreadable" || variant === "missing" || reassigned)
            ? Effect.fail(
                new FriendsError({
                  code: variant === "missing" ? "not-found" : "blocked",
                  message: "Worker profile unavailable",
                }),
              )
            : Effect.succeed({ preset: "engineer", description: "" }),
      } as unknown as typeof FriendRegistry.Service),
    );
    const waiting = variant === "healthy" || reassigned;
    expect(snapshot.groups[waiting ? "waiting" : "needsYou"], variant).toMatchObject([
      {
        taskId: lead.id,
        reason: waiting ? "awaiting-team" : "blocked",
        taskStatus: "completed",
      },
    ]);
  }
});

test("Activity blocks missing and mismatched origin and follow-up receipts", async () => {
  const followup = {
    ...original,
    id: 2,
    kind: "followup",
    parentId: 1,
    sessionMode: "existing",
    requestId: "two",
  } satisfies Task;
  const change = {
    host: original.host,
    agentId: original.agentId,
    originTaskId: original.id,
    expectedRevision: 1,
    followed: false,
  };
  for (const requestId of [original.requestId, followup.requestId]) {
    for (const missing of [true, false]) {
      const run = fixture(original, live, original.host, followup, true, true, (ledger) => ({
        receipt: (scope, id) =>
          id === requestId
            ? Effect.map(ledger.receipt(scope, id), (receipt) =>
                !missing && receipt ? { ...receipt, agentId: "wrong-agent" } : null,
              )
            : ledger.receipt(scope, id),
        setSessionWatch: () => Effect.die("Damaged receipts must prevent watch writes"),
      }));
      const blocked = { reason: "blocked", taskStatus: "unreadable", revision: 1 };
      expect((await run(readActivity)).groups.needsYou, requestId).toMatchObject([blocked]);
      expect(await run(findActivityCandidates)).toMatchObject([blocked]);
      expect(await run(Effect.result(setActivityWatch(change)))).toMatchObject({
        _tag: "Failure",
        failure: { code: "blocked" },
      });
    }
  }
});

test("Activity blocks watch reads and changes when another agent's conversation receipt is damaged", async () => {
  const lead: Task = { ...original, kind: "group", target: "@team" };
  const worker: Task = {
    ...original,
    id: 2,
    kind: "delegated",
    parentId: 1,
    agentId: "worker-agent",
    friend: "dev",
    requestId: "worker",
  };
  for (const damage of ["healthy", "missing", "mismatched"] as const) {
    const run = fixture(lead, live, lead.host, undefined, true, true, (ledger) => ({
      conversation: () => Effect.succeed({ root: lead, tasks: [lead, worker] }),
      session: (id) => (id === lead.agentId ? ledger.session(id) : Effect.succeed(null)),
      receipt: (scope, id) =>
        id === worker.requestId
          ? Effect.succeed(
              damage === "missing"
                ? null
                : fixtureReceipt(worker, damage === "mismatched" ? "wrong-agent" : worker.agentId),
            )
          : ledger.receipt(scope, id),
      setSessionWatch: () => Effect.die("Damaged conversation must prevent watch writes"),
    }));
    const groups = (await run(readActivity)).groups;
    if (damage === "healthy") {
      expect(groups.recentlyFinished).toMatchObject([{ taskId: 1 }]);
      continue;
    }
    expect(groups.needsYou, damage).toMatchObject([
      { taskId: 1, taskStatus: "unreadable", reason: "blocked", revision: 1 },
    ]);
    const change = {
      host: lead.host,
      agentId: lead.agentId,
      originTaskId: lead.id,
      expectedRevision: 1,
      followed: false,
    };
    expect(await run(Effect.result(setActivityWatch(change)))).toMatchObject({
      _tag: "Failure",
      failure: { code: "blocked" },
    });
  }
});

test("Activity counts uncertain assignments toward the default execution limit", async () => {
  for (const [uncertain, liveWorker, expected, reason] of [
    [3, false, "waiting", "awaiting-team"],
    [4, false, "needsYou", "blocked"],
    [3, true, "waiting", "awaiting-team"],
  ] as const) {
    const items = ["dev", "qa", "reviewer", "tester", "backup"];
    const lead: Task = {
      ...original,
      kind: "group",
      target: "@team",
      result:
        "Plan\n```friends-assignments\n" +
        JSON.stringify({
          assignments: items.map((member) => ({ member, instructions: "audit" })),
        }) +
        "\n```",
    };
    const workers = items.slice(0, liveWorker ? uncertain + 1 : uncertain).map(
      (friend, i): Task => ({
        ...original,
        id: i + 2,
        kind: "delegated",
        parentId: lead.id,
        friend,
        agentId: friend,
        requestId: friend,
        status: liveWorker && i === uncertain ? "running" : "uncertain",
      }),
    );
    const run = fixture(lead, live, lead.host, undefined, true, true, (ledger) => ({
      conversation: () => Effect.succeed({ root: lead, tasks: [lead, ...workers] }),
      children: () => Effect.succeed(workers),
      decisions: () =>
        Effect.succeed(
          workers.map((worker, i) => ({
            taskId: lead.id,
            ordinal: i + 1,
            coordinator: lead.friend,
            member: worker.friend,
            instructions: "audit",
            outcome: "assigned",
            childTaskId: worker.id,
            reason: null,
            createdAt: now,
          })),
        ),
      session: (id) => (id === lead.agentId ? ledger.session(id) : Effect.succeed(null)),
      receipt: (scope, id) => {
        const worker = workers.find((task) => task.requestId === id);
        return worker
          ? Effect.succeed({
              ...fixtureReceipt(worker, worker.agentId),
              status: worker.status === "uncertain" ? "uncertain" : "delivered",
            })
          : ledger.receipt(scope, id);
      },
      retryAfter: () => Effect.succeed(null),
    }));
    expect(
      (await run(readActivity)).groups[expected],
      `uncertain=${uncertain} live=${liveWorker}`,
    ).toMatchObject([{ taskId: lead.id, reason, taskStatus: "completed" }]);
  }
});

test("automatic reuse checks adapter provenance even on refused follow-ups", async () => {
  const first: Task = {
    ...original,
    friend: "alex",
    target: "alex",
    requestScope: "ask:alex",
    prompt: "warehouse schedules",
  };
  const third: Task = {
    ...first,
    id: 3,
    kind: "followup",
    parentId: first.id,
    sessionMode: "existing",
    requestId: "local-followup",
    prompt: "review invoice totals",
  };
  for (const [requestId, status, decision] of [
    ["local-refused-2", "failed", "reuse"],
    ...ADAPTER_REQUEST_PREFIXES.map(
      (prefix) => [prefix + (prefix === "slack:" ? "dm:2" : "2"), "failed", "none"] as const,
    ),
    ["slack:dm:2", "delivered", "none"],
  ] as const) {
    const second: Task = {
      ...third,
      id: 2,
      prompt: "update shipping labels",
      requestId,
      status: status === "failed" ? "failed" : "completed",
    };
    const history = [third, second, first];
    const run = fixture(first, live, first.host, third, true, false, () => ({
      conversation: () => Effect.succeed({ root: first, tasks: history }),
      tasksForSession: (id) =>
        Effect.succeed(
          id === first.agentId
            ? history.map((task) => ({
                _tag: "Task",
                task,
                local: !isAdapterRequestId(task.requestId),
              }))
            : [],
        ),
      receipt: (_scope, id) => {
        const task = history.find((entry) => entry.requestId === id)!;
        return Effect.succeed({
          ...fixtureReceipt(task, task.agentId),
          status: task.id === second.id ? status : "delivered",
        });
      },
      unsettledOn: () => Effect.succeed(null),
    }));
    const registry = {
      readFriend: () => Effect.succeed({ name: first.friend }),
      listFriends: () => Effect.succeed([]),
    } as unknown as typeof FriendRegistry.Service;
    const route = (ask?: { name: string; model: string }) =>
      run(
        planRoute(first.friend, first.prompt, ask).pipe(
          Effect.provideService(HostEnv, { cwd: live.cwd } as typeof HostEnv.Service),
          Effect.provideService(FriendRegistry, registry),
        ),
      );
    expect(await route({ name: first.friend, model: "test" }), requestId).toMatchObject({
      decision,
      match: decision === "reuse" ? { taskId: third.id } : null,
    });
    expect(await route(), requestId).toMatchObject({
      decision: "reuse",
      match: { taskId: third.id, agentId: first.agentId },
    });
  }
});

test("routing keeps unreadable refusals local and preserves the five verified prompts", async () => {
  const healthy: Task = { ...original, id: 7, prompt: "login redirect" };
  const other: Task = {
    ...original,
    agentId: "other",
    friend: "alex",
    target: "alex",
    requestScope: "ask:alex",
    requestId: "alex-1",
    prompt: "invoice audit",
  };
  const history = [
    other,
    ...[2, 3, 4, 5, 6].map(
      (id): Task => ({
        ...other,
        id,
        requestId: "alex-" + id,
        kind: "followup",
        parentId: id - 1,
        status: id === 6 ? "failed" : "completed",
        prompt: id === 6 ? "warehouse schedules" : "unrelated " + id,
      }),
    ),
  ].toReversed();
  for (const evidence of ["corrupt", "missing", "refused"] as const) {
    const run = fixture(healthy, live, healthy.host, undefined, true, false, (ledger) => {
      const otherLink = Effect.map(ledger.session(healthy.agentId), (link) => ({
        ...link!,
        agentId: other.agentId,
        friend: other.friend,
        taskId: other.id,
      }));
      return {
        listSessions: () =>
          Effect.all([ledger.session(healthy.agentId), otherLink]).pipe(
            Effect.map(([link, damaged]) => [link!, damaged]),
          ),
        session: (id) => (id === other.agentId ? otherLink : ledger.session(id)),
        tasksForSession: (id) =>
          id === other.agentId
            ? Effect.succeed(history.map((task) => ({ _tag: "Task", task, local: true })))
            : ledger.tasksForSession(id),
        getTask: (id) =>
          id === healthy.id
            ? ledger.getTask(id)
            : Effect.succeed(history.find((task) => task.id === id)!),
        conversation: (id) =>
          id === healthy.id
            ? ledger.conversation(id)
            : Effect.succeed({ root: other, tasks: history }),
        receipt: (scope, id) => {
          const task = history.find((entry) => entry.requestId === id);
          if (!task) return ledger.receipt(scope, id);
          if (task.id !== 6) return Effect.succeed(fixtureReceipt(task, task.agentId));
          if (evidence === "corrupt")
            return Effect.fail(
              new FriendsError({ code: "blocked", message: "Unreadable refusal" }),
            );
          return Effect.succeed(
            evidence === "missing"
              ? null
              : {
                  ...fixtureReceipt(task, task.agentId),
                  status: "failed",
                },
          );
        },
        unsettledOn: () => Effect.succeed(null),
      };
    });
    const route = (name: string, topic: string) =>
      run(
        planRoute(name, topic, { name, model: "test" }).pipe(
          Effect.provideService(HostEnv, { cwd: live.cwd } as typeof HostEnv.Service),
          Effect.provideService(FriendRegistry, {
            listFriends: () => Effect.succeed([]),
          } as unknown as typeof FriendRegistry.Service),
          Effect.result,
        ),
      );
    expect(await route("max", "login redirect"), evidence).toMatchObject({
      _tag: "Success",
      success: { decision: "reuse", match: { taskId: healthy.id } },
    });
    if (evidence === "corrupt") {
      for (const topic of ["invoice audit", "warehouse schedules"])
        expect(await route("alex", topic)).toMatchObject({
          _tag: "Failure",
          failure: { code: "blocked" },
        });
    } else {
      expect(await route("alex", "invoice audit"), evidence).toMatchObject({
        _tag: "Success",
        success: { decision: evidence === "missing" ? "none" : "reuse" },
      });
    }
  }
});

test("Activity keeps the verified coordinator follow-up in Find sessions and on the watchlist", async () => {
  const unsupported = new FriendsError({ code: "blocked", message: "Unreadable state" });
  for (const damaged of [
    "none",
    "prerequisite",
    "group",
    "queue",
    "synthesis-lead",
    "ledger",
  ] as const) {
    for (const followed of [false, true]) {
      const origin: Task = {
        ...original,
        friend: "alex",
        kind: "group",
        target: "@team",
        requestScope: damaged === "queue" ? "run:@team" : "ask:@team",
        requestId: damaged === "queue" ? "run:queue" : "origin",
      };
      const prerequisite = { member: "max", instructions: "audit" };
      const synthesis = damaged === "synthesis-lead";
      const latest: Task = {
        ...origin,
        id: 2,
        kind: "followup",
        parentId: 1,
        sessionMode: "existing",
        requestId: "follow-up",
        updatedAt: "2026-01-02T00:01:00.000Z",
        result:
          "Plan\n```friends-assignments\n" +
          JSON.stringify({
            synthesize: synthesis,
            assignments: synthesis
              ? [prerequisite]
              : [prerequisite, { member: "qa", instructions: "verify", dependsOn: ["max"] }],
          }) +
          "\n```",
      };
      const worker: Task = {
        ...original,
        id: 3,
        kind: "delegated",
        parentId: latest.id,
        requestId: "worker",
        agentId: "worker",
      };
      const children = synthesis
        ? [
            worker,
            {
              ...worker,
              id: 4,
              kind: "synthesis" as const,
              agentId: "synthesis",
              requestId: "synthesis",
              status: "running" as const,
            },
          ]
        : [worker];
      const run = fixture(origin, live, origin.host, latest, true, followed, () => ({
        conversation: () => Effect.succeed({ root: origin, tasks: [origin, latest, ...children] }),
        children: () => Effect.succeed(children),
        decisions: () =>
          damaged === "ledger"
            ? Effect.fail(unsupported)
            : Effect.succeed([
                {
                  taskId: latest.id,
                  ordinal: 1,
                  coordinator: latest.friend,
                  member: worker.friend,
                  instructions: "audit",
                  outcome: "assigned",
                  childTaskId: worker.id,
                  reason: null,
                  createdAt: now,
                },
              ]),
        receipt: (_scope, requestId) => {
          const task = [origin, latest, ...children].find((entry) => entry.requestId === requestId);
          return Effect.succeed(task ? fixtureReceipt(task, task.agentId) : null);
        },
        retryAfter: () => Effect.succeed(null),
      }));
      const card = await run(
        readActivityCard(!followed).pipe(
          Effect.provideService(FriendRegistry, {
            readGroup: () =>
              damaged === "group"
                ? Effect.fail(unsupported)
                : Effect.succeed({
                    name: "team",
                    lead: origin.friend,
                    members: [origin.friend, "max", "qa"],
                  }),
            readFriend: (name: string) =>
              (damaged === "prerequisite" && name === "max") ||
              (damaged === "synthesis-lead" && name === origin.friend)
                ? Effect.fail(unsupported)
                : Effect.succeed({ preset: "engineer", description: "" }),
          } as unknown as typeof FriendRegistry.Service),
          Effect.provideService(RunQueue, {
            list: () => Effect.fail(unsupported),
          } as unknown as typeof RunQueue.Service),
        ),
      );
      if (damaged === "ledger") {
        if (followed)
          expect(card.rows).toMatchObject([
            { item: { taskId: 1, taskStatus: "unreadable", reason: "blocked" } },
          ]);
        else expect(card.rows).toEqual([]);
        continue;
      }
      expect(card.rows, damaged + " / " + followed).toMatchObject([
        {
          followed,
          item: {
            taskId: 2,
            originTaskId: 1,
            friend: "alex",
            target: "@team",
            updatedAt: latest.updatedAt,
            taskStatus: "completed",
            group: damaged === "none" ? "waiting" : "needs-you",
            reason: damaged === "none" ? "awaiting-team" : "blocked",
          },
        },
      ]);
    }
  }
});

test("Activity keeps an independent slot viable when its sibling profile is missing", async () => {
  const lead: Task = {
    ...original,
    friend: "alex",
    kind: "group",
    target: "@team",
    result:
      'Plan\n```friends-assignments\n{"assignments":[{"member":"qa","instructions":"audit"},{"member":"max","instructions":"review"}]}\n```',
  };
  const worker: Task = {
    ...original,
    id: 2,
    kind: "delegated",
    parentId: lead.id,
    agentId: "worker",
    requestId: "max-review",
    status: "running",
  };
  for (const running of [false, true]) {
    const run = fixture(lead, live, lead.host, undefined, true, true, (ledger) => ({
      conversation: () => Effect.succeed({ root: lead, tasks: running ? [lead, worker] : [lead] }),
      children: () => Effect.succeed(running ? [worker] : []),
      decisions: () =>
        Effect.succeed(
          running
            ? [
                {
                  taskId: lead.id,
                  ordinal: 2,
                  coordinator: lead.friend,
                  member: worker.friend,
                  instructions: "review",
                  outcome: "assigned",
                  childTaskId: worker.id,
                  reason: null,
                  createdAt: now,
                },
              ]
            : [],
        ),
      receipt: (scope, id) =>
        id === worker.requestId
          ? Effect.succeed(fixtureReceipt(worker, worker.agentId))
          : ledger.receipt(scope, id),
      retryAfter: () => Effect.succeed(null),
    }));
    for (const code of ["not-found", "blocked"] as const) {
      const snapshot = await run(
        Effect.provideService(readActivity, FriendRegistry, {
          readGroup: () =>
            Effect.succeed({ name: "team", lead: "alex", members: ["alex", "qa", "max"] }),
          readFriend: (name: string) =>
            name === "qa"
              ? Effect.fail(new FriendsError({ code, message: "QA profile unavailable" }))
              : Effect.succeed({ preset: "engineer", description: "" }),
        } as unknown as typeof FriendRegistry.Service),
      );
      const waiting = code === "not-found";
      expect(
        snapshot.groups[waiting ? "waiting" : "needsYou"],
        `${code} / running=${running}`,
      ).toMatchObject([
        { taskId: lead.id, taskStatus: "completed", reason: waiting ? "awaiting-team" : "blocked" },
      ]);
    }
  }
});

test.each([
  ["reclaimed running", 2, "running", true, "delivered", "waiting", "awaiting-team"],
  ["reclaimed completed", 2, "completed", true, "delivered", "recentlyFinished", "completed"],
  ["new running", 4, "running", true, "delivered", "waiting", "awaiting-team"],
  ["new completed", 4, "completed", true, "delivered", "recentlyFinished", "completed"],
  ["delivered repeat", 2, "completed", false, "delivered", "needsYou", "blocked"],
  ["reclaimable repeat", 2, "failed", false, "failed", "waiting", "awaiting-team"],
  ["pinned retry repeat", 2, "failed", false, "failed", "needsYou", "blocked"],
] as const)(
  "Activity resolves recorded conversation assignments: %s",
  async (label, id, status, assigned, receiptStatus, group, reason) => {
    const root: Task = {
      ...original,
      friend: "alex",
      kind: "group",
      target: "@team",
      requestScope: "ask:@team",
    };
    const instructions = id === 2 ? "audit redirect" : "verify redirect";
    const turn: Task = {
      ...root,
      id: 3,
      kind: "followup",
      parentId: 1,
      sessionMode: "existing",
      requestId: "follow-up",
      result:
        "Plan\n```friends-assignments\n" +
        JSON.stringify({ assignments: [{ member: "max", instructions }] }) +
        "\n```",
    };
    const worker: Task = {
      ...original,
      id,
      kind: "delegated",
      parentId: id === 2 ? root.id : turn.id,
      agentId: "worker",
      prompt: instructions,
      requestId: "max:" + textHash(instructions),
      requestScope: "delegate:1",
      status,
    };
    const earlierFailed: Task = {
      ...worker,
      id: 2,
      parentId: root.id,
      requestId: "max:" + textHash("audit redirect"),
      prompt: "audit redirect",
      agentId: "refused",
      status: "failed",
    };
    const tasks = id === 2 ? [root, worker, turn] : [root, earlierFailed, turn, worker];
    for (const followed of [false, true]) {
      const run = fixture(root, live, root.host, turn, true, followed, () => ({
        conversation: () => Effect.succeed({ root, tasks }),
        children: (parentId) =>
          Effect.succeed(tasks.filter((entry) => entry.parentId === parentId)),
        decisions: (taskId) =>
          Effect.succeed(
            assigned && taskId === turn.id
              ? [
                  {
                    taskId: turn.id,
                    ordinal: 1,
                    coordinator: "alex",
                    member: "max",
                    instructions,
                    outcome: "assigned",
                    childTaskId: worker.id,
                    reason: null,
                    createdAt: now,
                  },
                ]
              : [],
          ),
        receipt: (scope, key) => {
          const entry = tasks.find((task) => task.requestScope === scope && task.requestId === key);
          return Effect.succeed(
            entry
              ? {
                  ...fixtureReceipt(entry, entry.agentId),
                  status:
                    entry === worker
                      ? receiptStatus
                      : entry === earlierFailed
                        ? "failed"
                        : "delivered",
                  messageId:
                    label === "pinned retry repeat" && entry === worker
                      ? "friends-retry-owner"
                      : "sent",
                }
              : null,
          );
        },
        retryAfter: () => Effect.succeed(null),
      }));
      const expected = { taskId: turn.id, originTaskId: root.id, taskStatus: "completed", reason };
      const card = await run(readActivityCard(true));
      expect(card.rows).toMatchObject([{ followed, item: expected }]);
      const activity = await run(readActivity);
      expect(activity.groups[group]).toMatchObject(followed ? [expected] : []);
    }
  },
);
