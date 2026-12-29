import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { openStore } from "@gettomo/channels";
import { chatCommands, FriendsError } from "@gettomo/core";
import { PRIVATE_DIR_MODE, writePrivateFileAtomic } from "@gettomo/platform";
import { Effect } from "effect";
import { dataHome, type Command } from "./cli-context.ts";
import { networks, type Network } from "./onboarding/channel-setup.ts";

const factory = "vercel-factory";
const official = {
  [factory]: { version: "0.1.0", command: "factory", channels: [] },
  "team-manager": { version: "0.1.0", command: "today", channels: networks },
  "github-review": { version: "0.1.0", command: "prs", channels: ["slack"] },
} as const;
type Name = keyof typeof official;
export const pluginNames = Object.keys(official) as Name[];
const action = {
  run: "run",
  list: "list",
  install: "install",
  enable: "enable",
  disable: "disable",
  uninstall: "uninstall",
} as const;
export const protocol = 1;
export type Installation = {
  name: Name;
  version: string;
  command: string;
  enabled: boolean;
  bindings: Partial<Record<Network, string>>;
  generation: string;
  digest: string;
};
export const pluginDir = (home: string, name: Name) => join(home, "plugins", name);
const invalid = (message: string): never => {
  throw new FriendsError({ code: "invalid", message });
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export function installed(home: string, name: Name): Installation | undefined {
  const file = join(pluginDir(home, name), "installed.json");
  if (!existsSync(file)) return;
  const entry: Installation = JSON.parse(readFileSync(file, "utf8"));
  if (
    entry?.name !== name ||
    entry.version !== official[name].version ||
    entry.command !== official[name].command ||
    !entry.bindings ||
    typeof entry.enabled !== "boolean" ||
    typeof entry.generation !== "string" ||
    !/^[a-f0-9]{64}$/.test(entry.digest) ||
    !validCommand(entry.command)
  )
    invalid("Invalid plugin record.");
  return entry;
}
const validCommand = (command: unknown) =>
  typeof command === "string" &&
  /^[a-z][a-z0-9-]{0,31}$/.test(command) &&
  ![
    "activity",
    "inbox",
    "help",
    "tasks",
    "team",
    "bind",
    "unbind",
    "channels",
    "whats-going-on",
    "daily-review",
  ].includes(command);
export function workerPath(dir: string, entry: Installation) {
  const path = join(dir, "worker.js");
  if (!lstatSync(path).isFile() || hash(readFileSync(path, "utf8")) !== entry.digest)
    invalid("Plugin file changed. Reinstall the plugin.");
  return path;
}
function install(dir: string, name: Name, local: string | undefined) {
  mkdirSync(join(dir, "data"), { recursive: true, mode: PRIVATE_DIR_MODE });
  const temp = mkdtempSync(join(dir, "install-"));
  try {
    const pkg = "@gettomo/plugin-" + name;
    const { version, command } = official[name];
    if (!local)
      execFileSync(
        "npm",
        [
          "install",
          "--prefix",
          temp,
          "--no-save",
          "--no-package-lock",
          "--ignore-scripts",
          "--no-fund",
          "--no-audit",
          pkg + "@" + version,
        ],
        { cwd: temp, stdio: "pipe", timeout: 60000 },
      );
    const source = local ?? join(temp, "node_modules", pkg);
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const plugin = manifest.gettomoPlugin;
    if (
      manifest.name !== pkg ||
      manifest.version !== version ||
      plugin?.api !== protocol ||
      plugin.command !== command ||
      !validCommand(plugin.command)
    )
      invalid("Incompatible plugin package, version or interface.");
    const code = readFileSync(join(source, "worker.js"), "utf8");
    if (!code.trim()) invalid("Empty plugin entry point.");
    writePrivateFileAtomic(join(dir, "worker.js"), code);
    return {
      name,
      version,
      command: String(plugin.command),
      bindings: {},
      enabled: false,
      generation: randomUUID(),
      digest: hash(code),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
function bind(home: string, selected: string[]) {
  const bindings: Installation["bindings"] = {};
  if (!selected.length) invalid("Choose paired owner DMs with --channels slack,telegram,discord.");
  for (const id of selected) {
    const network =
      networks.find((n) => n === id) ??
      invalid("Unknown channel. Choose slack, telegram or discord.");
    const store = openStore(home, network, true);
    try {
      const current = store.current();
      if (!current || store.damagedPairing())
        return invalid("Pair " + network + " before enabling the plugin.");
      bindings[network] = current.id;
    } finally {
      store.close();
    }
  }
  return bindings;
}
function summary({ name, version, enabled, bindings }: Installation) {
  return { name, version, enabled, channels: Object.keys(bindings) };
}
export const pluginCommand: Command = {
  help: "plugin",
  flags: { values: ["from", "channels", "channel", "resume", "approve"], booleans: ["once"] },
  run: (parsed, io, exec) =>
    Effect.flatMap(
      parsed.positionals[0] === action.enable ? exec(chatCommands) : Effect.succeed([]),
      (commands) =>
        Effect.try({
          try: () => {
            const home = dataHome(parsed, io);
            const [verb, raw, ...rest] = parsed.positionals;
            const from = parsed.values.get("from");
            const channels = parsed.values.get("channels");
            if (
              rest.length ||
              (verb !== action.run &&
                (parsed.booleans.has("once") ||
                  ["channel", "resume", "approve"].some((k) => parsed.values.has(k)))) ||
              (from !== undefined && verb !== action.install) ||
              (channels !== undefined && verb !== action.enable)
            )
              invalid("Check gettomo plugin --help.");
            if (verb === action.list && !raw) {
              const data = pluginNames.flatMap((n) => {
                const entry = installed(home, n);
                return entry ? [summary(entry)] : [];
              });
              return {
                data,
                text:
                  data
                    .map(
                      (x) =>
                        x.name +
                        " " +
                        x.version +
                        " " +
                        (x.enabled ? "enabled" : "disabled") +
                        "\n",
                    )
                    .join("") || "No plugins installed.\n",
              };
            }
            const name =
              pluginNames.find((n) => n === raw) ??
              invalid("Choose an official plugin: " + pluginNames.join(", "));
            const dir = pluginDir(home, name);
            const file = join(dir, "installed.json");
            const current = installed(home, name);
            if (verb === action.run) {
              if (name !== factory || !current || !io.entry)
                return invalid("Install the standalone vercel-factory plugin first.");
              const input = {
                cli: io.entry,
                home,
                runtime: parsed.values.get("runtime"),
                channel: parsed.values.get("channel"),
                once: parsed.booleans.has("once"),
                resume: parsed.values.get("resume"),
                approve: parsed.values.get("approve"),
              };
              const result = Bun.spawnSync([process.execPath, workerPath(dir, current)], {
                env: { ...io.env, GETTOMO_HOME: home },
                cwd: io.cwd,
                stdin: Buffer.from(JSON.stringify(input)),
                stdout: "pipe",
                stderr: "pipe",
              });
              if (result.exitCode !== 0)
                throw new FriendsError({
                  code: "failed",
                  message:
                    result.stderr.toString().trim() ||
                    "Plugin stopped. Inspect the task before retrying.",
                });
              const data = JSON.parse(result.stdout.toString());
              return { data, text: String(data.message ?? data.status) + "\n" };
            }
            if (name === factory && (verb === action.enable || verb === action.disable))
              return invalid("Run this plugin directly with gettomo plugin run vercel-factory.");
            let entry: Installation;
            if (verb === action.install) {
              if (current) invalid("Already installed. Uninstall before replacing the package.");
              // The source checkout can use its own built package before publication.
              const checkout = io.entry?.match(
                /^(.*)\/apps\/cli\/(?:src\/main\.ts|dist\/gettomo\.js)$/,
              )?.[1];
              const local = checkout ? join(checkout, "plugins", name, "dist") : undefined;
              const source =
                from !== undefined
                  ? resolve(io.cwd, from)
                  : local && existsSync(join(local, "worker.js"))
                    ? local
                    : undefined;
              entry = install(dir, name, source);
            } else {
              if (!current) return invalid("Plugin is not installed.");
              if (verb === action.uninstall) {
                rmSync(file);
                rmSync(join(dir, "worker.js"), { force: true });
                return {
                  data: { name, removed: true },
                  text: "Removed " + name + ". Saved data retained.\n",
                };
              }
              if (verb !== action.enable && verb !== action.disable)
                invalid("Check gettomo plugin --help.");
              entry = { ...current, generation: randomUUID(), enabled: verb === action.enable };
              if (entry.enabled) {
                if (commands.some((c) => c.name === entry.command))
                  invalid(
                    "A chat command already uses /tomo " +
                      entry.command +
                      ". Rename it before enabling this plugin.",
                  );
                workerPath(dir, entry);
                entry.bindings = bind(home, channels?.split(",") ?? Object.keys(entry.bindings));
                const supported: readonly string[] = official[name].channels;
                if (Object.keys(entry.bindings).some((n) => !supported.includes(n)))
                  invalid(name + " supports " + supported.join(", ") + ".");
              }
            }
            writePrivateFileAtomic(file, JSON.stringify(entry));
            return {
              data: summary(entry),
              text:
                name +
                " " +
                entry.version +
                (name === factory
                  ? " installed. Use gettomo plugin run vercel-factory.\n"
                  : entry.enabled
                    ? " enabled. Keep the chat bridge running.\n"
                    : " disabled. Enable with gettomo plugin enable " +
                      name +
                      " --channels slack\n"),
            };
          },
          catch: (e) =>
            e instanceof FriendsError
              ? e
              : new FriendsError({
                  code: "storage",
                  message:
                    "Cannot manage plugin. Check the package source, npm access and GetTomo home.",
                }),
        }),
    ),
};
