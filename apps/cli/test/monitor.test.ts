import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MonitorStore, monitorRecipe, monitorState } from "@gettomo/core";
import { coordinator } from "@gettomo/daemon";
import { Effect } from "effect";
import { parseArgs } from "../src/args.ts";
import { executor, makeContext } from "../src/cli-context.ts";
import { run } from "../src/index.ts";

// A lock held before bridge startup blocks discovery too. Take it at the store port
// to force the narrower race between a successful list and the first pre-launch get.
test("a busy read after monitor discovery retries without spending the interval", async () => {
  const home = mkdtempSync(join(tmpdir(), "monitor-read-"));
  const env = {
    HOME: home,
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: "scripted",
    GETTOMO_SCRIPTED_SCENARIO: join(home, "scenario.json"),
  };
  const io = { env, cwd: home };
  writeFileSync(env.GETTOMO_SCRIPTED_SCENARIO, "{}");
  mkdirSync(join(home, "monitors"));
  writeFileSync(
    join(home, "monitors", "probe"),
    `#!${process.execPath}
console.log('{"state":"succeeded","text":"done"}')`,
    { mode: 0o700 },
  );
  const context = makeContext(parseArgs([], {}), io, undefined, false, false, true);
  try {
    const add = [
      "monitor",
      "add",
      monitorRecipe.script,
      "probe",
      "--interval",
      "3600",
      "--lifetime",
      "60",
    ];
    expect((await run(add, io)).exitCode).toBe(0);
    const actual = await Effect.runPromise(
      Effect.provide(MonitorStore.use(Effect.succeed), context.layer),
    );
    const lock = new Database(join(home, "monitors.db"));
    const attempts: number[] = [];
    const store: typeof MonitorStore.Service = {
      ...actual,
      get: (id) =>
        Effect.suspend(() => {
          attempts.push(Date.now());
          if (attempts.length > 1) return actual.get(id);
          lock.run("BEGIN EXCLUSIVE");
          return actual.get(id).pipe(Effect.ensuring(Effect.sync(() => lock.run("COMMIT"))));
        }),
    };
    const execute = executor((program) =>
      program.pipe(Effect.provideService(MonitorStore, store), Effect.provide(context.layer)),
    );
    const command = (op: string) =>
      execute(coordinator({ args: [op], reset: context.reset }, execute));
    const bridge = command("run");
    try {
      const end = Date.now() + 3000;
      while (Date.now() < end && (await execute(actual.get(1))).state === monitorState.watching)
        await Bun.sleep(50);
      expect((await execute(actual.get(1))).state).toBe(monitorState.succeeded);
      expect(attempts).toHaveLength(2);
      expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(950);
    } finally {
      await command("stop");
      await bridge;
      lock.close();
    }
  } finally {
    await context.close();
    rmSync(home, { recursive: true, force: true });
  }
});
