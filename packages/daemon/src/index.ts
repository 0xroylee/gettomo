import { spawn } from "node:child_process";
import { Effect } from "effect";
import { gettomoEnv } from "@gettomo/platform";
import {
  AgentRuntime,
  retiredRuntime,
  orcaRemoved,
  FriendRegistry,
  FriendsError,
  HostEnv,
  type MonitorTiming,
} from "@gettomo/core";
import { runCoordinator, type Execute, type StartChannels } from "./coordinator.ts";
import { canonicalCwd, openState, validCwd, type BridgeStatus, type State } from "./state.ts";

export interface CommandOptions {
  startChannels?: StartChannels;
  args: readonly string[];
  interval?: string | undefined;
  entry?: string | undefined;
  runtime?: string | undefined;
  url?: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  reset: () => Promise<void>;
}

const invalid = (message: string): never => {
  throw new FriendsError({ code: "usage", message });
};
const conflict = (message: string): never => {
  throw new FriendsError({ code: "conflict", message });
};
const stopPending = "Stop is pending. The GetTomo daemon is finishing its current operation.";

async function requestStop(state: State, instance: string) {
  const deadline = Date.now() + 12_000;
  let requested = false;
  const capBusyTimeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    state.db.run("PRAGMA busy_timeout=" + Math.min(250, remaining));
    return true;
  };
  try {
    while (Date.now() < deadline) {
      try {
        if (!requested) {
          if (!capBusyTimeout()) break;
          state.db.run("UPDATE control SET stopped=1 WHERE instance=?", [instance]);
          requested = true;
        }
        if (!capBusyTimeout()) break;
        const latest = state.statusSnapshot();
        if (Date.now() >= deadline) break;
        if (latest.instance !== instance || !latest.status.running) return latest;
      } catch (error) {
        if (!(error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await Bun.sleep(Math.min(100, remaining));
    }
    return conflict(stopPending);
  } finally {
    state.db.run("PRAGMA busy_timeout=3000");
  }
}

function monitorTiming(env: CommandOptions["env"], runtime: string): MonitorTiming {
  const timing: MonitorTiming = {};
  if (env && runtime === "scripted") {
    for (const [field, key] of [
      ["intervalMs", "INTERVAL"],
      ["timeoutMs", "TIMEOUT"],
      ["lifetimeMs", "LIFETIME"],
    ] as const) {
      const value = Number(env["GETTOMO_TEST_MONITOR_" + key + "_MS"]);
      if (Number.isSafeInteger(value) && value > 0) timing[field] = value;
    }
  }
  return timing;
}

async function command(options: CommandOptions, execute: Execute): Promise<BridgeStatus> {
  const [op, ...extra] = options.args;
  if (op !== "status" && op !== "start" && op !== "stop" && op !== "run")
    return invalid("Run gettomo bridge --help for available actions");
  if (
    (op === "start" || op === "run") &&
    (options.runtime ?? gettomoEnv(options.env ?? process.env, "RUNTIME")) === retiredRuntime.orca
  )
    invalid(orcaRemoved);
  if (extra.length) invalid("Unexpected arguments for " + op);
  if (options.interval !== undefined && op !== "start" && op !== "run")
    invalid("Option does not apply to " + op);
  const interval = Number(options.interval ?? 15);
  if (!Number.isInteger(interval) || interval < 1 || interval > 3600)
    invalid("--interval must be 1 to 3600 seconds");
  const home = (await execute(FriendRegistry.use(Effect.succeed))).home;
  const state = openState(home);
  try {
    switch (op) {
      case "status":
        return state.status();
      case "run": {
        await runCoordinator(
          home,
          state,
          execute,
          options.reset,
          interval * 1000,
          options.startChannels,
          monitorTiming(options.env, (await execute(AgentRuntime.use(Effect.succeed))).name),
        );
        return state.status();
      }
      case "start": {
        const cwd = canonicalCwd((await execute(HostEnv.use(Effect.succeed))).cwd);
        if (!validCwd(cwd))
          return invalid("Choose a project directory without control characters.");
        const { status: current, instance } = state.statusSnapshot();
        if (current.running && (current.cwd === null || current.cwd === cwd)) return current;
        if (!options.entry) return invalid("Start the daemon through the gettomo executable.");
        const switchedFrom = current.running ? current.cwd : null;
        if (switchedFrom && instance) {
          const { status: latest } = await requestStop(state, instance);
          if (latest.running) {
            if (latest.cwd === cwd) return { ...latest, switchedFrom };
            return conflict(
              "Another GetTomo daemon started in " + (latest.cwd ?? "another directory") + ".",
            );
          }
        }
        const child = spawn(
          process.execPath,
          [options.entry, "daemon", "run", "--interval", String(interval)],
          {
            detached: true,
            stdio: "ignore",
            cwd,
            env: {
              ...(options.env ?? process.env),
              GETTOMO_HOME: home,
              ...(options.runtime ? { GETTOMO_RUNTIME: options.runtime } : {}),
              ...(options.url ? { GETTOMO_PASEO_URL: options.url } : {}),
            },
          },
        );
        let failed = false;
        child.on("error", () => {
          failed = true;
        });
        child.unref();
        for (let attempt = 0; attempt < 80; attempt++) {
          await Bun.sleep(75);
          const info = state.status();
          if (info.running) {
            if (info.cwd !== null && info.cwd !== cwd)
              return conflict("Another GetTomo daemon started in " + info.cwd + ".");
            return switchedFrom ? { ...info, switchedFrom } : info;
          }
          if (failed || child.exitCode !== null) break;
        }
        return conflict(
          "Daemon did not start. Run gettomo bridge run in the foreground to diagnose.",
        );
      }
      case "stop": {
        const current = state.statusSnapshot();
        if (!current.instance || !current.status.running) return current.status;
        return (await requestStop(state, current.instance)).status;
      }
    }
  } finally {
    state.close();
  }
}

export const coordinator = (options: CommandOptions, execute: Execute) =>
  Effect.tryPromise({
    try: () => command(options, execute),
    catch: (error) =>
      error instanceof FriendsError
        ? error
        : new FriendsError({
            code: "blocked",
            message:
              "Cannot use daemon state. Check permissions and inspect coordinator.db before retrying. " +
              (error instanceof Error ? error.message : ""),
          }),
  });

export { canonicalCwd } from "./state.ts";
export type { BridgeStatus } from "./state.ts";
export type { Execute } from "./coordinator.ts";
export { makeCheckRunner } from "./check-runner.ts";
