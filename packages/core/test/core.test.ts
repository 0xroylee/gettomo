import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import {
  AgentRuntime,
  expandCommandPrompt,
  FriendRegistry,
  HostEnv,
  Ledger,
  renderInstantView,
  type Task,
  normalizeCommandLookup,
  resolveChatTarget,
  coordinatorPrompt,
  defineAdapterPackage,
  delegatedPrompt,
  directPrompt,
  exitCodeFor,
  type FriendProfile,
  Friends,
  type FriendsError,
  memoryEntries,
  nameProblem,
  parseAssignments,
  parseModelRef,
  presets,
  runtimeLabel,
} from "../src/index.ts";

const friend = (name: string, memory: string): FriendProfile => ({
  name,
  preset: "engineer",
  model: "codex/gpt-6.2-sol",
  description: "",
  createdAt: "2026-01-01T00:00:00Z",
  role: presets.engineer.role,
  memory: `# Memory: ${name}\n\n${memory}`,
});

describe("domain rules", () => {
  test("model references split at the first slash", () => {
    expect(parseModelRef("claude/claude-opus-5-5")).toEqual({
      provider: "claude",
      model: "claude-opus-5-5",
    });
    expect(parseModelRef("opencode/opencode/flash")).toEqual({
      provider: "opencode",
      model: "opencode/flash",
    });
    for (const bad of ["claude", "/x", "x/", "a b/c", ""]) expect(parseModelRef(bad)).toBeNull();
  });

  test("names are short lowercase slugs", () => {
    expect(nameProblem("friend", "max")).toBeNull();
    expect(nameProblem("friend", "max-2")).toBeNull();
    for (const bad of ["Max", "2max", "@max", "max/../x", "a".repeat(33), ""]) {
      expect(nameProblem("friend", bad)).not.toBeNull();
    }
  });

  test("error codes map to documented exit statuses", () => {
    expect(exitCodeFor("usage")).toBe(2);
    expect(exitCodeFor("not-found")).toBe(3);
    expect(exitCodeFor("blocked")).toBe(4);
    expect(exitCodeFor("uncertain")).toBe(5);
    expect(exitCodeFor("conflict")).toBe(5);
    expect(exitCodeFor("unavailable")).toBe(6);
    expect(exitCodeFor("failed")).toBe(1);
  });

  test("adapter descriptors are frozen copies", () => {
    const adapters = ["a"];
    const descriptor = defineAdapterPackage({ kind: "storage", package: "x", adapters });
    adapters.push("b");
    expect(descriptor.adapters).toEqual(["a"]);
    expect(Object.isFrozen(descriptor)).toBe(true);
  });

  test("runtimeLabel formats known and custom runtimes", () => {
    expect(runtimeLabel("paseo")).toBe("Paseo");
    expect(runtimeLabel("scripted")).toBe("Paseo");
    expect(runtimeLabel("orca")).toBe("Orca");
    expect(runtimeLabel("herdr")).toBe("Herdr");
    expect(runtimeLabel("rex")).toBe("Rex");
    expect(runtimeLabel("custom")).toBe("Custom");
    expect(runtimeLabel("")).toBe("the runtime");
  });
});

const block = (body: string) => "```friends-assignments\n" + body + "\n```";

describe("prompts", () => {
  const alex = friend("alex", "- 2026-01-01: SECRET-ALEX\n");
  const max = friend("max", "- 2026-01-01: NOTE-MAX\n");

  test("memory goes only into the friend's own direct and delegated sessions, never the group lead prompt", () => {
    expect(directPrompt(max, "Fix it")).toContain("NOTE-MAX");
    expect(directPrompt(max, "Fix it")).not.toContain("SECRET-ALEX");
    const group = { name: "eng", lead: "alex", members: ["alex", "max"], createdAt: "" };
    const lead = coordinatorPrompt(
      alex,
      group,
      [{ name: "max", preset: "engineer", description: "d" }],
      "Go",
    );
    // The lead's reply becomes members' instructions, so its private memory stays out too.
    expect(lead).not.toContain("SECRET-ALEX");
    expect(lead).not.toContain("NOTE-MAX");
    expect(lead).toContain(presets.engineer.role.trim());
    expect(directPrompt(alex, "Plan")).toContain("SECRET-ALEX");
    const worker = delegatedPrompt(max, "alex", "eng", "Check logs");
    expect(worker).toContain("NOTE-MAX");
    expect(worker).toContain("Check logs");
    expect(worker).not.toContain("SECRET-ALEX");
    expect(worker).not.toContain("friends-assignments");
  });

  test("memory entries are the list items of MEMORY.md", () => {
    expect(memoryEntries("# Memory: x\n\n- one\n- two\ntext\n")).toEqual(["one", "two"]);
  });

  test("assignment blocks parse strictly, and the last block wins", () => {
    expect(parseAssignments("no block")).toEqual({ _tag: "None" });
    expect(
      parseAssignments(block('{"assignments":[{"member":"max","instructions":" go "}]}')),
    ).toEqual({
      _tag: "Found",
      assignments: [{ member: "max", instructions: "go" }],
    });
    expect(
      parseAssignments(
        `${block('{"assignments":[]}')}\n${block('{"assignments":[{"member":"a","instructions":"b"}]}')}`,
      ),
    ).toEqual({ _tag: "Found", assignments: [{ member: "a", instructions: "b" }] });
    expect(parseAssignments(block("not json"))._tag).toBe("Malformed");
    expect(parseAssignments(block('{"tasks":[]}'))._tag).toBe("Malformed");
    expect(
      parseAssignments(block('{"assignments":[{"member":"max","instructions":""}]}'))._tag,
    ).toBe("Malformed");
  });
});

describe("model validation through the runtime port", () => {
  const runtime = Layer.succeed(
    AgentRuntime,
    AgentRuntime.of({
      name: "fake",
      discover: () => Effect.succeed([]),
      host: () => Effect.succeed("h"),
      providers: () =>
        Effect.succeed([
          {
            id: "claude",
            label: "Claude",
            status: "ready",
            enabled: true,
            models: [{ id: "claude-opus-5-5", label: "Opus", isDefault: true, aliases: ["opus"] }],
          },
          { id: "down", label: "Down", status: "error", enabled: true, models: [] },
        ]),
      start: () => Effect.void,
      send: () => Effect.void,
      awaitTurn: () => Effect.succeed({ status: "running" }),
      inspect: () => Effect.succeed(null),
    }),
  );
  const validate = (value: string) =>
    Effect.runPromise(
      Friends.validateModel(value).pipe(
        Effect.provide(runtime),
        Effect.catchTag("FriendsError", (error: FriendsError) =>
          Effect.succeed(`${error.code}: ${error.message}`),
        ),
      ),
    );

  test("accepts catalog models and aliases, returning the canonical ID", async () => {
    expect(await validate("claude/claude-opus-5-5")).toBe("claude/claude-opus-5-5");
    expect(await validate("claude/opus")).toBe("claude/claude-opus-5-5");
  });

  test("rejects unknown providers, unknown models and providers that are not ready", async () => {
    expect(await validate("x/y")).toStartWith("invalid: unknown provider");
    expect(await validate("claude/nope")).toStartWith('invalid: provider "claude" has no model');
    expect(await validate("down/m")).toStartWith('invalid: provider "down" is not available');
  });
});

test("chat command expansion treats user text literally", () => {
  expect(normalizeCommandLookup("/DAILY_REVIEW")).toBe("daily-review");
  expect(expandCommandPrompt("$ARGUMENTS / $ARGUMENTS", " $& $$ ")).toBe("$& $$ / $& $$");
  expect(expandCommandPrompt("Review", " api ")).toBe("Review\n\nArguments: api");
});

test("chat targets prefer engineering for unconfigured DMs and suggest explicit corrections", async () => {
  const registry = FriendRegistry.of({
    ...({} as (typeof FriendRegistry)["Service"]),
    listFriends: () =>
      Effect.succeed(
        ["alex", "max"].map((name) => ({ _tag: "Readable" as const, friend: friend(name, "") })),
      ),
    listGroups: () =>
      Effect.succeed([
        {
          _tag: "Readable",
          group: {
            name: "engineering",
            lead: "alex",
            members: ["alex"],
            createdAt: "",
          },
        },
      ]),
  });
  const resolve = (text: string) =>
    Effect.runPromise(
      Effect.provideService(resolveChatTarget(text, null), FriendRegistry, registry),
    );
  for (const text of ["check", "Engineering: check", "@engineering: check"])
    expect(await resolve(text)).toEqual({ target: "@engineering", prompt: "check" });
  expect(await resolve("@ALEX: check")).toEqual({ target: "alex", prompt: "check" });
  expect(await resolve("max:check")).toEqual({ target: "max", prompt: "check" });
  for (const prefix of ["engineer", "engneering", "gineer"])
    expect(await resolve(prefix + ": check")).toHaveProperty(
      "text",
      expect.stringContaining("Did you mean @engineering?"),
    );
  expect(await resolve("https://example.org/a")).toEqual({
    target: "@engineering",
    prompt: "https://example.org/a",
  });
});

test.each(["team", "friend"] as const)(
  "unreadable %s settings prevent fallback and name the damaged record",
  async (kind) => {
    const missing = {
      _tag: "Unreadable" as const,
      name: kind === "team" ? "engineering" : "alex",
      problem: "damaged",
    };
    const registry = FriendRegistry.of({
      ...({} as (typeof FriendRegistry)["Service"]),
      listFriends: () => Effect.succeed(kind === "friend" ? [missing] : []),
      listGroups: () =>
        Effect.succeed([
          {
            _tag: "Readable",
            group: { name: "sales", lead: "max", members: ["max"], createdAt: "" },
          },
          ...(kind === "team" ? [missing] : []),
        ]),
    });
    const resolve = (text: string) =>
      Effect.runPromise(
        Effect.provideService(resolveChatTarget(text, null), FriendRegistry, registry),
      );
    expect(await resolve("private prompt")).toHaveProperty(
      "text",
      expect.stringContaining("Repair"),
    );
    expect(await resolve(missing.name + ": check")).toHaveProperty(
      "text",
      expect.stringContaining(
        kind === "team" ? "Team @engineering is unreadable" : "Friend alex is unreadable",
      ),
    );
  },
);

test("instant views fall back to recorded work and redact private content", async () => {
  const task = {
    ...({} as Task),
    id: 29,
    target: "@engineering",
    friend: "alex",
    status: "running",
    prompt: "Private topic\nSecond line",
    result: null,
  } satisfies Task;
  const registry = FriendRegistry.of({
    ...({} as (typeof FriendRegistry)["Service"]),
    listFriends: () => Effect.succeed([{ _tag: "Readable", friend: friend("alex", "") }]),
    listGroups: () =>
      Effect.succeed([
        {
          _tag: "Readable",
          group: {
            name: "engineering",
            lead: "alex",
            members: ["alex"],
            createdAt: "",
          },
        },
      ]),
  });
  const render = (
    view: "whats-going-on" | "tasks" | "daily-review",
    includeDetails: boolean,
    prompt = task.prompt,
  ) =>
    Effect.runPromise(
      renderInstantView({ view, includeDetails }).pipe(
        Effect.provideService(FriendRegistry, registry),
        Effect.provideService(
          AgentRuntime,
          AgentRuntime.of({
            ...({} as (typeof AgentRuntime)["Service"]),
            discover: () => Effect.never,
          }),
        ),
        Effect.provideService(
          Ledger,
          Ledger.of({
            ...({} as (typeof Ledger)["Service"]),
            listTasks: () => Effect.succeed([{ _tag: "Task", task: { ...task, prompt } }]),
          }),
        ),
        Effect.provideService(
          HostEnv,
          HostEnv.of({
            ...({} as (typeof HostEnv)["Service"]),
            now: () => "2026-01-01T00:00:00Z",
          }),
        ),
      ),
    );
  const detailed = await render("whats-going-on", true);
  expect(detailed).toContain("#29 Alex (@engineering lead) · running · Private topic");
  expect(detailed).not.toContain("Second line");
  expect(await render("whats-going-on", false)).not.toContain("Private topic");
  expect(await render("tasks", true)).not.toContain("Private topic");
  for (const separator of ["\r", "\r\n", "\n", "\u0085", "\u2028", "\u2029"]) {
    const detail = await render(
      "daily-review",
      true,
      "One\u0000 line" + separator + "secret second line",
    );
    expect(detail).toContain("One line");
    expect(detail).not.toContain("secret second line");
  }
});
