import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FriendsError } from "@uragentfriends/core";
import { Effect } from "effect";
import { descriptor, makePaseoRuntime, makeScriptedRuntime } from "../src/index.ts";

const run = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(effect);
const flip = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(Effect.flip(effect));

test("exports a runtime adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("runtime");
  expect(descriptor.package).toBe("@uragentfriends/runtimes");
  expect(descriptor.adapters).toEqual(["paseo", "orca", "herdr", "rex", "scripted"]);
});

describe("paseo runtime", () => {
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
