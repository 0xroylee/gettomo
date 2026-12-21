import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { AgentRuntime, defineAdapterPackage, RuntimeError, Storage } from "../src/index.ts";

describe("core ports", () => {
  test("a runtime implementation can be provided and called through the port", async () => {
    const echo = Layer.succeed(
      AgentRuntime,
      AgentRuntime.of({
        name: "echo",
        reply: (request) => Effect.succeed({ agentId: request.agentId, text: request.prompt }),
      }),
    );
    const program = Effect.gen(function* () {
      const runtime = yield* AgentRuntime;
      return yield* runtime.reply({ agentId: "a1", prompt: "hi" });
    });
    expect(await Effect.runPromise(program.pipe(Effect.provide(echo)))).toEqual({
      agentId: "a1",
      text: "hi",
    });
  });

  test("runtime failures surface as tagged errors", async () => {
    const failing = Layer.succeed(
      AgentRuntime,
      AgentRuntime.of({
        name: "down",
        reply: () => Effect.fail(new RuntimeError({ runtime: "down", message: "offline" })),
      }),
    );
    const program = Effect.gen(function* () {
      const runtime = yield* AgentRuntime;
      return yield* runtime.reply({ agentId: "a1", prompt: "hi" });
    }).pipe(
      Effect.catchTag("RuntimeError", (error) =>
        Effect.succeed(`${error.runtime}: ${error.message}`),
      ),
      Effect.provide(failing),
    );
    expect(await Effect.runPromise(program)).toBe("down: offline");
  });

  test("a storage implementation round-trips values through the port", async () => {
    const map = new Map<string, string>();
    const memory = Layer.succeed(
      Storage,
      Storage.of({
        name: "test-memory",
        get: (key) => Effect.sync(() => Option.fromNullishOr(map.get(key))),
        set: (key, value) => Effect.sync(() => void map.set(key, value)),
        remove: (key) => Effect.sync(() => void map.delete(key)),
      }),
    );
    const program = Effect.gen(function* () {
      const storage = yield* Storage;
      yield* storage.set("k", "v");
      const found = yield* storage.get("k");
      yield* storage.remove("k");
      const missing = yield* storage.get("k");
      return [found, missing] as const;
    }).pipe(Effect.provide(memory));
    const [found, missing] = await Effect.runPromise(program);
    expect(Option.getOrNull(found)).toBe("v");
    expect(Option.isNone(missing)).toBe(true);
  });

  test("adapter descriptors are frozen copies", () => {
    const adapters = ["a"];
    const descriptor = defineAdapterPackage({ kind: "storage", package: "x", adapters });
    adapters.push("b");
    expect(descriptor.adapters).toEqual(["a"]);
    expect(Object.isFrozen(descriptor)).toBe(true);
  });
});
