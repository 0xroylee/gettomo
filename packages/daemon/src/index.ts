import { spawn } from "node:child_process";
import { Effect } from "effect";
import {
  AgentRuntime,
  FriendRegistry,
  FriendsError,
  HostEnv,
  Ledger,
  isGroupTarget,
  nameProblem,
  runtimeLabel,
} from "@gettomo/core";
import { runCoordinator, type Execute, type StartChannels } from "./coordinator.ts";
import { canonicalCwd, openState, validCwd, type State } from "./state.ts";

export interface CommandOptions {
  startChannels?: StartChannels;
  args: readonly string[];
  every?: string | undefined;
  after?: string | undefined;
  interval?: string | undefined;
  stallAfter?: string | undefined;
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
const stopPending = "Stop is pending. The coordinator is finishing its current operation.";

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

const idOf = (id: string | undefined) => {
  if (!id || !/^\d+$/u.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) < 1)
    invalid("Expected a positive task or job ID");
  return Number(id);
};

export function duration(value: string, minimum: number) {
  const match = /^(\d+)(s|m|h|d)$/u.exec(value);
  if (!match) return invalid("Use whole durations such as 30s, 10m, 2h or 1d");
  const size = Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]!] ?? 0);
  if (!Number.isSafeInteger(size) || size < minimum || size > 365 * 86400000)
    invalid("Duration must be at least " + minimum / 1000 + "s and at most 365d");
  return size;
}

async function command(options: CommandOptions, execute: Execute) {
  const [op, target, ...words] = options.args;
  if (
    !op ||
    ![
      "status",
      "start",
      "stop",
      "run",
      "events",
      "blockers",
      "digest",
      "watch",
      "jobs",
      "cancel",
      "follow",
      "schedule",
    ].includes(op)
  )
    return invalid("Run gettomo daemon --help for available actions");
  const submit = op === "schedule" || op === "follow";
  if (!submit && (words.length || (target !== undefined && op !== "watch" && op !== "cancel")))
    invalid("Unexpected arguments for " + op);
  if (
    (options.every !== undefined && op !== "schedule") ||
    (options.after !== undefined && !submit) ||
    ((options.interval !== undefined || options.stallAfter !== undefined) &&
      op !== "start" &&
      op !== "run")
  )
    invalid("Option does not apply to " + op);
  const stallAfter = options.stallAfter ?? "15m";
  const stallMs = duration(stallAfter, 1000);
  const interval = Number(options.interval ?? 15);
  if (!Number.isInteger(interval) || interval < 1 || interval > 3600)
    invalid("--interval must be 1 to 3600 seconds");
  const home = (await execute(FriendRegistry.use(Effect.succeed))).home;
  const state = openState(home);
  try {
    switch (op) {
      case "status":
        return state.status();
      case "blockers":
        return state.blockers();
      case "events":
        return state.events();
      case "digest":
        return {
          ...state.digest(),
          lastScan: state.control().checked,
          problem: state.control().problem,
          days: state.db.query("SELECT * FROM daily ORDER BY day DESC LIMIT 7").all(),
        };
      case "jobs":
        return state
          .jobs()
          .map(({ id, state: status, target: owner, source, period, due, lastTask, note }) => ({
            id,
            state: status,
            target: owner,
            source,
            period,
            due,
            lastTask,
            note,
          }));
      case "cancel": {
        const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
        return state.cancel(idOf(target), label);
      }
      case "watch": {
        if (target === "--all") return state.watch(null);
        if (!target?.startsWith("@"))
          return invalid("Use gettomo watch @group or gettomo watch --all");
        const name = target.slice(1);
        const problem = nameProblem("group", name);
        if (problem) return invalid(problem);
        await execute(FriendRegistry.use((reg) => reg.readGroup(name)));
        return state.watch(name);
      }
      case "run": {
        await runCoordinator(
          home,
          state,
          execute,
          options.reset,
          interval * 1000,
          stallMs,
          options.startChannels,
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
          [
            options.entry,
            "daemon",
            "run",
            "--interval",
            String(interval),
            "--stall-after",
            stallAfter,
          ],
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
          "Daemon did not start. Run gettomo daemon run in the foreground to diagnose.",
        );
      }
      case "stop": {
        const current = state.statusSnapshot();
        if (!current.instance || !current.status.running) return current.status;
        return (await requestStop(state, current.instance)).status;
      }
      default: {
        const prompt = words.join(" ").trim();
        if (!target || !prompt) return invalid("Specify a target and a prompt.");
        const period = op === "schedule" ? duration(options.every ?? "", 60000) : null;
        const delay = options.after === undefined ? (period ?? 0) : duration(options.after, 0);
        const source = op === "follow" ? idOf(target) : null;
        const ledger = await execute(Ledger.use(Effect.succeed));
        const task = source === null ? null : await execute(ledger.getTask(source));
        if (task) {
          await execute(ledger.conversation(task.id));
          if (
            isGroupTarget(task.target) ||
            !["running", "needs-attention", "completed"].includes(task.status)
          )
            return conflict(
              "Select a delivered individual task. Resolve group decisions and uncertain deliveries in the CLI first.",
            );
        }
        const friend = task?.friend ?? target;
        const problem = nameProblem("friend", friend);
        if (problem) return invalid(problem);
        await execute(FriendRegistry.use((reg) => reg.readFriend(friend)));
        const host = await execute(AgentRuntime.use((runtime) => runtime.host()));
        if (task && task.host !== host) return conflict("Connect to the task's original host.");
        const { cwd } = await execute(HostEnv.use(Effect.succeed));
        return state.enqueue({
          target: friend,
          host,
          cwd,
          prompt,
          agent: task?.agentId ?? null,
          source,
          period,
          due: Date.now() + delay,
        });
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
              "Cannot use coordinator state. Check permissions and inspect coordinator.db before retrying. " +
              (error instanceof Error ? error.message : ""),
          }),
  });

export { canonicalCwd } from "./state.ts";
export type { Execute } from "./coordinator.ts";
