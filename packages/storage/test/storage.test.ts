import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaimInput, FriendsError } from "@gettomo/core";
import { Effect } from "effect";
import {
  descriptor,
  makeFileRegistry,
  homeConfigPath,
  readHomeConfig,
  writeHomeConfig,
  makeSqliteLedger,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  SCHEMA_VERSION,
} from "../src/index.ts";

const temp = () => mkdtempSync(join(tmpdir(), "friends-storage-"));
const run = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(effect);
const code = <A>(effect: Effect.Effect<A, FriendsError>) =>
  Effect.runPromise(Effect.flip(effect)).then((error) => error.code);

const claimInput = (requestId: string, prompt = "hi"): ClaimInput => ({
  scope: "ask:max",
  requestId,
  messageId: `m-${requestId}`,
  now: "2026-01-01T00:00:00Z",
  task: {
    kind: "direct",
    target: "max",
    friend: "max",
    parentId: null,
    prompt,
    agentId: `agent-${requestId}`,
    host: "h1",
    sessionMode: "new",
  },
});

test("exports a storage adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("storage");
  expect(descriptor.package).toBe("@gettomo/storage");
  expect(descriptor.adapters).toEqual([
    "file-registry",
    "sqlite-ledger",
    "run-queue",
    "project-notes",
  ]);
});

describe("sqlite ledger", () => {
  test("a stale capability choice cannot claim an occupied ordinal under another receipt key", async () => {
    const path = join(temp(), "friends.db");
    const fast = makeSqliteLedger(path),
      slow = makeSqliteLedger(path);
    const lead = claimInput("plan");
    const child = (member: string): ClaimInput => {
      const original = claimInput(member);
      return {
        ...original,
        scope: "delegate:1",
        task: { ...original.task, friend: member, target: member, kind: "delegated", parentId: 1 },
        guard: { taskId: 1, ordinal: 1, coordinator: "max", limit: 2 },
      };
    };
    try {
      await run(fast.claim(lead));
      const stale = child("alice");
      expect(await run(slow.decisions(1))).toHaveLength(0);
      expect((await run(fast.claim(child("luna"))))._tag).toBe("Claimed");
      expect(await code(slow.claim(stale))).toBe("conflict");
      expect(await run(slow.receipt(stale.scope, stale.requestId))).toBeNull();
      expect((await run(fast.decisions(1))).map((d) => d.member)).toEqual(["luna"]);
    } finally {
      fast.close();
      slow.close();
    }
  });
  test("a slower recovery cannot reopen a completed turn", async () => {
    const path = join(temp(), "friends.db"),
      fast = makeSqliteLedger(path),
      slow = makeSqliteLedger(path);
    try {
      const request = claimInput("race");
      await run(fast.claim(request));
      const before = await run(slow.getTask(1));
      const running = await run(fast.updateTask(1, { status: "running" }, request.now, before));
      const done = await run(
        fast.updateTask(1, { status: "completed", result: "original" }, request.now, running),
      );
      expect(await run(slow.updateTask(1, { status: "running" }, request.now, before))).toEqual(
        done,
      );
      expect(
        await run(
          slow.updateTask(1, { status: "completed", result: "unrelated" }, request.now, running),
        ),
      ).toEqual(done);
    } finally {
      fast.close();
      slow.close();
    }
  });
  test("a request is claimed once; a failed one is re-claimed by exactly one retry", async () => {
    const ledger = makeSqliteLedger(join(temp(), "friends.db"));
    const first = await run(ledger.claim(claimInput("r1")));
    expect(first._tag).toBe("Claimed");
    if (first._tag !== "Claimed") throw new Error("expected a claim");
    expect(first.task).toMatchObject({
      id: 1,
      status: "dispatching",
      agentId: "agent-r1",
      host: "h1",
    });
    const second = await run(ledger.claim(claimInput("r1")));
    expect(second).toMatchObject({ _tag: "Existing", receipt: { status: "sending" } });

    await run(
      ledger.settleReceipt({
        scope: "ask:max",
        requestId: "r1",
        status: "failed",
        detail: "x",
        now: "t",
      }),
    );
    const retry = await run(ledger.claim(claimInput("r1")));
    expect(retry).toMatchObject({
      _tag: "Claimed",
      task: { id: 1 },
      receipt: { attempts: 2, messageId: "m-r1" },
    });
    expect((await run(ledger.claim(claimInput("r1"))))._tag).toBe("Existing");
    ledger.close();
  });

  test("a failed settlement rolls back both task and receipt when the second write fails", async () => {
    const path = join(temp(), "friends.db");
    const ledger = makeSqliteLedger(path);
    const { scope, requestId, now } = claimInput("rollback");
    try {
      await run(ledger.claim(claimInput(requestId)));
      using db = new Database(path);
      db.exec(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE ON receipts
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
      for (const status of ["failed", "uncertain"] as const) {
        expect(
          await code(ledger.settleReceipt({ scope, requestId, status, detail: "fault", now })),
        ).toBe("storage");
        expect(await run(ledger.getTask(1))).toMatchObject({ status: "dispatching", error: null });
        expect((await run(ledger.receipt(scope, requestId)))?.status).toBe("sending");
      }
    } finally {
      ledger.close();
    }
  });

  test("a confirmed delivery is never downgraded", async () => {
    const ledger = makeSqliteLedger(join(temp(), "friends.db"));
    await run(ledger.claim(claimInput("r1")));
    await run(
      ledger.settleReceipt({
        scope: "ask:max",
        requestId: "r1",
        status: "delivered",
        detail: null,
        now: "t",
      }),
    );
    // Even before the confirming caller links the session, a late negative result
    // must leave the dispatching snapshot intact for its guarded promotion.
    for (const status of ["uncertain", "failed"] as const) {
      const current = await run(
        ledger.settleReceipt({
          scope: "ask:max",
          requestId: "r1",
          status,
          detail: "stale",
          now: "t",
        }),
      );
      expect(current.receipt.status).toBe("delivered");
      expect(current.task).toMatchObject({ status: "dispatching", error: null });
    }
    expect((await run(ledger.receipt("ask:max", "r1")))?.status).toBe("delivered");
    ledger.close();
  });

  test("databases it does not recognize are refused and left unchanged", async () => {
    const dir = temp();
    const garbage = join(dir, "garbage.db");
    writeFileSync(garbage, "not sqlite ".repeat(500));
    const newer = join(dir, "newer.db");
    const db = new Database(newer, { create: true });
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    const foreign = join(dir, "foreign.db");
    const other = new Database(foreign, { create: true });
    other.run("CREATE TABLE notes (x TEXT)");
    other.close();
    for (const path of [garbage, newer, foreign]) {
      const before = readFileSync(path);
      const ledger = makeSqliteLedger(path);
      expect(await code(ledger.listTasks())).toBe("blocked");
      expect(await code(ledger.claim(claimInput("r1")))).toBe("blocked");
      ledger.close();
      expect(readFileSync(path)).toEqual(before);
    }
  });

  test("session and bounded recent reads retain unreadable rows and task-ID ordering", async () => {
    const path = join(temp(), "friends.db");
    const ledger = makeSqliteLedger(path);
    const first = claimInput("panel:1");
    await run(ledger.claim(first));
    await run(ledger.claim(claimInput("unrelated")));
    await run(ledger.claim({ ...claimInput("last"), task: first.task }));
    ledger.close();
    {
      using raw = new Database(path);
      raw.run("UPDATE tasks SET status='broken' WHERE id=3");
      for (const [query, index] of [
        ["SELECT * FROM tasks WHERE agent_id='test' ORDER BY id DESC", "tasks_agent"],
        ["SELECT id FROM tasks WHERE updated_at >= '2026-01-01'", "tasks_updated"],
        ["SELECT id FROM tasks WHERE retry_of_id=1", "tasks_retry"],
      ] as const)
        expect(JSON.stringify(raw.query("EXPLAIN QUERY PLAN " + query).all())).toContain(index);
    }
    try {
      expect(await run(ledger.tasksForSession(first.task.agentId))).toMatchObject([
        { _tag: "UnreadableTask", id: 3 },
        { _tag: "Task", local: false, task: { id: 1 } },
      ]);
      expect(await code(ledger.recentTasks(-1))).toBe("invalid");
      expect(await run(ledger.recentTasks(0))).toEqual([]);
      expect(await run(ledger.recentTasks(2))).toMatchObject([
        { _tag: "UnreadableTask", id: 3 },
        { _tag: "Task", task: { id: 2 } },
      ]);
    } finally {
      ledger.close();
    }
  });

  test("an invalid task row is flagged and blocks work on that task only", async () => {
    const path = join(temp(), "friends.db");
    const ledger = makeSqliteLedger(path);
    await run(ledger.claim(claimInput("r1")));
    await run(ledger.claim(claimInput("r2")));
    ledger.close();
    const db = new Database(path);
    db.run("UPDATE tasks SET status = 'exploded' WHERE id = 1");
    db.close();
    const reopened = makeSqliteLedger(path);
    const entries = await run(reopened.listTasks());
    expect(entries.map((e) => e._tag)).toEqual(["UnreadableTask", "Task"]);
    expect(await code(reopened.getTask(1))).toBe("blocked");
    expect((await run(reopened.getTask(2))).id).toBe(2);
    reopened.close();
  });
});

describe("file registry", () => {
  const profile = {
    name: "max",
    preset: "engineer" as const,
    model: "codex/gpt-6.2-sol",
    description: "d",
    createdAt: "2026-01-01T00:00:00Z",
    role: "# Role\n",
    memory: "# Memory: max\n\n",
  };

  test("friends round-trip through editable files and memory appends", async () => {
    const registry = makeFileRegistry(temp());
    await run(registry.init());
    await run(registry.createFriend(profile));
    expect(await code(registry.createFriend(profile))).toBe("conflict");
    await run(registry.appendMemory("max", "2026-01-02: likes tests"));
    const read = await run(registry.readFriend("max"));
    expect(read).toMatchObject({ name: "max", model: "codex/gpt-6.2-sol", role: "# Role\n" });
    expect(read.memory).toBe("# Memory: max\n\n- 2026-01-02: likes tests\n");
    expect(await code(registry.readFriend("nobody"))).toBe("not-found");
  });

  test("avatar round-trips as an optional friend setting", async () => {
    const registry = makeFileRegistry(temp());
    await run(registry.createFriend(profile));
    const path = registry.paths("max").config;
    expect(readFileSync(path, "utf8")).not.toMatch(/^avatar:/m);
    expect(await run(registry.readFriend("max"))).not.toHaveProperty("avatar");
    for (const avatar of ["https://cdn.example.com/max.png", ":rocket:"]) {
      await run(registry.writeConfig({ ...profile, avatar }));
      expect(await run(registry.readFriend("max"))).toHaveProperty("avatar", avatar);
    }
    await run(registry.writeConfig(profile));
    expect(readFileSync(path, "utf8")).not.toMatch(/^avatar:/m);
    expect(await run(registry.readFriend("max"))).not.toHaveProperty("avatar");
  });

  test.each([
    'avatar: "https://user:avatar-test-secret@example.com/a.png"',
    "avatar: off",
    'avatar: ""',
    "avatar: null",
    "avatar: 42",
    'avatar: ["avatar-test-secret"]',
    'unknown: "avatar-test-secret"',
    'avatar: "https://user:avatar-test-secret@example.com/a.png"\navatar: ":rocket:"',
  ])("blocks damaged avatar configuration %j", async (setting) => {
    const registry = makeFileRegistry(temp());
    await run(registry.createFriend(profile));
    const path = registry.paths("max").config;
    const damaged = Buffer.concat([readFileSync(path), Buffer.from(setting + "\n")]);
    writeFileSync(path, damaged);
    const error = await Effect.runPromise(Effect.flip(registry.readFriend("max")));
    expect(error.code).toBe("blocked");
    expect(error.message).not.toContain("avatar-test-secret");
    if (setting.startsWith("avatar:") && !setting.includes("\navatar:")) {
      expect(error.message).toContain("Remove the avatar key to use the default.");
      expect(error.message).not.toContain("or off");
    }
    const [entry] = await run(registry.listFriends());
    expect(entry?._tag).toBe("Unreadable");
    expect(JSON.stringify(entry)).not.toContain("avatar-test-secret");
    expect(readFileSync(path)).toEqual(damaged);
  });

  test("damaged files are flagged, refused and never rewritten", async () => {
    const registry = makeFileRegistry(temp());
    await run(registry.createFriend(profile));
    const paths = registry.paths("max");
    for (const [file, content] of [
      [paths.config, "name: other\npreset: engineer\nmodel: a/b\ncreatedAt: x\n"],
      [paths.config, "- just\n- a list\n"],
      [paths.config, "name: max\npreset: wizard\nmodel: a/b\ncreatedAt: x\n"],
      [paths.role, Buffer.from([0xff, 0xfe, 0x00])],
    ] as const) {
      const original = readFileSync(file);
      writeFileSync(file, content);
      const before = readFileSync(file);
      expect(await code(registry.readFriend("max"))).toBe("blocked");
      const [entry] = await run(registry.listFriends());
      expect(entry?._tag).toBe("Unreadable");
      expect(readFileSync(file)).toEqual(before);
      writeFileSync(file, original);
    }
    expect((await run(registry.readFriend("max"))).name).toBe("max");
  });

  test("groups contain friends only and the lead must be a member", async () => {
    const registry = makeFileRegistry(temp());
    await run(
      registry.createGroup({ name: "eng", lead: "a", members: ["a", "b"], createdAt: "x" }),
    );
    expect(await run(registry.readGroup("eng"))).toMatchObject({ lead: "a", members: ["a", "b"] });
    writeFileSync(
      registry.groupPath("eng"),
      "name: eng\nlead: a\nmembers: [a, '@ops']\ncreatedAt: x\n",
    );
    expect(await code(registry.readGroup("eng"))).toBe("blocked");
    writeFileSync(registry.groupPath("eng"), "name: eng\nlead: z\nmembers: [a]\ncreatedAt: x\n");
    expect(await code(registry.readGroup("eng"))).toBe("blocked");
  });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")("private permissions", () => {
  test("new state directories are 0700 and friend, group and database files are 0600", async () => {
    const home = join(temp(), "new-home");
    const registry = makeFileRegistry(home);
    await run(registry.init());
    await run(
      registry.createFriend({
        name: "max",
        preset: "engineer",
        model: "codex/gpt-6.2-sol",
        description: "",
        createdAt: "x",
        role: "# Role\n",
        memory: "# Memory: max\n\n",
      }),
    );
    await run(registry.writeRole("max", "# New role\n"));
    await run(registry.createGroup({ name: "eng", lead: "max", members: ["max"], createdAt: "x" }));
    const ledger = makeSqliteLedger(join(home, "friends.db"));
    await run(ledger.claim(claimInput("r1")));
    const paths = registry.paths("max");
    for (const dir of [home, join(home, "friends"), join(home, "groups"), paths.dir]) {
      expect(mode(dir)).toBe(PRIVATE_DIR_MODE);
    }
    for (const file of [
      paths.config,
      paths.role,
      paths.memory,
      registry.groupPath("eng"),
      join(home, "friends.db"),
      join(home, "friends.db-wal"),
    ]) {
      expect(mode(file)).toBe(PRIVATE_FILE_MODE);
    }
    ledger.close();
  });

  test("an existing user-supplied directory keeps its permissions", async () => {
    const home = join(temp(), "existing-home");
    mkdirSync(home, { mode: 0o755 });
    chmodSync(home, 0o755);
    await run(makeFileRegistry(home).init());
    const ledger = makeSqliteLedger(join(home, "friends.db"));
    await run(ledger.init());
    ledger.close();
    expect(mode(home)).toBe(0o755);
    expect(mode(join(home, "friends"))).toBe(PRIVATE_DIR_MODE);
    expect(mode(join(home, "friends.db"))).toBe(PRIVATE_FILE_MODE);
  });
});

test("separate processes creating the task database at once all open it", async () => {
  // SQLite does not wait on busy_timeout while switching to WAL, so this
  // collided when two first commands started together.
  const entry = join(import.meta.dir, "../src/index.ts");
  const opener = `const { makeSqliteLedger } = await import(${JSON.stringify(entry)});
const { Effect } = await import("effect");
const result = await Effect.runPromise(Effect.result(makeSqliteLedger(process.argv[1]).receipt("s", "r")));
process.exit(result._tag === "Success" ? 0 : 1);`;
  const failures: number[] = [];
  for (let round = 0; round < 20; round++) {
    const path = join(temp(), "friends.db");
    const codes = await Promise.all(
      [0, 1].map(
        () =>
          Bun.spawn(["bun", "-e", opener, path], {
            cwd: import.meta.dir,
            stdout: "ignore",
            stderr: "ignore",
          }).exited,
      ),
    );
    if (codes.some((c) => c !== 0)) failures.push(round);
  }
  expect(failures).toEqual([]);
}, 60000);

test("home defaults round-trip with private mode and only the active runtime's settings", async () => {
  const home = temp();
  try {
    expect(await run(readHomeConfig(home))).toBeNull();
    const path = await run(
      writeHomeConfig(home, {
        runtime: "paseo",
        paseoUrl: "wss://localhost:8080/ws",
        herdrSession: "ignored",
      }),
    );
    expect(path).toBe(homeConfigPath(home));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toStartWith("# GetTomo home defaults.");
    expect(await run(readHomeConfig(home))).toEqual({
      runtime: "paseo",
      paseoUrl: "wss://localhost:8080/ws",
    });
    await run(
      writeHomeConfig(home, {
        runtime: "herdr",
        paseoUrl: "ws://localhost",
        herdrSession: "dev.session-2",
      }),
    );
    expect(await run(readHomeConfig(home))).toEqual({
      runtime: "herdr",
      herdrSession: "dev.session-2",
    });
    await run(writeHomeConfig(home, { runtime: "orca" }));
    expect(await run(readHomeConfig(home))).toEqual({ runtime: "orca" });
    await run(writeHomeConfig(home, { runtime: "rex", avatarStyle: "winkfold:doodles" }));
    expect(await run(readHomeConfig(home))).toEqual({
      runtime: "rex",
      avatarStyle: "winkfold:doodles",
    });
    await run(writeHomeConfig(home, { runtime: "rex", avatarStyle: "builtin" }));
    expect(readFileSync(path, "utf8")).not.toMatch(/^avatarStyle:/m);
    expect(await run(readHomeConfig(home))).toEqual({ runtime: "rex" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  "",
  "null",
  "rex",
  "[]",
  "runtime: [",
  "runtime: scripted\nruntime: rex",
  'runtime: rex\n"runt\\u0069me": paseo',
  "{runtime: scripted, runtime: rex}",
  "runtime: rex\npaseoUrl: ws://localhost",
  "runtime: paseo\nherdrSession: work",
  "runtime: paseo\npaseoUrl: ws://private-user:private-password@localhost/ws",
  "runtime: paseo\npaseoUrl: ws://localhost/ws?token=private",
  "runtime: paseo\npaseoUrl: ws://localhost/ws#private",
  "runtime: scripted",
  "runtime: 7",
  "runtime: rex\nextra: 1",
  "runtime: rex\npaseoUrl: https://example.test",
  "runtime: paseo\npaseoUrl: ''",
  "runtime: paseo\npaseoUrl: null",
  "runtime: herdr\nherdrSession: '-leading-dash'",
  "runtime: herdr\nherdrSession: 123",
  "runtime: herdr\nherdrSession: " + "a".repeat(65),
  "runtime: rex\navatarStyle: invalid",
  "runtime: rex\navatarStyle: winkfold:all",
  "runtime: rex\navatarStyle: 42",
  Buffer.from([0xff, 0xfe]),
])("damaged defaults cannot be read or overwritten (%p)", async (bytes) => {
  const home = temp();
  try {
    const path = homeConfigPath(home);
    writeFileSync(path, bytes);
    const original = readFileSync(path);
    expect(await code(readHomeConfig(home))).toBe("blocked");
    expect(await code(writeHomeConfig(home, { runtime: "rex" }))).toBe("blocked");
    expect(readFileSync(path)).toEqual(original);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("config path refuses directories and symlinks", async () => {
  const home = temp();
  try {
    const path = homeConfigPath(home);
    mkdirSync(path);
    expect(await code(readHomeConfig(home))).toBe("blocked");
    rmSync(path, { recursive: true });
    const target = join(home, "other.yaml");
    writeFileSync(target, "runtime: rex\n");
    symlinkSync(target, path);
    expect(await code(writeHomeConfig(home, { runtime: "paseo" }))).toBe("blocked");
    expect(readFileSync(target, "utf8")).toBe("runtime: rex\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("flow defaults accept comments containing commas outside quoted keys and values", async () => {
  const home = temp();
  try {
    const path = homeConfigPath(home);
    writeFileSync(path, "{runtime: rex} # note, generated\n");
    expect(await run(readHomeConfig(home))).toEqual({ runtime: "rex" });
    writeFileSync(path, '{ "runtime": paseo, paseoUrl: "ws://localhost/a,b" } # note, generated\n');
    expect(await run(readHomeConfig(home))).toEqual({
      runtime: "paseo",
      paseoUrl: "ws://localhost/a,b",
    });
    writeFileSync(path, "{runtime: scripted, runtime: rex} # comment, generated\n");
    expect(await code(readHomeConfig(home))).toBe("blocked");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("command settings merge with starters and reject damaged files", async () => {
  const home = temp();
  const path = join(home, "commands.yaml");
  const read = () => run(makeFileRegistry(home).listCommands!());
  try {
    expect(await read()).toHaveLength(5);
    writeFileSync(
      path,
      "tasks: {enabled: false}\nreview:\n  description: Review changes\n  target: '@engineering'\n  prompt: |\n    Review $ARGUMENTS\n",
      { mode: 0o600 },
    );
    expect(await read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: expect.objectContaining({ name: "tasks", enabled: false }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({ name: "review", target: "@engineering" }),
        }),
      ]),
    );
    if (process.platform !== "win32") {
      for (const permissions of [0o644, 0o666, 0o700, 0o400]) {
        chmodSync(path, permissions);
        expect((await read())[0]?._tag).toBe("UnreadableCommand");
      }
      chmodSync(path, 0o600);
    }
    writeFileSync(path, "tasks: {description: 'First line, with # text',\n  enabled: false}\n");
    expect(await read()).toHaveLength(5);
    for (const source of [
      "{tasks: {},\n tasks: {}}",
      'true: {description: First, target: max, prompt: x}\n"true": {description: Second, target: max, prompt: y}',
      "tasks: {enabled: false,\n  enabled: true}",
      'tasks: {enabled: false, # comment\n  "enabled": true}',
      "tasks:\n  {enabled: false,\n   enabled: true}",
      "{tasks: {enabled: false,\n enabled: true}}",
      "tasks:\n  enabled: true\n  enabled: false",
      "tasks: {enabled: false, enabled: true}",
      "tasks: {}\ntasks: {}",
      "tomo: {}",
      "tasks: {enabled: null}",
      Buffer.from([255]),
    ]) {
      writeFileSync(path, source);
      expect((await read())[0]?._tag).toBe("UnreadableCommand");
      expect(readFileSync(path)).toEqual(Buffer.from(source));
    }
    rmSync(path);
    symlinkSync(join(home, "missing"), path);
    expect((await read())[0]?._tag).toBe("UnreadableCommand");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
