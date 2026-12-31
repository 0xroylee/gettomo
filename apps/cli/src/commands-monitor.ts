import { Effect } from "effect";
import {
  createMonitor,
  monitorCreator,
  monitorRecipe,
  MonitorStore,
  HostEnv,
  type MonitorEntry,
} from "@gettomo/core";
import { coordinator } from "@gettomo/daemon";
import { UsageError } from "./args.ts";
import { executor, type Command } from "./cli-context.ts";
import { sanitizeTerminalText } from "./theme.ts";

function format(m: MonitorEntry) {
  if (!("state" in m)) return `#m${m.id} • ${m.problem}\n`;
  return `#m${m.id} ${m.title} • ${m.state} • ${m.recipe}\nLast check ${m.lastCheckedAt ?? "pending"} • deadline ${m.deadline}${m.endedAt ? " • ended " + m.endedAt : ""}\n${m.lastText === null ? "" : sanitizeTerminalText(m.lastText) + "\n"}`;
}
function integer(value: string | undefined, label: string) {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
    throw new UsageError(label + " must be a positive integer");
  return Number(value);
}
const flags = ["title", "interval", "lifetime", "task", "request-id"];
export const monitorCommand: Command = {
  help: "monitor",
  flags: { values: flags },
  run: (parsed, _io, exec, reset) => {
    const [action, name, first, ...rest] = parsed.positionals;
    const values = parsed.values;
    if (action !== "add" && flags.some((f) => values.has(f)))
      throw new UsageError("Monitor options apply to add only");
    if (action === "list" && !name)
      return exec(MonitorStore.use((s) => s.list())).pipe(
        Effect.map((data) => ({ data, text: data.map(format).join("") || "No monitors.\n" })),
      );
    if ((action === "show" || action === "stop") && first === undefined) {
      const id = integer(name?.replace(/^#?m/, ""), "Monitor ID");
      return exec(
        Effect.gen(function* () {
          const store = yield* MonitorStore;
          const data =
            action === "show"
              ? yield* store.get(id)
              : yield* store.stop(id, (yield* HostEnv).now());
          return { data, text: format(data) };
        }),
      );
    }
    if (action !== "add" || !name)
      throw new UsageError("Run gettomo monitor --help for recipes and actions");
    let args: unknown;
    if (name === monitorRecipe.script) args = { name: first, args: rest };
    else {
      const key =
        name === monitorRecipe.run
          ? "run"
          : name === monitorRecipe.prChecks
            ? "pr"
            : name === monitorRecipe.deployment
              ? "deployment"
              : undefined;
      if (!key) throw new UsageError("Unknown monitor recipe");
      if (rest.length !== 1) throw new UsageError("Expected repo and a positive integer ID");
      args = { repo: first, [key]: integer(rest[0], key) };
    }
    const program = createMonitor({
      recipe: name,
      args,
      creator: monitorCreator.cli,
      ...(values.has("title") ? { title: values.get("title")! } : {}),
      ...(values.has("interval") ? { interval: integer(values.get("interval"), "interval") } : {}),
      ...(values.has("lifetime") ? { lifetime: integer(values.get("lifetime"), "lifetime") } : {}),
      ...(values.has("task") ? { task: integer(values.get("task"), "task") } : {}),
      ...(values.has("request-id") ? { requestId: values.get("request-id")! } : {}),
    });
    return Effect.gen(function* () {
      const m = yield* exec(program);
      const status = yield* coordinator({ args: ["status"], reset }, executor(exec)).pipe(
        Effect.catch(() => Effect.succeed({ running: null })),
      );
      const message =
        status.running === false
          ? "Monitor starts when gettomo bridge runs. Use gettomo bridge start.\n"
          : status.running === null
            ? "Check gettomo bridge status.\n"
            : "";
      return { data: { ...m, bridgeRunning: status.running }, text: format(m) + message };
    });
  },
};
