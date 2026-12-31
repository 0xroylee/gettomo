import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRuntime,
  FriendRegistry,
  Friends,
  FriendsError,
  HostEnv,
  Ledger,
  RunQueue,
  MonitorStore,
  CheckRunner,
  type Decision,
  type DeliveryReceipt,
  type SessionLink,
  type Task,
} from "@gettomo/core";
import { Effect } from "effect";
import { BotRequestError } from "../src/bot-api.ts";
import { drain, enqueue } from "../src/bridge.ts";
import { configureChannel, type Execute } from "../src/config.ts";
import type { Transport } from "../src/socket.ts";
import { openStore, type Message, type Pairing } from "../src/state.ts";

const unreadable: Execute = async () => {
  throw new FriendsError({ code: "blocked", message: "PRIVATE SAVED DATA" });
};

async function withDiscord(use: (fixture: ReturnType<typeof discordFixture>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "gettomo-discord-"));
  try {
    const fixture = discordFixture(home);
    try {
      await use(fixture);
    } finally {
      fixture.store.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const slotKey = (task: number, ordinal: number) => `${task}:${ordinal}`;

function discordFixture(home: string) {
  const store = openStore(home, "discord");
  const { db } = store;
  const pairing = crypto.randomUUID();
  db.run(
    `INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken,dm)
      VALUES(1,?,'1234','1234','777','test.token','','max')`,
    [pairing],
  );
  store.rememberDiscordIdentity(pairing, "1234", "777");
  const p = store.current()!;
  const bind = (channel: string, target: string) =>
    db.run("INSERT INTO bindings(channel,target,share,revision) VALUES(?,?,1,?)", [
      channel,
      target,
      crypto.randomUUID(),
    ]);
  bind("C222", "max");
  const accept = (stamp: string, channel: string, text: string) =>
    enqueue(
      store,
      p,
      channel,
      stamp,
      stamp,
      text,
      true,
      channel.startsWith("D")
        ? { guild: "", thread: false, verifiedDM: channel.slice(1) }
        : { guild: "555", thread: false },
    );
  const message = (stamp: string) =>
    db
      .query<Message & { due: number }, [string]>("SELECT * FROM messages WHERE stamp=?")
      .get(stamp);
  const tasks = new Map<number, Task>();
  const receipts = new Map<string, DeliveryReceipt>();
  const sessionOverrides = new Map<string, Pick<SessionLink, "taskId" | "origin">>();
  const runtimeSends: string[] = [];
  const teamDecisions = new Map<string, Decision>();
  const friendDescriptions = new Map<string, string>();
  const posts: { channel: string; text: string }[] = [];
  let beforePost: ((text: string) => void | Promise<void>) | undefined;
  const transport: Pick<Transport, "post"> = {
    async post(channel, text, authorized, _root, delivery) {
      if (!authorized()) return;
      await beforePost?.(text);
      if (delivery && !(await delivery.verify())) return;
      if (authorized()) posts.push({ channel, text });
    },
  };
  const ledger = {
    claim: (input) =>
      Effect.sync(() => {
        const saved = receipts.get(input.requestId);
        const receipt = saved?.requestScope === input.scope ? saved : null;
        if (!receipt) {
          const id = Math.max(0, ...tasks.keys()) + 1;
          const task: Task = {
            ...input.task,
            id,
            status: "dispatching",
            requestScope: input.scope,
            requestId: input.requestId,
            result: null,
            error: null,
            createdAt: input.now,
            updatedAt: input.now,
          };
          const claim: DeliveryReceipt = {
            taskId: id,
            requestScope: input.scope,
            requestId: input.requestId,
            agentId: task.agentId,
            status: "sending",
            messageId: input.messageId,
            attempts: 1,
            detail: null,
            updatedAt: input.now,
          };
          tasks.set(id, task);
          receipts.set(input.requestId, claim);
          const guard = input.guard;
          if (guard && !teamDecisions.has(slotKey(guard.taskId, guard.ordinal)))
            teamDecisions.set(slotKey(guard.taskId, guard.ordinal), {
              taskId: guard.taskId,
              ordinal: guard.ordinal,
              coordinator: guard.coordinator,
              member: task.friend,
              instructions: task.prompt,
              outcome: "assigned",
              reason: null,
              childTaskId: task.id,
              createdAt: input.now,
            });
          return { _tag: "Claimed" as const, receipt: claim, task };
        }
        const task = tasks.get(receipt.taskId)!;
        if (receipt.status !== "failed") return { _tag: "Existing" as const, receipt, task };
        const claimed = { ...task, status: "dispatching" as const };
        const retry = { ...receipt, status: "sending" as const, attempts: receipt.attempts + 1 };
        tasks.set(task.id, claimed);
        receipts.set(receipt.requestId, retry);
        return { _tag: "Claimed" as const, receipt: retry, task: claimed };
      }),
    conversation: (id) =>
      Effect.sync(() => {
        let root = tasks.get(id)!;
        while (root.parentId !== null) root = tasks.get(root.parentId)!;
        const related = [root];
        for (const task of related)
          related.push(...[...tasks.values()].filter((child) => child.parentId === task.id));
        return { root, tasks: related };
      }),
    decisions: (id) => Effect.succeed([...teamDecisions.values()].filter((d) => d.taskId === id)),
    recordDecision: (decision) => Effect.succeed(decision),
    getTask: (id) => {
      const task = tasks.get(id);
      return task
        ? Effect.succeed(task)
        : Effect.fail(
            new FriendsError({
              code: "not-found",
              message: "Missing saved task",
            }),
          );
    },
    retryAfter: (task) =>
      Effect.succeed(
        [...tasks.values()].find(
          (next) =>
            next.requestScope === task.requestScope &&
            next.requestId === Friends.retryRequestId(task.id),
        ) ?? null,
      ),
    unsettledOn: () => Effect.succeed(null),
    updateTask: (id, patch) =>
      Effect.sync(() => {
        const task = { ...tasks.get(id)!, ...patch };
        tasks.set(id, task);
        return task;
      }),
    settleReceipt: ({ requestId, status, detail, now }) =>
      Effect.sync(() => {
        const saved = receipts.get(requestId)!;
        const prior = tasks.get(saved.taskId)!;
        if (saved.status === "delivered") return { task: prior, receipt: saved };
        const receipt = { ...saved, status, detail, updatedAt: now };
        const task =
          status === "delivered" ? prior : { ...prior, status, error: detail, updatedAt: now };
        receipts.set(requestId, receipt);
        tasks.set(task.id, task);
        return { task, receipt };
      }),
    receipt: (scope, request) =>
      Effect.sync(() => {
        const saved = receipts.get(request);
        return saved?.requestScope === scope ? saved : null;
      }),
    requestEvidence: (requestId) =>
      Effect.sync(() => ({
        tasks: [...tasks.values()]
          .filter((task) => task.requestId === requestId)
          .map((task) => task.id),
        receipts: [...receipts.values()]
          .filter((receipt) => receipt.requestId === requestId)
          .map((receipt) => receipt.taskId),
      })),
    session: (agentId) =>
      Effect.sync(() => {
        const task = [...tasks.values()].find((item) => item.agentId === agentId);
        return task
          ? {
              agentId,
              host: task.host,
              friend: task.friend,
              model: "test/model",
              taskId: task.id,
              origin: "created",
              createdAt: "",
              ...sessionOverrides.get(agentId),
            }
          : null;
      }),
    sessionWatch: () => Effect.succeed(null),
    listSessionWatches: () => Effect.succeed([]),
    setSessionWatch: () => Effect.succeed({ changed: false, watch: null }),
    linkSession: (session) => Effect.succeed(session),
  } satisfies Partial<typeof Ledger.Service>;
  const runtime = {
    editing: false,
    host: () => Effect.succeed("test-host"),
    discover: () =>
      Effect.sync(() =>
        [...tasks.values()].map((task) => ({
          agentId: task.agentId,
          model: "test/model",
          title: "Fixture",
          cwd: home,
          status: "idle",
          updatedAt: "",
          attention: false,
        })),
      ),
    start: ({ agentId }) =>
      Effect.sync(() => {
        runtimeSends.push(agentId);
      }),
    send: ({ agentId }) =>
      Effect.sync(() => {
        runtimeSends.push(agentId);
      }),
    awaitTurn: (agentId) =>
      Effect.succeed(
        agentId === "agent-1"
          ? { status: "completed", text: "Final team answer" }
          : { status: "running" },
      ),
  } satisfies Partial<typeof AgentRuntime.Service>;
  const registry = {
    home,
    groupPath: (name) => join(home, name),
    listGroups: () =>
      Effect.succeed([
        {
          _tag: "Readable" as const,
          group: { name: "team", lead: "max", members: ["max", "qa", "dev"], createdAt: "" },
        },
      ]),
    listFriends: () =>
      Effect.succeed(
        (["max", "qa", "dev"] as const).map((name) => ({
          _tag: "Readable" as const,
          friend: {
            name,
            preset: "engineer",
            model: "test/model",
            description: friendDescriptions.get(name) ?? "",
            role: "",
            memory: "",
            createdAt: "",
          },
        })),
      ),
    readGroup: (name) =>
      Effect.succeed({ name, lead: "max", members: ["max", "qa", "dev"], createdAt: "" }),
    readFriend: (name) =>
      Effect.succeed({
        name,
        preset: "engineer",
        model: "test/model",
        description: friendDescriptions.get(name) ?? "",
        role: "",
        memory: "",
        createdAt: "",
      }),
  } satisfies Partial<typeof FriendRegistry.Service>;
  const unavailable = () =>
    Effect.fail(
      new FriendsError({
        code: "blocked",
        message: "Monitor writes and checks are unavailable in this fixture.",
      }),
    );
  const execute: Execute = (program) =>
    Effect.runPromise(
      program.pipe(
        Effect.provideService(Ledger, ledger as unknown as typeof Ledger.Service),
        Effect.provideService(AgentRuntime, runtime as unknown as typeof AgentRuntime.Service),
        Effect.provideService(FriendRegistry, registry as unknown as typeof FriendRegistry.Service),
        Effect.provideService(HostEnv, { cwd: home, now: () => "", newId: () => "test-id" }),
        Effect.provideService(RunQueue, {} as typeof RunQueue.Service),
        Effect.provideService(MonitorStore, {
          list: () => Effect.succeed([]),
          get: unavailable,
          add: unavailable,
          stop: unavailable,
          update: unavailable,
        }),
        Effect.provideService(CheckRunner, {
          validate: unavailable,
          run: () => Effect.succeed(null),
          cancelAll: () => {},
        }),
      ),
    );
  const seedCompleted = (
    stamp: string,
    id: number,
    status: DeliveryReceipt["status"] = "delivered",
    identity = p,
  ) => {
    const row = message(stamp)!;
    const requestId = [
      "discord",
      identity.team,
      identity.bot,
      identity.owner,
      row.channel,
      stamp,
    ].join(":");
    const task: Task = {
      id,
      kind: "direct",
      target: "max",
      friend: "max",
      parentId: null,
      prompt: row.prompt,
      status: "completed",
      agentId: "agent-" + id,
      host: "test-host",
      sessionMode: "new",
      requestScope: "ask:max",
      requestId,
      result: "Result " + stamp,
      error: null,
      createdAt: "",
      updatedAt: "",
    };
    tasks.set(id, task);
    receipts.set(requestId, {
      taskId: id,
      requestScope: task.requestScope,
      requestId,
      status,
      agentId: task.agentId,
      messageId: "runtime-message",
      attempts: 1,
      detail: null,
      updatedAt: "",
    });
    return requestId;
  };
  const seedTeam = (
    stamp: string,
    mode: "healthy" | "worker" | "synthesis" | "retry" | "lead-only" | "before workers",
  ) => {
    const leadKey = seedCompleted(stamp, 1);
    const lead: Task = {
      ...tasks.get(1)!,
      kind: "group",
      target: "@team",
      requestScope: "ask:@team",
      result:
        mode === "lead-only"
          ? "Lead-only final answer"
          : 'PRIVATE-LEAD-PLAN\n```friends-assignments\n{"assignments":[{"member":"qa","instructions":"check"}]}\n```',
    };
    const worker: Task = {
      ...lead,
      id: 2,
      kind: "delegated",
      parentId: 1,
      agentId: "agent-2",
      target: "qa",
      friend: "qa",
      prompt: "check",
      requestScope: "delegate:1",
      requestId: "qa:28coq96ytfk",
      result: mode === "retry" ? null : "Worker result",
      status: mode === "retry" ? "failed" : "completed",
    };
    const final: Task = {
      ...lead,
      id: 3,
      kind: "synthesis",
      parentId: 1,
      sessionMode: "existing",
      prompt: "Summarize the worker results for task #1",
      requestScope: "synthesis:1",
      requestId: "final",
      status: "running",
      result: null,
    };
    const add = (task: Task, status: DeliveryReceipt["status"]) => {
      tasks.set(task.id, task);
      receipts.set(task.requestId, {
        ...receipts.get(leadKey)!,
        taskId: task.id,
        status,
        requestScope: task.requestScope,
        requestId: task.requestId,
        agentId: task.agentId,
      });
    };
    add(lead, "delivered");
    if (mode !== "lead-only" && mode !== "before workers") {
      add(worker, mode === "worker" || mode === "retry" ? "failed" : "delivered");
      if (mode !== "retry") add(final, mode === "synthesis" ? "failed" : "delivered");
      teamDecisions.set(slotKey(1, 1), {
        taskId: 1,
        ordinal: 1,
        coordinator: "max",
        member: "qa",
        instructions: "check",
        outcome: "assigned",
        reason: null,
        childTaskId: 2,
        createdAt: "",
      });
    }
    db.run("UPDATE messages SET state='waiting',task=1,prompt='' WHERE stamp=?", [stamp]);
    db.run("UPDATE discord_threads SET state='ready' WHERE root=?", [stamp]);
    return { worker: worker.requestId, final: final.requestId };
  };
  const seedHistory = (mode: string) => {
    accept("101", "C222", "Original task");
    const key = seedCompleted("101", 1);
    const root = tasks.get(1)!;
    if (mode === "attached") {
      const imported = {
        ...root,
        kind: "attached" as const,
        sessionMode: "existing" as const,
        requestScope: "attach:max",
        requestId: root.agentId,
      };
      tasks.set(1, imported);
      receipts.set(imported.requestId, {
        ...receipts.get(key)!,
        requestScope: imported.requestScope,
        requestId: imported.requestId,
        messageId: "attach-" + root.agentId,
      });
      sessionOverrides.set(root.agentId, { origin: "linked", taskId: 1 });
    }
    const followup: Task = {
      ...root,
      id: 2,
      kind: "followup",
      parentId: 1,
      sessionMode: "existing",
      agentId: mode === "repaired" ? "replacement-agent" : root.agentId,
      requestScope: mode.includes(":") ? mode : "resume:1",
      requestId: "local-followup",
    };
    tasks.set(2, followup);
    receipts.set(followup.requestId, {
      ...receipts.get(key)!,
      taskId: 2,
      requestScope: followup.requestScope,
      requestId: followup.requestId,
    });
    if (mode === "repaired")
      sessionOverrides.set(followup.agentId, { origin: "linked", taskId: 2 });
    db.run("UPDATE messages SET state='done',task=1,prompt='' WHERE stamp='101'");
  };
  const connection: NonNullable<Parameters<typeof drain>[4]> = {
    call: async () => {
      throw new Error("Unexpected Discord REST request");
    },
    dmChannel: async () => "777",
  };
  const tick = (client = connection, run = execute) => drain(store, p, transport, run, client);
  const tickFriend = (identity: Pairing) => drain(store, identity, transport, execute, connection);
  const configure = (...args: string[]) =>
    execute(
      configureChannel(
        {
          network: "discord",
          args: args.filter((arg) => arg !== "--share-results"),
          share: args.includes("--share-results"),
          env: {},
          owner: undefined,
          dm: undefined,
          friend: undefined,
          activity: undefined,
        },
        execute,
      ),
    );
  const restartTick = async (client = connection) => {
    const reopened = openStore(home, "discord");
    try {
      const current = reopened.current();
      if (current) await drain(reopened, current, transport, execute, client);
    } finally {
      reopened.close();
    }
  };
  return {
    store,
    p,
    bind,
    accept,
    message,
    seedCompleted,
    seedTeam,
    changeTeamDecision: (change: (decision: Decision) => Decision | undefined) => {
      const key = slotKey(1, 1);
      const decision = change(teamDecisions.get(key)!);
      if (decision) teamDecisions.set(key, decision);
      else teamDecisions.delete(key);
    },
    friendDescriptions,
    seedHistory,
    tasks,
    sessionOverrides,
    runtimeSends,
    receipts,
    posts,
    tick,
    restartTick,
    connection,
    execute,
    configure,
    tickFriend,
    beforePost: (callback: ((text: string) => void | Promise<void>) | undefined) => {
      beforePost = callback;
    },
  };
}

test("Discord refuses a changed reply root with a delivery record or a prior saved reference", () =>
  withDiscord(async ({ store, p, accept }) => {
    accept("101", "C222", "First session");
    accept("102", "C222", "Second session");
    // Legacy links can be checked against a reply already accepted on that route.
    store.db.run("INSERT INTO replies VALUES(?,?,?,?)", [p.id, "C222", "500", "101"]);
    enqueue(store, p, "C222", "103", "101", "Existing reply", false, {
      guild: "555",
      thread: false,
      reference: { stamp: "500", via: "reply" },
    });
    // Fresh links have independent delivery evidence before anyone replies.
    store.recordDiscordReply(p, "C222", "501", "101");
    for (const stamp of ["500", "501"]) {
      expect(store.readableReply(p, store.reply(p, "C222", stamp)!)).toBe(true);
      store.db.run("UPDATE replies SET root='102' WHERE stamp=?", [stamp]);
      expect(store.readableReply(p, store.reply(p, "C222", stamp)!)).toBe(false);
      expect(store.status().damagedReplies).toContainEqual({ channel: "C222", stamp });
    }
  }));

test.each(["101", "102"])(
  "Discord checks completed receipts before recovery, follow-up and publication when message %s is damaged",
  (damagedStamp) =>
    withDiscord(async (fixture) => {
      const { store, p, accept, message, seedCompleted, receipts, runtimeSends, posts, tick } =
        fixture;
      const healthyStamp = damagedStamp === "101" ? "102" : "101";
      const healthyTask = healthyStamp === "101" ? 1 : 2;
      for (const [id, stamp] of ["101", "102"].entries()) {
        const damaged = stamp === damagedStamp;
        accept(stamp, "C222", damaged ? "Damaged recovery" : "Valid recovery");
        seedCompleted(stamp, id + 1, damaged ? "failed" : "delivered");
      }
      accept("103", "C222", "Damaged predecessor");
      seedCompleted("103", 3, "failed");
      store.db.run("UPDATE messages SET state='done',task=3 WHERE stamp='103'");
      enqueue(store, p, "C222", "104", "103", "Follow damaged predecessor", true, {
        guild: "555",
        thread: false,
        reference: { stamp: "103", via: "inbound" },
      });
      accept("105", "C222", "Damaged just before posting");
      const key = seedCompleted("105", 5);
      await tick();
      await tick();
      await tick();
      fixture.beforePost(() => {
        receipts.set(key, { ...receipts.get(key)!, status: "failed" });
      });
      await tick();
      expect(runtimeSends).toEqual([]);
      expect(posts).toEqual([
        { channel: "C222", text: "[max] #" + healthyTask + " completed\nResult " + healthyStamp },
      ]);
      expect(message(healthyStamp)).toMatchObject({ state: "done", task: healthyTask });
      for (const stamp of [damagedStamp, "104", "105"])
        expect(message(stamp)?.state).toBe("damaged");
      expect(message(damagedStamp)?.prompt).toBe("Damaged recovery");
      expect(message("104")?.prompt).toBe("Follow damaged predecessor");
    }),
);

test.each([
  "target to Friend",
  "target to team",
  "legacy target snapshot",
  "prompt",
  "receipt deleted",
  "receipt rekeyed",
  "receipt scope changed",
  "scope changed",
  "intact",
])("Discord restart verifies the queued intent and saved delivery when %s", (damage) =>
  withDiscord(
    async ({
      store,
      accept,
      seedCompleted,
      tasks,
      receipts,
      message,
      runtimeSends,
      posts,
      restartTick,
    }) => {
      accept("101", "D777", "max: Runtime accepted the original");
      const key = seedCompleted("101", 1);
      const receipt = receipts.get(key)!;
      const task = tasks.get(1)!;
      if (damage === "target to Friend" || damage === "target to team")
        store.db.run("UPDATE messages SET target=? WHERE stamp='101'", [
          damage.endsWith("team") ? "@team" : "qa",
        ]);
      if (damage === "legacy target snapshot") {
        store.db.run("UPDATE messages SET target='qa' WHERE stamp='101'");
        const id = message("101")!.id;
        store.db.run("DELETE FROM discord_intents WHERE message=?", [id]);
        // A migration can only snapshot the envelope that was saved before it.
        store.rememberDiscordIntent(id);
      }
      if (damage === "prompt")
        store.db.run("UPDATE messages SET prompt='Different prompt' WHERE stamp='101'");
      if (damage === "receipt deleted" || damage === "receipt rekeyed") {
        receipts.delete(key);
        if (damage === "receipt rekeyed")
          receipts.set("other-key", { ...receipt, requestId: "other-key" });
      }
      if (damage === "scope changed") {
        tasks.set(1, { ...task, requestScope: "ask:other" });
        receipts.set(key, { ...receipt, requestScope: "ask:other" });
      }
      if (damage === "receipt scope changed")
        receipts.set(key, { ...receipt, requestScope: "ask:other" });
      if (damage === "target to Friend" || damage === "target to team" || damage === "prompt")
        expect(store.status().damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: "101",
        });
      await restartTick();
      expect(runtimeSends).toEqual([]);
      expect(tasks.size).toBe(1);
      if (damage === "intact") {
        expect(message("101")).toMatchObject({ state: "done", task: 1 });
        expect(posts.at(-1)?.text).toContain("Result 101");
      } else {
        expect(message("101")).toMatchObject({
          state: "damaged",
          task: null,
          prompt: damage === "prompt" ? "Different prompt" : "Runtime accepted the original",
        });
        expect(store.status().damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: "101",
        });
        expect(posts).toEqual([]);
      }
    },
  ),
);

test.each(["resume:1", "ask:max", "route:@team", "attached", "repaired"])(
  "Discord links a completed %s history",
  (mode) =>
    withDiscord(async ({ accept, seedHistory, message, posts, tick }) => {
      seedHistory(mode);
      accept("102", "D777", "link #2");
      await tick();
      expect(message("102")?.state).toBe("linked");
      expect(posts).toEqual([
        { channel: "D777", text: "Linked #2 [max]. Reply here to continue the same session." },
      ]);
    }),
);

test.each([
  [9, "resume"],
  [12, "resume"],
  [9, "link"],
  [12, "link"],
] as const)("Discord recovers a runtime-accepted task #%i %s continuation", (id, command) =>
  withDiscord(
    async ({ store, p, accept, seedCompleted, tick, restartTick, message, runtimeSends }) => {
      accept("101", "C222", "Origin work");
      seedCompleted("101", id);
      store.db.run("UPDATE messages SET state='done',task=?,prompt='' WHERE stamp='101'", [id]);
      const prompt = "Continue the task";
      if (command === "resume") accept("103", "D777", "resume #" + id + " " + prompt);
      else {
        accept("102", "D777", "link #" + id);
        await tick();
        expect(message("102")?.state).toBe("linked");
        enqueue(store, p, "D777", "103", "102", prompt, false, {
          guild: "",
          thread: false,
          reference: { stamp: "102", via: "inbound" },
          verifiedDM: "777",
        });
      }
      await tick();
      expect(message("103")).toMatchObject({ state: "waiting", task: id + 1 });
      store.db.run(
        "UPDATE messages SET state='queued',task=NULL,due=0,prompt=? WHERE stamp='103'",
        [prompt],
      );
      await restartTick();
      expect(message("103")).toMatchObject({ state: "waiting", task: id + 1 });
      expect(runtimeSends).toEqual(["agent-" + id]);
    },
  ),
);

test.each(["bind", "unbind"])(
  "Discord %s revokes queued Friend sharing while the primary credential is unreadable",
  (action) =>
    withDiscord(
      async ({ store, p, configure, seedCompleted, tickFriend, posts, message, beforePost }) => {
        const id = crypto.randomUUID();
        store.db.run(
          "INSERT INTO identities(bot,friend,id,pairing,botToken) VALUES('2222','max',?,?,'fake')",
          [id, p.id],
        );
        store.rememberDiscordIdentity(id, "2222", p.owner, p.id, "max");
        const friend = store.friends(p)[0]!;
        const acceptFriend = (stamp: string) =>
          enqueue(store, friend, "C222", stamp, stamp, "Friend request", true, {
            guild: "555",
            thread: false,
          });
        acceptFriend("101");
        seedCompleted("101", 1, "delivered", friend);
        store.db.run("UPDATE pairing SET botToken=' '");
        expect((await configure("status")).bindings).toContainEqual({
          channel: "C222",
          target: "max",
          share: 1,
        });
        await expect(configure("bind", "222", "qa")).rejects.toThrow();
        await expect(configure("bind", "333", "max")).rejects.toThrow();
        await expect(configure("bind", "222", "max", "--share-results")).rejects.toThrow();
        beforePost(async () => {
          await configure(...(action === "bind" ? ["bind", "222", "max"] : ["unbind", "222"]));
        });
        await tickFriend(friend);
        expect(message("101")?.state).toBe("done");
        expect(posts).toEqual([]);
        beforePost(undefined);
        acceptFriend("102");
        if (action === "bind") {
          seedCompleted("102", 2, "delivered", friend);
          await tickFriend(friend);
          expect(posts).toEqual([{ channel: "C222", text: "[max] #2 completed" }]);
        } else {
          expect(message("102")).toBeNull();
        }
      },
    ),
);

test.each(["101", "102"])(
  "Discord unbind preserves the damaged receipt evidence for queued request %s",
  (damagedStamp) =>
    withDiscord(
      async ({
        store,
        accept,
        configure,
        seedCompleted,
        tasks,
        receipts,
        restartTick,
        message,
        posts,
        runtimeSends,
      }) => {
        const validStamp = damagedStamp === "101" ? "102" : "101";
        for (const [index, stamp] of ["101", "102"].entries()) {
          accept(stamp, "C222", "Queued request " + stamp);
          const key = seedCompleted(stamp, index + 1);
          if (stamp === damagedStamp) receipts.delete(key);
        }
        await configure("unbind", "222");
        accept("103", "D777", "max: Healthy request after unbind");
        seedCompleted("103", 3);
        const savedTasks = [...tasks.values()];
        const savedReceipts = [...receipts.values()];
        await restartTick();
        await restartTick();
        await restartTick();
        expect(message(damagedStamp)).toMatchObject({
          state: "damaged",
          prompt: "Queued request " + damagedStamp,
        });
        expect(store.status().damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: damagedStamp,
        });
        expect(message(validStamp)).toMatchObject({ state: "blocked", prompt: "" });
        expect(message("103")?.state).toBe("done");
        expect(posts).toEqual([{ channel: "D777", text: "[max] #3 completed\nResult 103" }]);
        expect(runtimeSends).toEqual([]);
        expect([...tasks.values()]).toEqual(savedTasks);
        expect([...receipts.values()]).toEqual(savedReceipts);
      },
    ),
);

test.each([false, true])(
  "Discord intent reservation allows later primary and Friend enqueues (damaged=%s)",
  (damaged) =>
    withDiscord(async ({ store, p, accept, message }) => {
      accept("101", "C222", "Original intent");
      const original = message("101")!.id;
      const orphan = original + 1;
      if (damaged)
        store.db.run("UPDATE discord_intents SET message=? WHERE message=?", [orphan, original]);
      const saved = store.db
        .query("SELECT * FROM discord_intents WHERE message=?")
        .get(damaged ? orphan : original);
      accept("102", "C222", "Next primary request");
      const id = crypto.randomUUID();
      store.db.run(
        "INSERT INTO identities(bot,friend,id,pairing,botToken) VALUES('2222','max',?,?,'fake')",
        [id, p.id],
      );
      store.rememberDiscordIdentity(id, "2222", p.owner, p.id, "max");
      enqueue(store, store.friends(p)[0]!, "C222", "103", "103", "Next Friend request", true, {
        guild: "555",
        thread: false,
      });
      expect(message("102")?.id).toBe(damaged ? orphan + 1 : orphan);
      expect(message("103")?.state).toBe("queued");
      expect(
        store.db
          .query("SELECT * FROM discord_intents WHERE message=?")
          .get(damaged ? orphan : original),
      ).toEqual(saved);
      expect(store.status().damagedItems).toEqual(damaged ? [{ id: original, stamp: "101" }] : []);
    }),
);

test.each([null, 99])(
  "Discord isolates a session with origin %s and drains a healthy neighbor",
  (taskId) =>
    withDiscord(
      async ({ store, accept, seedCompleted, sessionOverrides, restartTick, message, posts }) => {
        accept("101", "D777", "max: Accepted before restart");
        seedCompleted("101", 1);
        sessionOverrides.set("agent-1", { origin: "created", taskId });
        accept("102", "C222", "Healthy neighbor");
        seedCompleted("102", 2);
        await restartTick();
        await restartTick();
        expect(message("101")).toMatchObject({
          state: "damaged",
          prompt: "Accepted before restart",
        });
        expect(message("102")).toMatchObject({ state: "done", task: 2 });
        expect(store.status().damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: "101",
        });
        expect(posts).toEqual([{ channel: "C222", text: "[max] #2 completed\nResult 102" }]);
      },
    ),
);

test.each(["verified", "contradictory"])(
  "Discord follow-up after a local route checks a %s session origin",
  (origin) =>
    withDiscord(
      async ({
        store,
        p,
        accept,
        seedHistory,
        seedCompleted,
        sessionOverrides,
        message,
        runtimeSends,
        tick,
      }) => {
        seedHistory("route:max");
        const damaged = origin === "contradictory";
        if (damaged) {
          accept("102", "C222", "Unrelated session");
          seedCompleted("102", 3);
          store.db.run("UPDATE messages SET state='done',task=3 WHERE stamp='102'");
          sessionOverrides.set("agent-1", { origin: "created", taskId: 3 });
        }
        enqueue(store, p, "C222", "103", "101", "Continue original work", true, {
          guild: "555",
          thread: false,
          reference: { stamp: "101", via: "inbound" },
        });
        await tick();
        expect(message("103")?.state).toBe(damaged ? "damaged" : "waiting");
        expect(runtimeSends).toEqual(damaged ? [] : ["agent-1"]);
      },
    ),
);

test("Discord rechecks the saved origin before publishing a pending team result", () =>
  withDiscord(
    async ({
      store,
      bind,
      accept,
      seedTeam,
      seedCompleted,
      sessionOverrides,
      connection,
      beforePost,
      tick,
      message,
      posts,
    }) => {
      bind("C333", "@team");
      accept("101", "C333", "Run the team");
      seedTeam("101", "healthy");
      accept("102", "C222", "Unrelated session");
      seedCompleted("102", 4);
      store.db.run("UPDATE messages SET state='done',task=4 WHERE stamp='102'");
      beforePost((content) => {
        if (content === "Final team answer")
          sessionOverrides.set("agent-1", { origin: "created", taskId: 4 });
      });
      await tick({
        ...connection,
        call: async () => ({
          id: "101",
          parent_id: "333",
          guild_id: "555",
          owner_id: "1234",
          type: 11,
          thread_metadata: { archived: false, locked: false },
        }),
      });
      expect(message("101")?.state).toBe("damaged");
      expect(posts.at(-1)?.text).toContain("Task blocked by unreadable saved data");
      expect(posts.some((post) => post.text === "Final team answer")).toBe(false);
    },
  ));

test.each([
  ["team", "team='broken'"],
  ["owner", "owner='778'"],
  ["bot and team", "bot='4321',team='4321'"],
  ["pairing ID", "id='00112233-4455-6677-8899-aabbccddeeff'"],
] as const)("Discord preserves pending recovery when the saved %s changes", (_, update) =>
  withDiscord(
    async ({ store, p, accept, seedCompleted, message, runtimeSends, restartTick, posts }) => {
      accept("101", "C222", "Runtime already accepted this request");
      seedCompleted("101", 1);
      store.db.exec("UPDATE pairing SET " + update);
      await restartTick();
      expect(runtimeSends).toEqual([]);
      expect(store.current()).toBeNull();
      expect(store.status().damagedPairing).toBe(true);
      expect(() => store.forget()).toThrow("Unreadable Discord pairing");
      expect(message("101")).toMatchObject({
        state: "queued",
        prompt: "Runtime already accepted this request",
      });
      expect(posts).toEqual([]);
      store.db.run("UPDATE pairing SET id=?,bot=?,team=?,owner=?", [p.id, p.bot, p.team, p.owner]);
      await restartTick();
      expect(message("101")).toMatchObject({ state: "done", task: 1 });
      expect(runtimeSends).toEqual([]);
    },
  ),
);

test("Discord isolates a changed Friend identity while the primary pairing stays readable", () =>
  withDiscord(async ({ store, p }) => {
    const id = crypto.randomUUID();
    store.db.run(
      "INSERT INTO identities(bot,friend,id,pairing,botToken) VALUES('2222','qa',?,?,'fake')",
      [id, p.id],
    );
    store.rememberDiscordIdentity(id, "2222", p.owner, p.id, "qa");
    expect(store.friends(p).map((friend) => friend.friend)).toEqual(["qa"]);
    store.db.run("UPDATE identities SET friend='max' WHERE id=?", [id]);
    expect(store.friends(p)).toEqual([]);
    expect(store.current()?.id).toBe(p.id);
    expect(store.status().friends).toContainEqual(
      expect.objectContaining({
        bot: "2222",
        problem: expect.stringContaining("Unreadable Friend"),
      }),
    );
    store.db.run("DELETE FROM identities WHERE id=?", [id]);
    expect(store.knownFriendIdentity("2222", "qa")).toBe(true);
    expect(store.status().friends).toContainEqual(
      expect.objectContaining({ bot: "2222", friend: "qa", active: false }),
    );
  }));

test("Discord keeps a Friend authorized when only the primary credential is unreadable", () =>
  withDiscord(async ({ store, p }) => {
    const id = crypto.randomUUID();
    store.db.run(
      "INSERT INTO identities(bot,friend,id,pairing,botToken) VALUES('2222','qa',?,?,'fake')",
      [id, p.id],
    );
    store.rememberDiscordIdentity(id, "2222", p.owner, p.id, "qa");
    const friend = store.friends(p)[0]!;
    store.db.run("UPDATE pairing SET botToken=' '");
    expect(store.current()).toBeNull();
    expect(store.paired(friend)?.bot).toBe("2222");
    expect(store.status().friends).toContainEqual(
      expect.objectContaining({
        bot: "2222",
        problem: null,
      }),
    );
    store.db.run("UPDATE pairing SET owner='778'");
    expect(store.paired(friend)).toBeUndefined();
  }));

test("Discord reports unreadable work to a reverified task thread", () =>
  withDiscord(async ({ store, bind, accept, connection, message, posts, execute, tick }) => {
    bind("C333", "@team");
    for (const stamp of ["101", "102"]) accept(stamp, "C333", "Run the team");
    const client = {
      ...connection,
      call: async (method: string) => {
        const id = method.split("/")[1]!;
        // Thread 102 becomes unavailable after its first status goes out.
        const archived = id === "102" && posts.some((post) => post.channel === "C102");
        return {
          id,
          parent_id: "333",
          guild_id: "555",
          owner_id: "1234",
          type: 11,
          thread_metadata: { archived, locked: false },
        };
      },
    };
    for (const _ of ["101", "102"]) {
      let checked = false;
      await tick(client, (program) => {
        if (checked) return unreadable(program);
        checked = true;
        return execute(program);
      });
    }
    expect(posts).toEqual([
      { channel: "C101", text: "Team request queued · detailed activity." },
      {
        channel: "C101",
        text: "Task blocked by unreadable saved data. Inspect Discord status in GetTomo.",
      },
      { channel: "C102", text: "Team request queued · detailed activity." },
    ]);
    expect(message("101")).toMatchObject({ state: "damaged", prompt: "Run the team" });
    expect(store.status().threads).toContain("102");
  }));

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const)(
  "Discord recovers a claimed capability slot when decision missing=%s and replacement exists=%s",
  (missingDecision, replacementExists) =>
    withDiscord(
      async ({
        store,
        bind,
        accept,
        seedTeam,
        changeTeamDecision,
        friendDescriptions,
        connection,
        restartTick,
        tasks,
        receipts,
        runtimeSends,
        message,
        posts,
      }) => {
        bind("C333", "@team");
        accept("101", "C333", "Run the team");
        const { worker } = seedTeam("101", "retry");
        const lead = tasks.get(1)!;
        tasks.set(1, {
          ...lead,
          result: lead.result!.replace('"member":"qa"', '"capability":"test"'),
        });
        const first = tasks.get(2)!;
        const receipt = receipts.get(worker)!;
        if (replacementExists) {
          const replacement = {
            ...first,
            id: 3,
            agentId: "agent-3",
            target: "dev",
            friend: "dev",
            requestId: "retry-of:2",
            status: "running",
          } as const;
          tasks.set(3, replacement);
          receipts.set(replacement.requestId, {
            ...receipt,
            taskId: 3,
            agentId: replacement.agentId,
            requestId: replacement.requestId,
            status: "delivered",
          });
        } else {
          tasks.set(2, { ...first, status: "running" });
          receipts.set(worker, { ...receipt, status: "delivered" });
        }
        // The roster now favors Dev. Only the original decision can establish
        // that QA already claimed this slot, even when an owner retry followed.
        friendDescriptions.set("dev", "test");
        if (missingDecision) changeTeamDecision(() => undefined);
        const originalTasks = [...tasks.values()];
        const originalReceipts = [...receipts.values()];
        await restartTick({
          ...connection,
          call: async () => ({
            id: "101",
            parent_id: "333",
            guild_id: "555",
            owner_id: "1234",
            type: 11,
            thread_metadata: { archived: false, locked: false },
          }),
        });
        expect(runtimeSends).toEqual([]);
        expect([...tasks.values()]).toEqual(originalTasks);
        expect([...receipts.values()]).toEqual(originalReceipts);
        if (missingDecision) {
          expect(message("101")?.state).toBe("damaged");
          expect(store.status().damagedItems).toContainEqual({
            id: message("101")!.id,
            stamp: "101",
          });
          expect(posts.map(({ text }) => text)).toEqual([
            "Task blocked by unreadable saved data. Inspect Discord status in GetTomo.",
          ]);
        } else {
          expect(message("101")?.state).toBe("waiting");
          expect(posts.at(-1)?.text).toContain(
            replacementExists ? "[dev] #3 running" : "[qa] #2 running",
          );
        }
      },
    ),
);

test.each([
  "healthy",
  "worker",
  "synthesis",
  "retry",
  "attention",
  "lead-only",
  "before workers",
  "completed replacement",
  "truncated plan",
  "changed instructions",
  "missing closing fence",
  "extra assignment",
  "missing decision",
  "missing child link",
] as const)("Discord team settlement checks saved evidence for %s work", (mode) =>
  withDiscord(
    async ({
      bind,
      accept,
      seedTeam,
      changeTeamDecision,
      connection,
      tick,
      execute,
      tasks,
      receipts,
      runtimeSends,
      message,
      posts,
    }) => {
      bind("C333", "@team");
      accept("101", "C333", "Run the team");
      const changedPlan = mode === "truncated plan" || mode === "changed instructions";
      const unsettledMarkup = mode === "missing closing fence";
      const changedDecisions = mode === "missing decision" || mode === "missing child link";
      const damaged =
        changedPlan || unsettledMarkup || changedDecisions || mode === "extra assignment";
      const { worker, final } = seedTeam(
        "101",
        unsettledMarkup
          ? "before workers"
          : mode === "attention" || mode === "completed replacement" || damaged
            ? "healthy"
            : mode,
      );
      if (changedPlan) {
        const lead = tasks.get(1)!;
        const result =
          mode === "truncated plan"
            ? lead.result!.split("\n```")[0]!
            : lead.result!.replace('"check"', '"replacement"');
        tasks.set(lead.id, { ...lead, result });
      }
      if (unsettledMarkup || mode === "extra assignment") {
        const lead = tasks.get(1)!;
        const result = unsettledMarkup
          ? lead.result!.slice(0, -3)
          : lead.result!.replace('"check"}]', '"check"},{"member":"dev","instructions":"extra"}]');
        tasks.set(lead.id, { ...lead, result });
      }
      if (changedDecisions)
        changeTeamDecision((decision) =>
          mode === "missing child link" ? { ...decision, childTaskId: null } : undefined,
        );
      if (mode === "completed replacement") {
        const first = tasks.get(2)!;
        const receipt = receipts.get(worker)!;
        const replacement = {
          ...first,
          id: 4,
          agentId: "agent-4",
          requestId: "retry-of:2",
        };
        tasks.set(2, { ...first, status: "failed", result: null });
        receipts.set(worker, { ...receipt, status: "failed" });
        tasks.set(4, replacement);
        receipts.set(replacement.requestId, {
          ...receipt,
          taskId: replacement.id,
          agentId: replacement.agentId,
          requestId: replacement.requestId,
        });
      }
      const savedTasks = [...tasks.values()];
      const saved = [...receipts.values()];
      const client = {
        ...connection,
        call: async () => ({
          id: "101",
          parent_id: "333",
          guild_id: "555",
          owner_id: "1234",
          type: 11,
          thread_metadata: { archived: false, locked: false },
        }),
      };
      const needsPermission: Execute = (program) =>
        execute(
          AgentRuntime.use((runtime) =>
            Effect.provideService(program, AgentRuntime, {
              ...runtime,
              name: "herdr",
              awaitTurn: () =>
                Effect.succeed({ status: "needs-attention", detail: "PRIVATE TOOL DETAILS" }),
            }),
          ),
        );
      await tick(client, mode === "attention" ? needsPermission : execute);
      if (mode === "worker" || mode === "synthesis" || damaged) {
        expect(message("101")?.state).toBe("damaged");
        expect([...tasks.values()]).toEqual(savedTasks);
        expect([...receipts.values()]).toEqual(saved);
        expect(runtimeSends).toEqual([]);
        expect(posts).toEqual([
          {
            channel: "C101",
            text: "Task blocked by unreadable saved data. Inspect Discord status in GetTomo.",
          },
        ]);
      } else if (mode === "retry") {
        expect(message("101")?.state).toBe("waiting");
        expect(runtimeSends).toEqual(["agent-2"]);
        expect(receipts.get(worker)).toMatchObject({ status: "delivered", attempts: 2 });
      } else if (mode === "before workers") {
        expect(message("101")?.state).toBe("waiting");
        expect(runtimeSends).toHaveLength(1);
        expect(posts.at(-1)?.text).toContain("Assignment 1");
      } else if (mode === "attention") {
        expect(message("101")?.state).toBe("attention");
        expect(runtimeSends).toEqual([]);
        const status = posts.at(-1)?.text ?? "";
        expect(status).toContain("Permission needed in Herdr.");
        expect(status).not.toContain("PRIVATE TOOL DETAILS");
      } else if (mode === "lead-only") {
        expect(message("101")?.state).toBe("done");
        expect(runtimeSends).toEqual([]);
        expect(posts.at(-1)).toEqual({ channel: "C101", text: "Lead-only final answer" });
      } else {
        expect(message("101")?.state).toBe("done");
        expect(runtimeSends).toEqual([]);
        expect(receipts.get(worker)?.attempts).toBe(1);
        expect(receipts.get(final)?.attempts).toBe(1);
        expect(posts.at(-1)).toEqual({ channel: "C101", text: "Final team answer" });
      }
    },
  ),
);

test.each([
  ["403", () => Promise.reject(new BotRequestError(403))],
  ["429", () => Promise.reject(new BotRequestError(429))],
  ["503", () => Promise.reject(new BotRequestError(503))],
  [
    "exception",
    () => {
      throw new Error("DM endpoint failed");
    },
  ],
  ["malformed", () => Promise.resolve("not a channel ID")],
] as const)(
  "a %s Discord DM lookup preserves pending work and lets the guild queue advance",
  (_, dmChannel) =>
    withDiscord(async ({ store, accept, message, seedCompleted, posts, connection, tick }) => {
      accept("101", "D777", "max: Deferred DM");
      seedCompleted("101", 1);
      accept("102", "C222", "Healthy guild turn");
      seedCompleted("102", 2);
      const denied = { ...connection, dmChannel };
      await tick(denied);
      expect(message("101")).toMatchObject({ state: "queued", prompt: "Deferred DM" });
      expect(message("101")!.due).toBeGreaterThan(Date.now());
      expect(store.status().blockedDMs).toEqual(["101"]);
      await tick(denied);
      expect(posts.map(({ channel }) => channel)).toEqual(["C222"]);
      store.db.run("UPDATE messages SET due=0 WHERE stamp='101'");
      await tick();
      expect(posts.at(-1)).toEqual({ channel: "D777", text: "[max] #1 completed\nResult 101" });
      expect(store.status().blockedDMs).toEqual([]);
    }),
);

test.each([403, 429, 503])(
  "a %i final DM reply is a delivery failure rather than deferred work",
  (status) =>
    withDiscord(async ({ store, accept, seedCompleted, beforePost, tick, posts, message }) => {
      accept("101", "D777", "max: Complete this request");
      seedCompleted("101", 1);
      beforePost(() => {
        throw new BotRequestError(status);
      });
      await tick();
      expect(message("101")).toMatchObject({ state: "done", task: 1 });
      expect(store.status().blockedDMs).toEqual([]);
      expect(store.status().failedDMDeliveries).toEqual(["101"]);
      await tick();
      expect(posts).toEqual([]);
    }),
);

test("Discord channel target overrides preserve intent hashes, promote @team threads, and detect tampering", () =>
  withDiscord(async ({ store, p, bind, accept, message, connection, tick, runtimeSends }) => {
    // 1. @team: override in a single-Friend channel promotes to a verified Discord task thread.
    expect(accept("201", "C222", "@team: escalate to team")).toBe(true);
    expect(message("201")).toMatchObject({
      command: "channel-address",
      target: "max",
      discord_thread: 0,
    });
    expect(store.thread("201")).toBeNull();
    const threadClient = {
      ...connection,
      call: async () => ({
        id: "201",
        parent_id: "222",
        guild_id: "555",
        owner_id: "1234",
        type: 11,
        thread_metadata: { archived: false, locked: false },
      }),
    };
    await tick(threadClient);
    expect(message("201")).toMatchObject({
      command: "channel-override",
      target: "@team",
      discord_thread: 1,
    });
    expect(store.thread("201")?.state).toBe("ready");
    expect(store.discordRoute(p, message("201")!).state).toBe("active");

    // Tampering with target on a channel-override message is still detected via discord_intents.
    store.db.run("UPDATE messages SET target='qa' WHERE stamp='201'");
    expect(store.discordRoute(p, message("201")!).state).toBe("damaged");
    store.db.run("UPDATE messages SET target='@team' WHERE stamp='201'");
    expect(store.discordRoute(p, message("201")!).state).toBe("active");

    // 2. max: override in a @team-bound channel stays a direct channel reply without creating a thread.
    bind("C333", "@team");
    expect(accept("202", "C333", "max: direct question")).toBe(true);
    expect(store.thread("202")).toBeNull();
    await tick();
    expect(message("202")).toMatchObject({
      command: "channel-override",
      target: "max",
      discord_thread: 0,
    });
    expect(store.thread("202")).toBeNull();
    expect(runtimeSends.length).toBeGreaterThanOrEqual(2);
  }));

test("Discord human-thread routes and requestStop preserve readable envelopes and reply links", () =>
  withDiscord(async ({ store, p, message }) => {
    expect(
      enqueue(
        store,
        p,
        "C222",
        "301",
        "301",
        "investigate inside human thread",
        true,
        { guild: "555", thread: false, chat: "999" },
        undefined,
        true,
      ),
    ).toBe(true);
    const root = message("301")!;
    expect(root).toMatchObject({
      channel: "C222",
      discord_chat: "999",
      discord_guild: "555",
      discord_thread: 0,
    });
    expect(store.turn(root.id)?.mid_thread).toBe(1);
    expect(store.discordRoute(p, root).state).toBe("active");

    // Reply recorded in the human thread channel C999 validates cleanly against C222 + discord_chat=999.
    store.recordDiscordReply(p, "C999", "601", "301");
    expect(store.readableReply(p, store.reply(p, "C999", "601")!)).toBe(true);
    expect(store.status().damagedReplies).toEqual([]);

    // Queue two follow-ups in the human thread (one plain chat-thread, one reply) and stop the turn.
    expect(
      enqueue(store, p, "C222", "302", "301", "first follow-up", false, {
        guild: "555",
        thread: false,
        chat: "999",
      }),
    ).toBe(true);
    expect(
      enqueue(store, p, "C222", "303", "301", "second follow-up", false, {
        guild: "555",
        thread: false,
        chat: "999",
        reference: { stamp: "601", via: "reply" },
      }),
    ).toBe(true);
    store.db.run(
      "UPDATE chat_turns SET card_state='active',card_channel='C999',card_stamp='600',card_app='1234',card_digest='d',card_updated=1 WHERE message=?",
      [root.id],
    );
    // Wrong card channel or wrong app is rejected.
    expect(store.requestStop(p.id, "C222", root, "600", "1234", "C222")).toBe(false);
    expect(store.requestStop(p.id, "C222", root, "600", "9999", "C999")).toBe(false);
    // Exact owner card channel and app claims Stop and cancels queued follow-ups without damaging intents.
    expect(store.requestStop(p.id, "C222", root, "600", "1234", "C999")).toBe(true);
    expect(store.requestStop(p.id, "C222", root, "600", "1234", "C999")).toBe(false);
    expect(message("302")).toMatchObject({ state: "stopped", prompt: "" });
    expect(message("303")).toMatchObject({ state: "stopped", prompt: "" });
    expect(store.status().damagedItems).toEqual([]);
  }));

test("Discord post-upgrade replies continue pre-v13 null-guild channel and @team thread chains while rejecting cross-guild mismatches", () =>
  withDiscord(async ({ store, p, bind, accept, message }) => {
    // Simulate pre-v13 migrated rows whose discord_guild is NULL and discord_intents hash is the 12-tuple.
    expect(accept("401", "C222", "pre-v13 channel root")).toBe(true);
    const channelRoot = message("401")!;
    store.db.run(
      "UPDATE messages SET discord_guild=NULL,state='done',task=1,prompt='' WHERE id=?",
      [channelRoot.id],
    );
    store.rememberDiscordIntent(channelRoot.id, true);
    store.recordDiscordReply(p, "C222", "701", "401");

    expect(
      enqueue(store, p, "C222", "402", "401", "post-upgrade channel follow-up", false, {
        guild: "555",
        thread: false,
        reference: { stamp: "701", via: "reply" },
      }),
    ).toBe(true);
    expect(message("402")?.discord_guild).toBeNull();
    expect(store.discordRoute(p, message("402")!).state).toBe("active");

    // Pre-v13 @team task thread root with discord_guild=NULL also accepts post-upgrade thread replies.
    bind("C333", "@team");
    expect(accept("411", "C333", "pre-v13 team root")).toBe(true);
    const teamRoot = message("411")!;
    store.db.run(
      "UPDATE messages SET discord_guild=NULL,state='done',task=2,prompt='' WHERE id=?",
      [teamRoot.id],
    );
    store.db.run("UPDATE discord_threads SET state='ready' WHERE root='411'");
    store.rememberDiscordIntent(teamRoot.id, true);

    expect(
      enqueue(store, p, "C333", "412", "411", "post-upgrade team thread follow-up", false, {
        guild: "555",
        thread: true,
      }),
    ).toBe(true);
    expect(message("412")?.discord_guild).toBeNull();
    expect(store.discordRoute(p, message("412")!).state).toBe("active");

    // New v13 chain rejects cross-guild follow-up and detects contradictory discord_guild vs discord_threads.guild.
    expect(accept("421", "C222", "v13 root")).toBe(true);
    store.recordDiscordReply(p, "C222", "721", "421");
    expect(
      enqueue(store, p, "C222", "422", "421", "wrong guild follow-up", false, {
        guild: "999",
        thread: false,
        reference: { stamp: "721", via: "reply" },
      }),
    ).toBeUndefined();
    expect(store.status().damagedItems).toEqual([]);
  }));

test("requestStop cancels only healthy queued follow-ups and preserves tampered rows and discord_intents evidence", () =>
  withDiscord(async ({ store, p, accept, message }) => {
    expect(accept("501", "C222", "running root")).toBe(true);
    const root = message("501")!;
    store.recordDiscordReply(p, "C222", "801", "501");
    expect(
      enqueue(store, p, "C222", "502", "501", "healthy follow-up", false, {
        guild: "555",
        thread: false,
        reference: { stamp: "801", via: "reply" },
      }),
    ).toBe(true);
    expect(
      enqueue(store, p, "C222", "503", "501", "tampered follow-up", false, {
        guild: "555",
        thread: false,
        reference: { stamp: "502", via: "inbound" },
      }),
    ).toBe(true);
    // Tamper with 503's prompt and target in SQLite without re-blessing discord_intents.
    store.db.run("UPDATE messages SET prompt='FORGED PROMPT',target='qa' WHERE stamp='503'");
    const originalIntent = store.db
      .query("SELECT * FROM discord_intents WHERE message=?")
      .get(message("503")!.id);

    store.db.run(
      "INSERT INTO chat_turns(message,card_state,card_channel,card_stamp,card_app,card_digest,card_updated) VALUES(?,'active','C222','800','1234','d',1)",
      [root.id],
    );
    expect(store.requestStop(p.id, "C222", root, "800", "1234", "C222")).toBe(true);

    // Healthy 502 is cancelled; tampered 503 retains its exact tampered fields and remains flagged damaged.
    expect(message("502")).toMatchObject({ state: "stopped", prompt: "" });
    expect(store.discordRoute(p, message("502")!).state).toBe("active");
    expect(message("503")).toMatchObject({
      state: "queued",
      prompt: "FORGED PROMPT",
      target: "qa",
    });
    expect(
      store.db.query("SELECT * FROM discord_intents WHERE message=?").get(message("503")!.id),
    ).toEqual(originalIntent);
    expect(store.status().damagedItems).toEqual([{ id: message("503")!.id, stamp: "503" }]);
  }));

test("Discord task-thread and human-thread card turns retry transient 429/503 errors without blocking or dropping answers", () =>
  withDiscord(async ({ store, p, bind, accept, seedTeam, seedCompleted, message, execute }) => {
    bind("C333", "@team");
    accept("601", "C333", "Run team with transient 429");
    seedTeam("601", "healthy");

    let failThreadGetOnce = true;
    let rateLimitAnswerOnce = true;
    const delivered: Array<{ channel: string; text: string }> = [];
    const editableTransport: Pick<Transport, "post" | "edit"> = {
      async post(channel, text, authorized, _root, delivery) {
        if (!authorized()) return;
        if (delivery && !(await delivery.verify())) return;
        if (text === "Final team answer" && rateLimitAnswerOnce) {
          rateLimitAnswerOnce = false;
          throw new BotRequestError(429);
        }
        delivered.push({ channel, text });
        return { channel, stamp: String(900 + delivered.length), app: "1234" };
      },
      async edit(_channel, _stamp, _text, authorized) {
        return authorized();
      },
    };
    const transientClient = {
      dmChannel: async () => "777",
      call: async (method: string) => {
        if (method === "channels/601" && failThreadGetOnce) {
          failThreadGetOnce = false;
          throw new BotRequestError(503);
        }
        if (method === "channels/601") {
          return {
            id: "601",
            parent_id: "333",
            guild_id: "555",
            owner_id: "1234",
            type: 11,
            thread_metadata: { archived: false, locked: false },
          };
        }
        if (method === "channels/999") {
          return {
            id: "999",
            parent_id: "222",
            guild_id: "555",
            type: 11,
            thread_metadata: { archived: false, locked: false },
          };
        }
        if (method === "channels/222") {
          return { id: "222", guild_id: "555", type: 0 };
        }
        throw new Error("Unexpected method " + method);
      },
    };

    // Tick 1: initial prepareThread passes, then makeDiscordDelivery hits 503 on card post and 429 on final post -> thread stays ready!
    failThreadGetOnce = false;
    await drain(store, p, editableTransport, execute, transientClient);
    expect(store.thread("601")?.state).toBe("ready");
    expect(message("601")?.state).toBe("waiting");
    expect(store.turn(message("601")!.id)?.final_state).toBeNull();

    // Tick 2: retry succeeds and delivers Final team answer!
    store.db.run("UPDATE messages SET due=0 WHERE stamp='601'");
    await drain(store, p, editableTransport, execute, transientClient);
    expect(store.thread("601")?.state).toBe("ready");
    expect(message("601")?.state).toBe("done");
    expect(delivered.some((d) => d.channel === "C601" && d.text === "Final team answer")).toBe(
      true,
    );

    // Human thread (discord_chat=999): transient 503 during postFinal precheck defers instead of marking ambiguous+done.
    enqueue(
      store,
      p,
      "C222",
      "610",
      "610",
      "human thread transient precheck",
      true,
      { guild: "555", thread: false, chat: "999" },
      undefined,
      true,
    );
    seedCompleted("610", 10);
    store.db.run("UPDATE messages SET state='waiting',task=10,prompt='' WHERE stamp='610'");
    let humanLookups = 0;
    const flakyHumanClient = {
      dmChannel: async () => "777",
      call: async (method: string) => {
        if (method === "channels/999") {
          humanLookups++;
          // Pass initial drain precheck (lookup 1), fail postFinal delivery precheck (lookup 2) with 503, then recover.
          if (humanLookups === 2) throw new BotRequestError(503);
        }
        return transientClient.call(method);
      },
    };
    await drain(store, p, editableTransport, execute, flakyHumanClient);
    expect(message("610")?.state).toBe("waiting");
    expect(store.turn(message("610")!.id)?.final_state).toBeNull();

    store.db.run("UPDATE messages SET due=0 WHERE stamp='610'");
    await drain(store, p, editableTransport, execute, flakyHumanClient);
    expect(message("610")?.state).toBe("done");
    expect(store.turn(message("610")!.id)?.final_state).toBe("sent");
    expect(delivered.some((d) => d.channel === "C999" && d.text.includes("Result 610"))).toBe(true);
  }));

const good = async () => "777";
const unreachable = async () => {
  throw new Error("temporarily unreachable");
};

test("Activity Discord DM verification rejects sibling routes and distinguishes lookup failure", async () => {
  const { discordDM, verifyDiscordOwnerDm } = await import("../src/bot-output.ts");
  const store = { binding: () => null, thread: () => null };
  const pair = {};
  expect(await verifyDiscordOwnerDm(store, pair, "777", good, undefined, 1, 1)).toBe("match");
  for (const context of [0, 2])
    expect(await verifyDiscordOwnerDm(store, pair, "777", unreachable, undefined, context)).toBe(
      "non-match",
    );
  expect(await verifyDiscordOwnerDm(store, pair, "777", unreachable, "123")).toBe("non-match");
  expect(await verifyDiscordOwnerDm(store, { friend: "max" }, "777", unreachable)).toBe(
    "non-match",
  );
  expect(await verifyDiscordOwnerDm(store, pair, "777", unreachable, undefined, 1, 3)).toBe(
    "non-match",
  );
  expect(await verifyDiscordOwnerDm(store, pair, "888", good)).toBe("non-match");
  expect(await verifyDiscordOwnerDm(store, pair, "777", unreachable)).toBe("error");
  const group = discordDM(async () => ({ id: "777", type: 3 }), "777");
  expect(await verifyDiscordOwnerDm(store, pair, "777", group.resolve)).toBe("non-match");
});
