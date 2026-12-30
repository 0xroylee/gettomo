import { expect, expectTypeOf, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  avatarChoice,
  type Briefing,
  type FriendPreset,
  isPresetId,
  presetIds,
  runtimeNames,
  sessionRuntime,
  status as coreStatus,
  type TaskStatus,
} from "../../packages/core/src/index.ts";
import {
  avatar,
  type GetTomoOptions,
  default as GetTomo,
  preset,
  type RunSummary,
  runtime,
  status,
  type TomoBriefing,
  type TomoPreset,
  type TomoTaskStatus,
} from "../../packages/sdk/src/index.ts";
import { sandbox } from "./cli-sandbox.ts";

test("SDK choices match the core runtime, roster and task contracts", () => {
  const runtimes = Object.values(runtime);
  expect(new Set(runtimes)).toEqual(new Set([...runtimeNames, runtime.scripted]));
  for (const value of runtimes) expect(sessionRuntime(value)).toBe(value);
  expect(Object.values(preset).filter(isPresetId)).toEqual([...presetIds]);
  expect(isPresetId(preset.custom)).toBe(false);
  expect(avatar).toEqual(avatarChoice);
  expect(status).toEqual(coreStatus);
  expectTypeOf<TomoTaskStatus>().toEqualTypeOf<TaskStatus>();
  expectTypeOf<TomoPreset>().toEqualTypeOf<FriendPreset>();
  expectTypeOf<Briefing>().toExtend<TomoBriefing>();
  expectTypeOf<GetTomo["runs"]["list"]>().returns.toEqualTypeOf<Promise<readonly RunSummary[]>>();
});

test("SDK accepts the named runtime and rejects invalid external runtime values", async () => {
  const host = "sdk-choices-host";
  const sb = sandbox({ host });
  const options = {
    cwd: sb.dir,
    command: [process.execPath, join(import.meta.dir, "../../apps/cli/src/main.ts")],
    env: sb.env({}),
    runtime: runtime.scripted,
  } satisfies GetTomoOptions;

  try {
    const client = new GetTomo({ ...options, hostId: host });
    expect((await client.models.list()).length).toBeGreaterThan(0);
    for (const value of ["unknown-runtime", runtime.paseo.toUpperCase(), null]) {
      expect(() => new GetTomo({ ...options, runtime: value } as GetTomoOptions)).toThrow(
        "Unsupported runtime selection.",
      );
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});
