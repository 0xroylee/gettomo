import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FriendsError } from "@gettomo/core";
import { Effect } from "effect";
import {
  descriptor,
  makePaseoRuntime,
  makeScriptedRuntime,
  probeTerminalHost,
} from "../src/index.ts";

const run = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(effect);
const flip = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(Effect.flip(effect));

test("exports a runtime adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("runtime");
  expect(descriptor.package).toBe("@gettomo/runtimes");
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
