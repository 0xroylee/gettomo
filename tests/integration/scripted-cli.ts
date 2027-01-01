import { testDir } from "../support/tmp.ts";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export const scriptedCli = (
  bin: string,
  scenario: Record<string, unknown>,
  defaults: Record<string, string> = {},
) => {
  const dir = testDir("friends-e2e-");
  const home = join(dir, "home");
  const scenarioPath = join(dir, "scenario.json");
  const setScenario = (value: Record<string, unknown>) =>
    writeFileSync(scenarioPath, JSON.stringify(value));
  setScenario(scenario);
  const env = (extra: Record<string, string>) => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: "scripted",
    GETTOMO_SCRIPTED_SCENARIO: scenarioPath,
    ...defaults,
    ...extra,
  });
  const run = (args: ReadonlyArray<string>, extra: Record<string, string> = {}): Run => {
    const result = spawnSync(bin, args, {
      cwd: dir,
      env: env(extra),
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const json = <T = unknown>(args: ReadonlyArray<string>, expected = 0): T => {
    const result = run([...args, "--json"]);
    if (result.status !== expected) {
      throw new Error(
        `gettomo ${args.join(" ")} exited ${result.status}:\n${result.stdout}${result.stderr}`,
      );
    }
    return JSON.parse(result.stdout) as T;
  };
  return { dir, home, scenarioPath, setScenario, run, json, env };
};

export const assignmentPlan = (assignments: unknown[]) =>
  "Plan\n```friends-assignments\n" + JSON.stringify({ synthesize: true, assignments }) + "\n```";
