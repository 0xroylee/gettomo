import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  unlinkSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeName, type FriendsError } from "@gettomo/core";
import { DaemonRpcError } from "@getpaseo/client";
import { Effect } from "effect";
import {
  descriptor,
  makePaseoRuntime,
  makeScriptedRuntime,
  makeTerminalRuntime,
  probeTerminalHost,
} from "../src/index.ts";

import { openTerminalStore } from "../src/terminal-store.ts";

import { guardEdit } from "../src/worktree.ts";

test("an edit finishing between lease polls cannot return a late success", async () => {
  const root = mkdtempSync(join(tmpdir(), "tomo-lease-"));
  const lease = join(root, "lease");
  try {
    writeFileSync(lease, new Date(Date.now() + 30000).toISOString());
    const turn = Promise.withResolvers<string>();
    const guarded = guardEdit(lease, turn.promise, async () => {});
    unlinkSync(lease);
    turn.resolve("progress");
    expect(await guarded).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const delay300 = () => new Promise((resolve) => setTimeout(resolve, 300));
const run = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(effect);
const flip = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(Effect.flip(effect));

test("exports a runtime adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("runtime");
  expect(descriptor.package).toBe("@gettomo/runtimes");
  expect(descriptor.adapters).toEqual([
    "paseo",
    "orca",
    "herdr",
    "rex",
    runtimeName.alma,
    "scripted",
  ]);
});

const shellRequest = (id: string, command: string) => ({
  kind: "tool",
  name: "CodexBash",
  id,
  input: { command },
});

describe("paseo runtime", () => {
  test("Paseo can resume a closed leader only for synthesis of the verified completed turn", async () => {
    const lead = {
      id: "lead",
      status: "closed",
      attentionReason: "finished",
      cwd: "/project",
      provider: "codex",
      model: "model",
      pendingPermissions: [],
    };
    const user = {
      turnId: "plan",
      seqEnd: 3,
      item: { type: "user_message", clientMessageId: "original" },
    };
    const reply = {
      turnId: "plan",
      seqStart: 4,
      item: { type: "assistant_message", text: "The saved plan" },
    };
    const tail = { agentId: lead.id, agent: lead, entries: [user, reply] };
    let page: object = tail;
    const sent: unknown[] = [];
    const client = {
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: () => ({
          id: lead.id,
          refresh: async () => ({ agent: lead }),
          timeline: { refetch: async () => page },
          send: async (text: string, options: object) => {
            sent.push({ text, options });
          },
        }),
      },
    };
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => client) as never,
    });
    const expected = { cwd: lead.cwd, model: "codex/model", messageId: "original" };
    const send = (check: typeof expected & { synthesisReply?: string }) =>
      runtime.send({
        agentId: lead.id,
        access: "read-only",
        prompt: "Summarize",
        messageId: "final",
        expected: check,
      });
    const synthesis = { ...expected, synthesisReply: reply.item.text };
    try {
      expect((await flip(send(expected))).code).toBe("conflict");
      for (const changed of [
        { gap: true },
        { hasNewer: true },
        { staleCursor: true },
        { agentId: "moved" },
        { entries: [user] },
        { entries: [user, { ...reply, turnId: "other" }] },
        { entries: [user, { ...reply, seqStart: 2 }] },
        { entries: [user, { ...reply, item: { ...reply.item, text: "different" } }] },
        { entries: [{ ...user, item: { ...user.item, clientMessageId: "later" } }, reply] },
        ...[
          { id: "other" },
          { cwd: "/elsewhere" },
          { model: "different" },
          { status: "error" },
          { attentionReason: "permission" },
          { attentionReason: "error" },
          { activeTurn: {} },
          { nextTurnPending: true },
          { archivedAt: "today" },
          { providerUnavailable: true },
          { pendingPermissions: [{}] },
        ].map((change) => ({ agent: { ...lead, ...change } })),
      ]) {
        page = { ...tail, ...changed };
        expect((await flip(send(synthesis))).code).toBe("conflict");
      }
      expect(sent).toHaveLength(0);
      page = tail;
      await run(send(synthesis));
      expect(sent).toEqual([
        { text: "Summarize", options: { messageId: "final", activeTurnBehavior: "queue" } },
      ]);
    } finally {
      await runtime.close();
    }
  });

  test("Paseo targets a single verified tool after reorder and rejects changed or duplicate requests", async () => {
    const turn = { agentId: "agent", messageId: "message", host: "host" };
    const rules = shellRequest("rules", "gh api repos/private/project/branches/develop/protection");
    const reviews = shellRequest(
      "reviews",
      "gh api graphql -f query='{pullRequests {latestReviews statusCheckRollup}}'",
    );
    const checkout = shellRequest(
      "checkout",
      'git -c key="value" clone private /tmp/local && git fetch origin refs/pull/42/head',
    );
    const question = { ...rules, kind: "question", id: "question" };
    const agent = { id: turn.agentId, pendingPermissions: [rules, reviews, checkout, question] };
    const decisions: unknown[] = [];
    const client = {
      connect: async () => {},
      close: async () => {},
      getConnectionState: () => ({ status: "connected" }),
      hosts: { list: async () => ({ self: { serverId: turn.host } }) },
      agents: {
        ref: () => ({
          id: agent.id,
          timeline: {
            refetch: async () => ({
              agentId: agent.id,
              agent,
              entries: [
                { turnId: "turn", item: { type: "user_message", messageId: turn.messageId } },
              ],
            }),
          },
          respondToPermission: async (answer: unknown) => {
            decisions.push(answer);
          },
        }),
      },
    };
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => client) as never,
    });
    try {
      const tools = await run(runtime.pendingTools!(turn));
      expect(tools?.map((t) => t.id)).toEqual(["rules", "reviews", "checkout"]);
      expect(tools?.map((t) => t.preview?.summary)).toEqual([
        "Script mentions GitHub branch protection",
        "Script mentions PR reviews and CI",
        "Script mentions cloning a repository and fetching PRs",
      ]);
      expect(JSON.stringify(tools)).not.toMatch(/private|No merge requested|\/tmp\/local/);
      const decide = () =>
        run(
          runtime.decideTool!(turn, {
            fingerprint: tools![1]!.fingerprint,
            behavior: "allow",
            authorized: () => true,
          }),
        );
      agent.pendingPermissions = [reviews, { ...question, id: reviews.id }];
      expect(await decide()).toBe(false);
      agent.pendingPermissions = [shellRequest("reviews", "gh pr merge 42"), rules];
      expect(await decide()).toBe(false);
      agent.pendingPermissions = [reviews, checkout, rules];
      expect(await decide()).toBe(true);
      expect(decisions).toEqual([{ requestId: "reviews", response: { behavior: "allow" } }]);
    } finally {
      await runtime.close();
    }
  });

  test("reconnect checks the pinned host and classifies read failures", async () => {
    for (const nextHost of ["one", "two"]) {
      let connected = true;
      let calls = 0;
      const clients = ["one", nextHost].map((id, index) => ({
        connect: async () => {},
        close: async () => {},
        getConnectionState: () => ({
          status: index === 0 && !connected ? "disconnected" : "connected",
        }),
        hosts: { list: async () => ({ self: { serverId: id } }) },
        agents: {
          ref: () => ({
            refresh: async () => {
              calls++;
              return null;
            },
          }),
        },
      }));
      let index = 0;
      const runtime = makePaseoRuntime({
        url: "ws://127.0.0.1:6767",
        createClient: (() => clients[index++]!) as never,
      });
      expect(await run(runtime.host())).toBe("one");
      connected = false;
      if (nextHost === "one") {
        expect(await run(runtime.inspect("id"))).toBeNull();
        expect(calls).toBe(1);
      } else {
        expect((await flip(runtime.inspect("id"))).code).toBe("conflict");
        expect(calls).toBe(0);
      }
      await runtime.close();
    }
    for (const error of [
      new Error("dropped"),
      new DaemonRpcError({ requestId: "r", error: "refused" }),
    ]) {
      const client = {
        connect: async () => {},
        close: async () => {},
        getConnectionState: () => ({ status: "connected" }),
        agents: {
          ref: () => ({
            refresh: async () => {
              throw error;
            },
          }),
        },
      };
      const runtime = makePaseoRuntime({
        url: "ws://127.0.0.1:6767",
        createClient: (() => client) as never,
      });
      const expected = error instanceof DaemonRpcError ? "failed" : "unavailable";
      expect((await flip(runtime.inspect("id"))).code).toBe(expected);
      expect((await flip(runtime.awaitTurn("id", 50, null))).code).toBe(expected);
      await runtime.close();
    }
  });
  test("close aborts an unanswered handshake and retains the pinned host", async () => {
    let connected = true;
    let rejectHandshake: ((error: Error) => void) | undefined;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    const begun = Promise.withResolvers<void>();
    let index = 0;
    let closes = 0;
    const clients = [
      {
        connect: async () => {},
        close: async () => {},
        getConnectionState: () => ({ status: connected ? "connected" : "disconnected" }),
        hosts: { list: async () => ({ self: { serverId: "one" } }) },
      },
      {
        connect: () =>
          new Promise<void>((_resolve, reject) => {
            rejectHandshake = reject;
            handshakeTimer = setTimeout(() => reject(new Error("timeout")), 5_000);
            begun.resolve();
          }),
        close: async () => {
          closes++;
          if (handshakeTimer) clearTimeout(handshakeTimer);
          rejectHandshake?.(new Error("closed"));
        },
        getConnectionState: () => ({ status: "connected" }),
      },
      {
        connect: async () => {},
        close: async () => {},
        getConnectionState: () => ({ status: "connected" }),
        hosts: { list: async () => ({ self: { serverId: "two" } }) },
      },
    ];
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => clients[index++]!) as never,
    });
    expect(await run(runtime.host())).toBe("one");
    connected = false;
    const pending = flip(runtime.host());
    await begun.promise;
    const start = Date.now();
    await runtime.close();
    expect(Date.now() - start).toBeLessThan(100);
    expect(closes).toBeGreaterThanOrEqual(1);
    expect((await pending).code).toBe("unavailable");
    expect((await flip(runtime.host())).code).toBe("conflict");
    await runtime.close();
  });

  test("close remains bounded when a client close hangs", async () => {
    const client = {
      connect: async () => {},
      close: () => new Promise<void>(() => {}),
      getConnectionState: () => ({ status: "connected" }),
      hosts: { list: async () => ({ self: { serverId: "one" } }) },
    };
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => client) as never,
    });
    expect(await run(runtime.host())).toBe("one");
    const start = Date.now();
    await runtime.close();
    expect(Date.now() - start).toBeGreaterThanOrEqual(200);
    expect(Date.now() - start).toBeLessThan(600);
  });

  test("failed reconnect never loses host pin", async () => {
    let connected = true;
    let calls = 0;
    const make = (id: string, fail = false) => ({
      connect: async () => {
        if (fail) throw new Error("down");
      },
      close: async () => {},
      getConnectionState: () => ({
        status: id === "one" && !connected ? "disconnected" : "connected",
      }),
      hosts: { list: async () => ({ self: { serverId: id } }) },
      agents: {
        ref: () => ({
          refresh: async () => {
            calls++;
            return null;
          },
        }),
      },
    });
    const clients = [make("one"), make("one", true), make("two")];
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => clients.shift()!) as never,
    });
    expect(await run(runtime.host())).toBe("one");
    connected = false;
    expect((await flip(runtime.inspect("id"))).code).toBe("unavailable");
    expect((await flip(runtime.inspect("id"))).code).toBe("conflict");
    expect(calls).toBe(0);
    await runtime.close();
  });

  test("await budget includes refresh and bounds an unresponsive finish wait", async () => {
    for (const slowRefresh of [true, false]) {
      let waited = 0;
      const client = {
        connect: async () => {},
        close: async () => {},
        getConnectionState: () => ({ status: "connected" }),
        agents: {
          ref: () => ({
            refresh: async () => {
              if (slowRefresh) await new Promise((resolve) => setTimeout(resolve, 65));
              return {};
            },
            waitForFinish: async () => {
              waited++;
              return new Promise(() => {});
            },
          }),
        },
      };
      const runtime = makePaseoRuntime({
        url: "ws://127.0.0.1:6767",
        createClient: (() => client) as never,
      });
      const start = Date.now();
      expect(await run(runtime.awaitTurn("id", 20, null))).toEqual({ status: "running" });
      expect(Date.now() - start).toBeLessThan(150);
      expect(waited).toBe(slowRefresh ? 0 : 1);
      await runtime.close();
    }
  });
  test("refresh and tail reads cannot exceed the turn budget", async () => {
    for (const slow of ["refresh", "tail"] as const) {
      const client = {
        connect: async () => {},
        close: async () => {},
        getConnectionState: () => ({ status: "connected" }),
        agents: {
          ref: () => ({
            id: "a",
            refresh: async () => {
              if (slow === "refresh") await delay300();
              return {};
            },
            waitForFinish: async () => ({ status: "idle", lastMessage: "unverified" }),
            timeline: {
              refetch: async () => {
                await delay300();
                throw new Error("late");
              },
            },
          }),
        },
      };
      const runtime = makePaseoRuntime({
        url: "ws://127.0.0.1:6767",
        createClient: (() => client) as never,
      });
      const started = Date.now();
      expect(await run(runtime.awaitTurn("a", 20, "message"))).toEqual({ status: "running" });
      expect(Date.now() - started).toBeLessThan(120);
      await runtime.close();
    }
  });
  test("await deadline covers reconnect host verification", async () => {
    let connected = true;
    let calls = 0;
    let index = 0;
    const clients = ["first", "replacement"].map((which) => ({
      connect: async () => {},
      close: async () => {},
      getConnectionState: () => ({
        status: which === "first" && !connected ? "disconnected" : "connected",
      }),
      hosts: {
        list: async () => {
          if (which === "replacement") await delay300();
          return { self: { serverId: "one" } };
        },
      },
      agents: {
        ref: () => ({
          refresh: async () => {
            calls++;
            return {};
          },
          waitForFinish: async () => ({ status: "timeout" }),
        }),
      },
    }));
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => clients[index++]!) as never,
    });
    expect(await run(runtime.host())).toBe("one");
    connected = false;
    const start = Date.now();
    expect(await run(runtime.awaitTurn("id", 20, null))).toEqual({ status: "running" });
    expect(Date.now() - start).toBeLessThan(120);
    expect(calls).toBe(0);
    await runtime.close();
  });

  test("paseo refuses a moved session before send", async () => {
    let sent = 0;
    const client = {
      connect: async () => {},
      close: async () => {},
      getConnectionState: () => ({ status: "connected" }),
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { cwd: "/other", pendingPermissions: [], status: "idle" },
          }),
          send: async () => {
            sent++;
          },
        }),
      },
    };
    const runtime = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => client) as never,
    });
    const error = await flip(
      runtime.send({
        agentId: "id",
        prompt: "hi",
        messageId: "m",
        access: "read-only",
        cwd: "/local",
      }),
    );
    expect(error.code).toBe("conflict");
    expect(sent).toBe(0);
    await runtime.close();
  });
  test("an unreachable daemon is reported as unavailable: nothing was sent", async () => {
    const runtime = makePaseoRuntime({ url: "ws://127.0.0.1:9/ws", connectTimeoutMs: 2_000 });
    const start = {
      agentId: "a1",
      model: "claude/claude-opus-5-5",
      cwd: "/tmp",
      title: "t",
      prompt: "p",
      idempotencyKey: "k",
      labels: {},
      access: "read-only" as const,
    };
    for (const effect of [
      runtime.host(),
      runtime.start(start),
      runtime.send({ agentId: "a1", prompt: "p", messageId: "m", access: "read-only" }),
    ]) {
      const error = await flip(effect);
      expect(error.code).toBe("unavailable");
      expect(error.message).toContain("ws://127.0.0.1:9/ws");
    }
    await runtime.close();
  });
});

const scenario = (value: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), "friends-scripted-")), "scenario.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
};
const start = (agentId: string, idempotencyKey: string) => ({
  agentId,
  model: "codex/gpt-6.2-sol",
  cwd: "/tmp",
  title: "t",
  prompt: "## Request\n\nFix it",
  idempotencyKey,
  labels: {},
  access: "read-only" as const,
});

describe("scripted runtime", () => {
  test("starting the same session twice is idempotent; a different key conflicts", async () => {
    const runtime = makeScriptedRuntime(scenario({}));
    await run(runtime.start(start("a1", "k1")));
    await run(runtime.start(start("a1", "k1")));
    expect((await flip(runtime.start(start("a1", "k2")))).code).toBe("rejected");
    expect(await run(runtime.awaitTurn("a1", 1000, "k1"))).toEqual({
      status: "completed",
      text: "Done: Fix it",
    });
    expect(await run(runtime.inspect("a1"))).toMatchObject({
      agentId: "a1",
      model: "codex/gpt-6.2-sol",
    });
    expect(await run(runtime.inspect("nope"))).toBeNull();
    await runtime.close();
  });

  test("faults model definite and uncertain delivery", async () => {
    const runtime = makeScriptedRuntime(
      scenario({ faults: { start: "uncertain-after", send: "busy" } }),
    );
    expect((await flip(runtime.start(start("a1", "k1")))).code).toBe("uncertain");
    expect(await run(runtime.inspect("a1"))).not.toBeNull();
    expect(
      (
        await flip(
          runtime.send({ agentId: "a1", prompt: "x", messageId: "m1", access: "read-only" }),
        )
      ).code,
    ).toBe("conflict");
    expect(await run(runtime.host())).toBe("scripted-host");
    await runtime.close();
  });
});

test("terminal host probe uses the same binary, session and model lookup as the runtime", async () => {
  const env = {
    PATH: "",
    FRIENDS_HERDR_BIN: "/bin/sh",
    FRIENDS_HERDR_SESSION: "work-1",
    GETTOMO_CODEX_BIN: "/bin/sh",
    GETTOMO_CODEX_MODELS: "model-a,invalid model,model-a,model-b",
  };
  const found = await probeTerminalHost("herdr", env);
  expect(found).toMatchObject({
    kind: "herdr",
    binary: "/bin/sh",
    herdrSession: "work-1",
    herdrSessionValid: true,
  });
  expect(found.providers[0]?.models.map((model) => model.id)).toEqual(["model-a", "model-b"]);
  const missing = await probeTerminalHost("herdr", {
    ...env,
    GETTOMO_HERDR_BIN: "relative",
    GETTOMO_HERDR_SESSION: "-bad",
  });
  expect(missing).toMatchObject({ binary: null, herdrSession: "-bad", herdrSessionValid: false });
  const rex = await probeTerminalHost("rex", { ...env, GETTOMO_REX_BIN: "/bin/sh" });
  expect(rex).toMatchObject({ binary: "/bin/sh", herdrSession: null, herdrSessionValid: false });
});

test("Paseo refuses credentials, queries and fragments before calling the SDK", async () => {
  for (const url of [
    "ws://hidden-user:hidden-password@127.0.0.1:9/ws",
    "ws://127.0.0.1:9/ws?token=hidden-token",
    "wss://127.0.0.1:9/ws#hidden-fragment",
  ]) {
    const runtime = makePaseoRuntime({ url });
    try {
      const error = await flip(runtime.host());
      expect(error.code).toBe("usage");
      expect(error.message).not.toContain("hidden-");
    } finally {
      await runtime.close();
    }
  }
});

test("read-only terminal activity accepts intact v1 and v2 stores without migration", async () => {
  const home = mkdtempSync(join(tmpdir(), "activity-terminal-"));
  const file = join(home, "herdr.db");
  const runtime = makeTerminalRuntime({ kind: "herdr", home, entry: "", env: {}, readonly: true });
  try {
    expect(await run(runtime.host())).toMatch(/^herdr:uninitialized:/);
    expect(await run(runtime.discover())).toEqual([]);
    openTerminalStore(file, "herdr", "test", true).db.close();
    const current = readFileSync(file);
    const host = await run(runtime.host());
    expect(host).toMatch(/^herdr:[0-9a-f-]{36}:/);
    expect(await run(runtime.discover())).toEqual([]);
    await runtime.close();
    expect(readFileSync(file)).toEqual(current);
    {
      using db = new Database(file);
      db.exec("DROP TABLE worktrees; ALTER TABLE turns DROP COLUMN access; PRAGMA user_version=1;");
    }
    const legacy = readFileSync(file);
    expect(await run(runtime.host())).toBe(host);
    expect(await run(runtime.discover())).toEqual([]);
    await runtime.close();
    expect(readFileSync(file)).toEqual(legacy);
    chmodSync(file, 0o644);
    expect((await flip(runtime.host())).code).toBe("blocked");
    expect(readFileSync(file)).toEqual(legacy);
  } finally {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("bridge scans and inbox reads can wait at the same scripted host gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-host-gate-"));
  const scenarioPath = join(dir, "scenario.json");
  const hold = scenarioPath + ".hold-host";
  const runtime = makeScriptedRuntime(scenarioPath);
  try {
    writeFileSync(scenarioPath, JSON.stringify({ holdHost: true }));
    writeFileSync(hold, "");
    const readers = Promise.all([run(runtime.host()), run(runtime.host())]);
    try {
      expect(await Promise.race([readers, Bun.sleep(85).then(() => "held")])).toBe("held");
    } finally {
      unlinkSync(hold);
    }
    expect(await readers).toEqual(["scripted-host", "scripted-host"]);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only scripted Activity waits at a host gate without writing a ready marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-readonly-host-"));
  const scenarioPath = join(dir, "scenario.json");
  const hold = scenarioPath + ".hold-host";
  const ready = scenarioPath + ".host-ready";
  const runtime = makeScriptedRuntime(scenarioPath, { readonly: true });
  try {
    writeFileSync(scenarioPath, JSON.stringify({ holdHost: true }));
    writeFileSync(hold, "");
    const pending = run(runtime.host());
    try {
      expect(await Promise.race([pending, Bun.sleep(85).then(() => "held")])).toBe("held");
      expect(existsSync(ready)).toBe(false);
    } finally {
      unlinkSync(hold);
      await pending;
    }
    expect(await pending).toBe("scripted-host");
    expect(existsSync(ready)).toBe(false);
    expect(existsSync(scenarioPath + ".state.db")).toBe(false);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Paseo edits in a verified worktree across restarts and refuses changed access", async () => {
  const root = mkdtempSync(join(tmpdir(), "tomo-paseo-edit-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  const id = crypto.randomUUID();
  let path = "";
  let head = "first";
  let running = false;
  let reloads = 0;
  const interrupted = Promise.withResolvers<void>();
  let switchTurn = false;
  let deadOwner = false;
  const lease = join(root, "lease");
  const sent: string[] = [];
  const agent = () => ({
    id,
    cwd: path,
    model: "test",
    provider: "codex",
    activeTurn: running ? { turnId: "one" } : undefined,
    status: running ? "running" : "idle",
    pendingPermissions: [],
  });
  const client = {
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => {
        if (switchTurn) head = "other";
        return { self: { serverId: "host" } };
      },
    },
    agents: {
      create: async (input: { cwd: string }) => {
        path = input.cwd;
        writeFileSync(join(path, "file"), "fixed");
        return agent();
      },
      ref: () => ({
        id,
        refresh: async () => ({ agent: agent() }),
        waitForFinish: async () => {
          if (!deadOwner) unlinkSync(lease);
          // Reload can wake the waiter with a partial assistant message
          // before the interrupt itself has been acknowledged.
          await interrupted.promise;
          return { status: "idle" };
        },
        reload: async () => {
          reloads++;
          running = false;
          interrupted.resolve();
          await Bun.sleep(80);
        },
        send: async (text: string) => {
          sent.push(text);
        },
        timeline: {
          refetch: async () => ({
            agentId: id,
            agent: agent(),
            entries: [
              { turnId: "one", seqEnd: 1, item: { type: "user_message", clientMessageId: head } },
              { turnId: "one", seqStart: 2, item: { type: "assistant_message", text: "fixed" } },
            ],
          }),
        },
      }),
    },
  };
  const make = () =>
    makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      home,
      env: { ...process.env, GETTOMO_EDIT_LEASE: lease },
      createClient: (() => client) as never,
    });
  const runtime = make();
  try {
    const git = (...args: string[]) =>
      expect(Bun.spawnSync(["git", "-C", cwd, ...args]).exitCode).toBe(0);
    Bun.spawnSync(["mkdir", "-p", cwd, home]);
    git("init");
    writeFileSync(join(cwd, "file"), "broken");
    git("add", "file");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "base");
    writeFileSync(lease, new Date(Date.now() + 30000).toISOString());
    await run(runtime.host());
    await run(
      runtime.start({
        agentId: id,
        access: "edit",
        prompt: "fix",
        labels: {},
        title: "test",
        cwd,
        model: "codex/test",
        idempotencyKey: "first",
      }),
    );
    expect(readFileSync(join(cwd, "file"), "utf8")).toBe("broken");
    expect(readFileSync(join(path, "file"), "utf8")).toBe("fixed");
    await runtime.close();
    const again = make();
    try {
      expect((await run(again.inspect(id)))?.workspace?.path).toBe(path);
      await run(again.host());
      expect((await run(again.verifyWorkspace!(id))).path).toBe(path);
      expect((await run(again.inspect(id)))?.access).toBe("edit");
      expect(
        (
          await flip(
            again.send({ agentId: id, access: "read-only", prompt: "hello", messageId: "second" }),
          )
        ).code,
      ).toBe("conflict");
      const send = () =>
        again.send({
          agentId: id,
          access: "edit",
          prompt: "follow",
          messageId: "second",
          deliveredMessageIds: ["first", "higher-id-delivered-earlier"],
        });
      head = "untracked";
      expect((await flip(send())).code).toBe("conflict");
      expect(sent).toEqual([]);
      head = "first";
      unlinkSync(lease);
      expect((await flip(send())).code).toBe("rejected");
      expect(sent).toEqual([]);
      writeFileSync(lease, new Date(Date.now() + 30000).toISOString());
      await run(send());
      expect(sent).toEqual(["follow"]);
      running = true;
      const owner = Bun.spawn(["sleep", "60"]);
      owner.kill("SIGKILL");
      await owner.exited;
      for (const turnCase of ["other", "switched", "dead-other", "same"]) {
        head = "first";
        switchTurn = turnCase === "switched";
        deadOwner = turnCase === "dead-other" || turnCase === "same";
        writeFileSync(
          lease,
          new Date(Date.now() + 30000).toISOString() + (deadOwner ? "\n" + owner.pid : ""),
        );
        const message = turnCase.endsWith("other") ? "other" : "first";
        const wait = again.awaitTurn(id, 2000, message);
        if (turnCase === "same") expect((await run(wait)).status).toBe("failed");
        else expect((await flip(wait)).code).toBe("uncertain");
        expect(reloads).toBe(turnCase === "same" ? 1 : 0);
      }
      unlinkSync(join(path, ".git"));
      expect((await flip(again.verifyWorkspace!(id))).code).toBe("blocked");
    } finally {
      await again.close();
    }
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});
