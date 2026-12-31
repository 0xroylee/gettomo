import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import {
  FriendsError,
  monitorArguments,
  monitorRecipe,
  monitorLimits,
  parseMonitorResult,
  validateMonitorCheck,
  type MonitorCheck,
  type CheckRunner,
  type CheckResult,
} from "@gettomo/core";
import { boundedProcess, findExecutable, type Environment } from "@gettomo/platform";

function scriptPath(home: string, name: string) {
  try {
    const root = join(realpathSync(home), "monitors");
    const file = join(root, name);
    if (
      !lstatSync(root).isDirectory() ||
      !lstatSync(file).isFile() ||
      dirname(realpathSync(file)) !== root
    )
      throw Error();
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    throw new FriendsError({
      code: "invalid",
      message:
        "Install a regular executable file directly in the monitors directory (no symlinks).",
    });
  }
}
function checkEnvironment(source: Environment, github: boolean) {
  const env: Record<string, string> = {};
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    ...(github ? ["GH_CONFIG_DIR", "XDG_CONFIG_HOME", "GH_TOKEN", "GITHUB_TOKEN"] : []),
  ]) {
    const value = source[key];
    if (value) env[key] = value;
  }
  if (github)
    Object.assign(env, {
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    });
  return env;
}
export function makeCheckRunner(
  home: string,
  source: Environment,
): (typeof CheckRunner)["Service"] {
  const controller = new AbortController();
  const prepare = (input: MonitorCheck) => {
    const check = validateMonitorCheck(input.recipe, input.args);
    return {
      check,
      file:
        check.recipe === monitorRecipe.script
          ? scriptPath(home, check.args.name)
          : findExecutable(source, "gh"),
    };
  };
  async function run(input: MonitorCheck, timeoutMs: number): Promise<CheckResult | null> {
    try {
      const { file, check } = prepare(input);
      if (!file) return { error: "Install gh on the bridge PATH and run gh auth login" };
      const github = check.recipe !== monitorRecipe.script;
      const { error, code, stdout, stderr } = await boundedProcess(file, monitorArguments(check), {
        timeoutMs,
        maxBytes: monitorLimits.bytes,
        signal: controller.signal,
        env: checkEnvironment(source, github),
      });
      if (controller.signal.aborted) return null;
      if (error) return { error };
      return parseMonitorResult(check.recipe, stdout, code, stderr);
    } catch (e) {
      return { error: e instanceof FriendsError ? e.message : "Could not launch check" };
    }
  }
  return {
    validate: (input) =>
      Effect.try({
        try: () => {
          prepare(input);
        },
        catch: (e) =>
          e instanceof FriendsError
            ? e
            : new FriendsError({ code: "invalid", message: "Invalid monitor check" }),
      }),
    run: (check, timeout) => Effect.promise(() => run(check, timeout)),
    cancelAll: () => controller.abort(),
  };
}
