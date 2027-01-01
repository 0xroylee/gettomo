import { configureWebhook } from "@gettomo/channels";
import { Effect } from "effect";
import {
  FriendsError,
  createMonitor,
  monitorCreator,
  parseMonitorCheck,
  MonitorStore,
  HostEnv,
  type MonitorEntry,
} from "@gettomo/core";
import { coordinator } from "@gettomo/daemon";
import { UsageError } from "./args.ts";
import { dataHome, executor, type Command } from "./cli-context.ts";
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
const notify = { set: "set", show: "show", clear: "clear" } as const;
const flags = ["title", "interval", "lifetime", "task", "request-id"];
export const monitorCommand: Command = {
  help: "monitor",
  flags: { values: flags, booleans: ["key-stdin"] },
  run: (parsed, io, exec, reset) => {
    const [action, name, ...args] = parsed.positionals;
    const values = parsed.values;
    if (action !== "add" && flags.some((f) => values.has(f)))
      throw new UsageError("Monitor options apply to add only");
    const stdin = parsed.booleans.has("key-stdin");
    if (stdin && (action !== "notify" || name !== notify.set))
      throw new UsageError("--key-stdin requires monitor notify set");
    if (action === "notify") {
      if (
        !(
          (name === notify.set && args.length === 1) ||
          ((name === notify.clear || name === notify.show) && !args.length)
        )
      )
        throw new UsageError("Run gettomo monitor --help for notify actions");
      const home = dataHome(parsed, io);
      return Effect.tryPromise({
        try: async () => {
          let key = null;
          if (stdin) {
            const chunks: Buffer[] = [];
            for await (const chunk of io.stdin ?? []) chunks.push(Buffer.from(chunk));
            key = Buffer.concat(chunks)
              .toString()
              .replace(/\r?\n$/, "");
          }
          const data = configureWebhook(
            home,
            name === notify.set ? { url: args[0]!, key } : name === notify.clear ? null : undefined,
          );
          const text =
            [
              `url: ${data.url ?? "none"}`,
              `key: ${data.key}`,
              ...data.deliveries.map((d) => `${d.id} ${d.state} ${d.time} ${d.detail}`),
            ].join("\n") + "\n";
          return { data, text };
        },
        catch: (e) =>
          e instanceof FriendsError
            ? e
            : new FriendsError({ code: "blocked", message: "Could not read webhook key." }),
      });
    }
    if (action === "list" && !name)
      return exec(MonitorStore.use((s) => s.list())).pipe(
        Effect.map((data) => ({ data, text: data.map(format).join("") || "No monitors.\n" })),
      );
    if ((action === "show" || action === "stop") && !args.length) {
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
    const program = createMonitor({
      ...parseMonitorCheck(name, args),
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
