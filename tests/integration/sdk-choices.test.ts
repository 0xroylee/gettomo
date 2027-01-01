import { removeTestDir } from "../support/tmp.ts";
import { expect, expectTypeOf, test } from "bun:test";
import { join } from "node:path";
import {
  avatarChoice,
  type Briefing,
  type FriendPreset,
  isPresetId,
  presetIds,
  runtimeNames,
  retiredRuntime,
  orcaRemoved,
  isStoredRuntimeName,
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
  expect(isStoredRuntimeName(retiredRuntime.orca)).toBe(true);
  expect(sessionRuntime(retiredRuntime.orca)).toBeNull();
  expect(runtimes).not.toContain(retiredRuntime.orca);
  expect(Object.values(preset).filter(isPresetId)).toEqual([...presetIds]);
  expect(isPresetId(preset.custom)).toBe(false);
  expect(avatar).toEqual(avatarChoice);
  expect(status).toEqual(coreStatus);
  expectTypeOf<TomoTaskStatus>().toEqualTypeOf<TaskStatus>();
  expectTypeOf<TomoPreset>().toEqualTypeOf<FriendPreset>();
  expectTypeOf<Briefing>().toExtend<TomoBriefing>();
  expectTypeOf<GetTomo["runs"]["list"]>().returns.toEqualTypeOf<Promise<readonly RunSummary[]>>();
});

test("legacy JavaScript runtime.orca cannot silently select an inherited runtime", () => {
  const env = { GETTOMO_RUNTIME: runtime.scripted };
  const legacyClient = () => {
    // @ts-expect-error Orca is absent from active choices, but existing JavaScript still reads it.
    return new GetTomo({ cwd: import.meta.dir, env, runtime: runtime.orca });
  };
  expect(legacyClient).toThrow(orcaRemoved);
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
    expect(
      () => new GetTomo({ ...options, runtime: retiredRuntime.orca } as unknown as GetTomoOptions),
    ).toThrow(orcaRemoved);
    for (const value of ["unknown-runtime", runtime.paseo.toUpperCase(), null]) {
      expect(() => new GetTomo({ ...options, runtime: value } as GetTomoOptions)).toThrow(
        "Unsupported runtime selection.",
      );
    }
  } finally {
    removeTestDir(sb.dir);
  }
});
