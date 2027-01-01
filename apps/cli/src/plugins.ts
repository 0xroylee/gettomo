import {
  discordOptIn,
  experimentalEnabled,
  experimental,
  experimentalMessage,
} from "./experimental.ts";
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
import { setupPlugin } from "./onboarding/plugin-setup.ts";
import { official } from "./official-plugins.ts";

type Name = keyof typeof official;
export const pluginNames = Object.keys(official) as Name[];
export const action = {
  run: "run",
  setup: "setup",
  list: "list",
  install: "install",
  enable: "enable",
  disable: "disable",
  uninstall: "uninstall",
} as const;
export const protocol = 1;
const standaloneApi = 1;
const standalone = (name: Name) => official[name].channels.length === 0;
const compatible = (name: Name, version: unknown, includeLegacy = false) => {
  const spec = official[name];
  return (
    typeof version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
    (Bun.semver.satisfies(version, spec.version) ||
      (includeLegacy && "legacy" in spec && Bun.semver.satisfies(version, spec.legacy)))
  );
};

export type Installation = {
  standaloneApi?: number;
  setup?: boolean;
  progress?: boolean;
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
    !compatible(name, entry.version, true) ||
    (entry.standaloneApi !== undefined &&
      (!standalone(name) || entry.standaloneApi !== standaloneApi)) ||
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
const workerFile = (dir: string, entry: Installation) =>
  join(dir, entry.standaloneApi ? entry.digest + ".js" : "worker.js");

export function workerPath(dir: string, entry: Installation) {
  const { name, version } = entry;
  if (!compatible(name, version)) {
    const remove = standalone(name) ? "" : `gettomo plugin uninstall ${name}, then `;
    invalid(`${name} ${version} is outdated. Run ${remove}gettomo plugin install ${name}.`);
  }
  const path = workerFile(dir, entry);
  if (!lstatSync(path).isFile() || hash(readFileSync(path, "utf8")) !== entry.digest)
    invalid("Plugin file changed. Reinstall the plugin.");
  return path;
}
function install(
  dir: string,
  name: Name,
  local: string | undefined,
  current: Installation | undefined,
  allowDowngrade: boolean,
) {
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
    const range = plugin?.standalone;
    if (
      manifest.name !== pkg ||
      !compatible(name, manifest.version) ||
      (standalone(name) &&
        !(
          Number.isSafeInteger(range?.min) &&
          Number.isSafeInteger(range.max) &&
          range.min >= 1 &&
          range.min <= standaloneApi &&
          standaloneApi <= range.max
        )) ||
      plugin?.api !== protocol ||
      plugin.command !== command ||
      !validCommand(plugin.command)
    )
      invalid("Incompatible plugin package, version or interface.");
    if (!allowDowngrade && current && Bun.semver.order(manifest.version, current.version) < 0)
      invalid(`Cannot downgrade ${name} from ${current.version} to ${manifest.version}.`);
    const code = readFileSync(join(source, "worker.js"), "utf8");
    if (!code.trim()) invalid("Empty plugin entry point.");
    const entry: Installation = {
      name,
      version: manifest.version,
      ...(standalone(name) ? { standaloneApi } : {}),
      ...(range?.setup === true ? { setup: true } : {}),
      ...(range?.progress === true ? { progress: true } : {}),
      command: String(plugin.command),
      bindings: {},
      enabled: false,
      generation: randomUUID(),
      digest: hash(code),
    };
    // The atomic record replacement is the commit point. The prior worker stays
    // runnable until then, even if the new package cannot be saved.
    const path = workerFile(dir, entry);
    const prior = current && workerFile(dir, current);
    writePrivateFileAtomic(path, code);
    try {
      writePrivateFileAtomic(join(dir, "installed.json"), JSON.stringify(entry));
    } catch (error) {
      if (path !== prior) rmSync(path, { force: true });
      throw error;
    }
    if (prior && prior !== path) rmSync(prior, { force: true });
    return entry;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
function bind(home: string, selected: string[], discordEnabled: boolean) {
  const hint = discordEnabled ? "" : ` Discord requires ${discordOptIn}.`;
  const bindings: Installation["bindings"] = {};
  if (!selected.length) invalid(`Choose paired owner DMs with --channels slack,discord.${hint}`);
  for (const id of selected) {
    const network =
      networks.find((n) => n === id) ?? invalid(`Unknown channel. Choose slack or discord.${hint}`);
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
export function summary({ name, version, enabled, bindings }: Installation) {
  return {
    name,
    version,
    enabled,
    channels: Object.keys(bindings).filter((key) => networks.some((network) => network === key)),
  };
}
export const pluginCommand: Command = {
  help: "plugin",
  flags: { values: ["from", "channels"], forwardAfter: action.run },
  run: (parsed, io, exec) =>
    Effect.flatMap(
      parsed.positionals[0] === action.enable ? exec(chatCommands) : Effect.succeed([]),
      (commands) =>
        Effect.tryPromise({
          try: async () => {
            const home = dataHome(parsed, io);
            const [verb, raw, ...rest] = parsed.positionals;
            const from = parsed.values.get("from");
            const channels = parsed.values.get("channels");
            if (
              (rest.length && verb !== action.run) ||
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
                    .map(({ name, version, enabled }) => {
                      const status = standalone(name)
                        ? "standalone"
                        : enabled
                          ? "enabled"
                          : "disabled";
                      return `${name} ${version} ${status}\n`;
                    })
                    .join("") || "No plugins installed.\n",
              };
            }
            const name =
              pluginNames.find((n) => n === raw) ??
              invalid("Choose an official plugin: " + pluginNames.join(", "));
            const dir = pluginDir(home, name);
            const file = join(dir, "installed.json");
            const current = installed(home, name);
            if (verb === action.run || verb === action.setup) {
              if (!standalone(name))
                return invalid("Only standalone plugins support run or setup.");
              if (!current?.standaloneApi || !io.entry)
                return invalid(
                  "Install a compatible worker with gettomo plugin install " + name + ".",
                );
              const invoke = (request: object) => {
                const progress = verb === action.run && current.progress === true;
                const input = {
                  cli: io.entry,
                  home,
                  ...request,
                  ...(progress ? { progress: true } : {}),
                };
                const result = Bun.spawnSync([process.execPath, workerPath(dir, current)], {
                  env: { ...io.env, GETTOMO_HOME: home },
                  cwd: io.cwd,
                  // Stream optional progress directly to stderr. Keep final diagnostics separate.
                  stdio: [
                    Buffer.from(JSON.stringify(input)),
                    "pipe",
                    "pipe",
                    ...(progress ? [2] : []),
                  ],
                });
                if (result.exitCode !== 0)
                  throw new FriendsError({
                    code: result.exitCode === 2 ? "invalid" : "failed",
                    message:
                      result.stderr.toString().trim() ||
                      "Plugin stopped. Inspect the task before retrying.",
                  });
                return JSON.parse(result.stdout.toString());
              };
              if (verb === action.setup) {
                if (!current.setup)
                  return invalid("This plugin has no setup. Install an updated version.");
                return setupPlugin(parsed, io, home, invoke);
              }
              const data = invoke({ runtime: parsed.values.get("runtime"), args: rest });
              return { data, text: String(data.message ?? data.status) + "\n" };
            }
            if (standalone(name) && (verb === action.enable || verb === action.disable))
              return invalid("Run this plugin directly with gettomo plugin run " + name + ".");
            let entry: Installation;
            if (verb === action.install) {
              if (current && !standalone(name))
                invalid("Already installed. Uninstall before replacing the package.");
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
              entry = install(dir, name, source, current, from !== undefined);
            } else {
              if (!current) return invalid("Plugin is not installed.");
              if (verb === action.uninstall) {
                rmSync(file);
                rmSync(workerFile(dir, current), { force: true });
                return {
                  data: { name, removed: true },
                  text: "Removed " + name + ". Saved data retained.\n",
                };
              }
              if (verb !== action.enable && verb !== action.disable)
                invalid("Check gettomo plugin --help.");
              entry = { ...current, generation: randomUUID(), enabled: verb === action.enable };
              if (entry.enabled) {
                const discordEnabled = experimentalEnabled(io.env, experimental.discord);
                const keepDiscord = !discordEnabled && experimental.discord in current.bindings;
                const selected =
                  channels?.split(",") ??
                  summary(current).channels.filter(
                    (network) => !keepDiscord || network !== experimental.discord,
                  );
                if (keepDiscord && !selected.length)
                  throw new FriendsError({ code: "usage", message: experimentalMessage.discord });
                if (commands.some((c) => c.name === entry.command))
                  invalid(
                    "A chat command already uses /tomo " +
                      entry.command +
                      ". Rename it before enabling this plugin.",
                  );
                workerPath(dir, entry);
                entry.bindings = bind(home, selected, discordEnabled);
                const supported: readonly string[] = official[name].channels;
                if (Object.keys(entry.bindings).some((n) => !supported.includes(n)))
                  invalid(name + " supports " + supported.join(", ") + ".");
                // Carry inactive bindings unchanged without opening their stores.
                if (keepDiscord)
                  Object.assign(entry.bindings, { discord: current.bindings.discord });
                if ("telegram" in current.bindings)
                  Object.assign(entry.bindings, { telegram: current.bindings.telegram });
              }
              writePrivateFileAtomic(file, JSON.stringify(entry));
            }
            return {
              data: summary(entry),
              text:
                name +
                " " +
                entry.version +
                (standalone(name)
                  ? " installed. Use gettomo plugin run " + name + ".\n"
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
