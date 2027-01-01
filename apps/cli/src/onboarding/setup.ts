import { experimentalEnabled, experimental } from "../experimental.ts";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readSetupTeam } from "./team-state.ts";
import { WINKFOLD_STYLE_OPTIONS, resolveWinkfoldAvatarUrl } from "@gettomo/channels";
import {
  AVATAR_STYLE_REQUIREMENT,
  retiredRuntime,
  orcaRemoved,
  Friends,
  FriendsError,
  isRuntimeName,
  isValidHerdrSession,
  normalizeAvatarStyle,
  PASEO_URL_REQUIREMENT,
  Notes,
  Runs,
  nameProblem,
  presets,
  runtimeLabel,
  runtimeName,
  runtimeNames,
  type AvatarStyle,
  type HomeConfig,
  type RuntimeName,
} from "@gettomo/core";
import {
  DEFAULT_PASEO_URL,
  isValidPaseoUrl,
  makePaseoRuntime,
  terminalHosts,
  probeTerminalHost,
} from "@gettomo/runtimes";
import { findExecutable, gettomoEnv } from "@gettomo/platform";
import { readHomeConfigSync, inspectProjectNotes, writeHomeConfig } from "@gettomo/storage";
import { Effect } from "effect";
import { UsageError, type Parsed } from "../args.ts";
import type { CliExecute, CliIo } from "../cli.ts";
import { channelStatus, networkLabels, networks, runSetupDaemon } from "./channel-setup.ts";
import { SetupCancelledError, type PromptDriver } from "./prompts.ts";
import {
  heading,
  inline,
  parseColorFlag,
  rail,
  railLine,
  resolveTheme,
  stepLabel,
  summary,
  type Theme,
} from "./theme.ts";

export const resolveRuntime = (parsed: Parsed, io: CliIo, config: HomeConfig | null) =>
  parsed.values.get("runtime") ?? gettomoEnv(io.env, "RUNTIME") ?? config?.runtime ?? "paseo";

export const resolvePaseoUrl = (parsed: Parsed, io: CliIo, config: HomeConfig | null) =>
  parsed.values.get("paseo-url") ??
  gettomoEnv(io.env, "PASEO_URL") ??
  config?.paseoUrl ??
  DEFAULT_PASEO_URL;

export async function reachable(url: string) {
  const runtime = makePaseoRuntime({ url, connectTimeoutMs: 650, providersTimeoutMs: 650 });
  try {
    await Effect.runPromise(runtime.providers().pipe(Effect.timeout("1500 millis")));
    return true;
  } catch {
    return false;
  } finally {
    await runtime.close();
  }
}

const unreadableStore = (name: string) =>
  new FriendsError({ code: "blocked", message: "Unreadable " + name + "." });

const step = (n: number, label: string) => stepLabel(n, 3, label);

export async function setupHome(
  parsed: Parsed,
  io: CliIo,
  execute: CliExecute,
  switchRuntime: (config: HomeConfig) => Promise<CliExecute>,
  prompts?: PromptDriver,
) {
  const theme = resolveTheme({
    env: io.env,
    isTTY: io.stdoutTTY ?? io.isTTY ?? Boolean(prompts),
    flag: parseColorFlag(parsed.values.get("color")),
  });
  const write = (text: string) => {
    if (prompts) io.write?.(text);
  };
  const settled = (n: number, label: string) =>
    write(`${theme.paint("lens", "✓")}  ${inline(step(n, label))}\n${rail(theme)}\n`);
  write(heading("GetTomo setup", theme));
  const { home, created } = await execute(Friends.initHome);
  const saved = readHomeConfigSync(home);
  const existing = await readSetupTeam(execute);
  const exists = (name: string) =>
    lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined;
  const daemon = (daemonCommand: "status" | "start") => runSetupDaemon(daemonCommand, io, execute);
  if (exists("coordinator.db")) await daemon("status");
  if (exists("runs.db")) {
    const entries = await execute(Runs.listRuns).catch(() => {
      throw unreadableStore("runs.db");
    });
    if (entries.some((entry) => entry._tag === "UnreadableRun")) throw unreadableStore("runs.db");
  }
  const availableNetworks = networks.filter(
    (n) => n !== experimental.discord || experimentalEnabled(io.env, n),
  );
  const configuredChannels = await Promise.all(
    availableNetworks.map(async (network) => ({
      network,
      status: await channelStatus(network, execute, io.env),
    })),
  );
  if (exists("projects.db")) {
    await execute(inspectProjectNotes(join(home, "projects.db")));
    const project = await execute(Notes.listNotes).catch((error) => {
      if (error instanceof FriendsError && (error.code === "invalid" || error.code === "usage"))
        return;
      throw unreadableStore("projects.db");
    });
    if (project?.entries.some((entry) => entry._tag === "UnreadableNote"))
      throw unreadableStore("projects.db");
  }
  settled(1, "Home · " + home);

  const paseoUrl = resolvePaseoUrl(parsed, io, saved);
  const retiredDefault = saved?.runtime === retiredRuntime.orca;
  let runtime = resolveRuntime(parsed, io, retiredDefault ? null : saved);
  let runtimeSettled = !prompts || parsed.values.has("runtime");
  if (prompts && !parsed.values.has("runtime")) {
    const [paseoReady, ...hosts] = await Promise.all([
      isValidPaseoUrl(paseoUrl) ? reachable(paseoUrl) : Promise.resolve(false),
      ...terminalHosts.map((kind) => probeTerminalHost(kind, io.env)),
    ] as const);
    if (
      runtime === "paseo" &&
      paseoReady &&
      !parsed.values.has("paseo-url") &&
      (!saved || saved.runtime === "paseo")
    ) {
      runtimeSettled = true;
    } else {
      const installed = (kind: RuntimeName) =>
        kind === runtimeName.alma
          ? !!findExecutable(io.env, runtimeName.alma)
          : kind === "paseo"
            ? paseoReady
            : !!hosts.find((host) => host?.kind === kind)?.binary;
      const choicesFor = (ordered: readonly RuntimeName[]) =>
        ordered.map((kind) => {
          const available = installed(kind);
          return {
            value: kind,
            label: runtimeLabel(kind),
            status: {
              label: available ? (kind === "paseo" ? "reachable" : "installed") : "not found",
              available,
            },
          };
        });
      const hasPreference =
        saved !== null ||
        gettomoEnv(io.env, "RUNTIME") !== undefined ||
        gettomoEnv(io.env, "PASEO_URL") !== undefined ||
        gettomoEnv(io.env, "HERDR_SESSION") !== undefined ||
        parsed.values.has("paseo-url") ||
        parsed.values.has("herdr-session");
      const options = { description: "Where GetTomo launches and supervises your coding agents." };
      if (hasPreference) {
        const ordered = runtimeNames.toSorted(
          (a, b) => Number(b === runtime) - Number(a === runtime),
        );
        runtime = await prompts.select(step(2, "Runtime"), choicesFor(ordered), options);
      } else {
        const ordered = runtimeNames.toSorted(
          (a, b) => Number(installed(b)) - Number(installed(a)),
        );
        const selected = await prompts.select<RuntimeName | null>(
          step(2, "Runtime"),
          ordered.some(installed)
            ? choicesFor(ordered)
            : [
                {
                  value: null,
                  label: "Install or start a runtime, then rerun setup",
                  description:
                    "GetTomo needs Paseo, Herdr, Rex or Alma. Press Enter to cancel setup.",
                },
                ...choicesFor(ordered),
              ],
          options,
        );
        if (selected === null) throw new SetupCancelledError();
        runtime = selected;
      }
    }
  }
  if (runtime === retiredRuntime.orca) throw new UsageError(orcaRemoved);
  if (!isRuntimeName(runtime)) throw new UsageError("Choose paseo, herdr, rex or alma for setup.");
  if (runtime !== "paseo" && parsed.values.has("paseo-url"))
    throw new UsageError("--paseo-url only applies to Paseo.");
  if (runtime !== "herdr" && parsed.values.has("herdr-session"))
    throw new UsageError("--herdr-session only applies to Herdr.");
  let herdrSession: string | undefined;
  if (runtime === "herdr") {
    herdrSession =
      parsed.values.get("herdr-session") ??
      gettomoEnv(io.env, "HERDR_SESSION") ??
      saved?.herdrSession;
    if (prompts && !parsed.values.has("herdr-session"))
      herdrSession = await prompts.text("Herdr session", {
        description: "Named Herdr multiplexer session that hosts agent panes.",
        defaultValue: herdrSession,
        validate: (value) =>
          isValidHerdrSession(value) ? undefined : "Enter a valid named Herdr session.",
      });
    if (!herdrSession || !isValidHerdrSession(herdrSession))
      throw new UsageError(
        "Herdr requires --herdr-session or GETTOMO_HERDR_SESSION with a valid named session.",
      );
  }
  if (runtime === "paseo" && !isValidPaseoUrl(paseoUrl))
    throw new UsageError(PASEO_URL_REQUIREMENT);
  const rawAvatarStyle = parsed.values.get("avatar-style");
  let avatarStyle: AvatarStyle | undefined = saved?.avatarStyle;
  if (rawAvatarStyle !== undefined) {
    const normalized = normalizeAvatarStyle(rawAvatarStyle);
    if (normalized === null) throw new UsageError(AVATAR_STYLE_REQUIREMENT);
    avatarStyle = normalized === "builtin" ? undefined : normalized;
  }
  const config: HomeConfig = {
    promptContextChars: saved?.promptContextChars,
    runtime,
    paseoEditModes: runtime === runtimeName.paseo ? saved?.paseoEditModes : undefined,
    paseoCodexEditMode: runtime === runtimeName.paseo ? saved?.paseoCodexEditMode : undefined,
    paseoUrl: runtime === "paseo" && paseoUrl !== DEFAULT_PASEO_URL ? paseoUrl : undefined,
    herdrSession,
    avatarStyle,
  };
  const warnings: string[] = [];
  if (retiredDefault && !prompts && !parsed.values.has("runtime") && !gettomoEnv(io.env, "RUNTIME"))
    warnings.push("Setup replaced the retired default with Paseo.");
  const warnOverride = (setting: string, savedValue: string | undefined) => {
    const modern = "GETTOMO_" + setting;
    const legacy = "FRIENDS_" + setting;
    const source = io.env[modern] !== undefined ? modern : legacy;
    const value = io.env[source];
    if (value !== undefined && value !== savedValue)
      warnings.push(
        source + " overrides the saved " + setting.toLowerCase().replaceAll("_", " ") + ".",
      );
  };
  warnOverride("RUNTIME", runtime);
  if (runtime === "paseo") warnOverride("PASEO_URL", config.paseoUrl ?? DEFAULT_PASEO_URL);
  if (runtime === "herdr") warnOverride("HERDR_SESSION", herdrSession);
  for (const warning of warnings)
    write(railLine(theme, theme.paint("forge", inline(warning))) + "\n");
  execute = await switchRuntime(config);
  if (runtimeSettled) settled(2, "Runtime · " + runtimeLabel(runtime));

  let currentAvatarStyle: AvatarStyle | undefined = avatarStyle;
  const persist = (nextAvatarStyle?: AvatarStyle | null) => {
    if (nextAvatarStyle !== undefined) {
      currentAvatarStyle =
        nextAvatarStyle === null || nextAvatarStyle === "builtin" ? undefined : nextAvatarStyle;
    }
    return execute(writeHomeConfig(home, { ...config, avatarStyle: currentAvatarStyle }));
  };
  const { action: teamAction, path } = await setupTeam(
    parsed,
    execute,
    existing,
    prompts,
    theme,
    write,
    settled,
    runtime,
    warnings,
    currentAvatarStyle,
    persist,
  );
  const team = await readSetupTeam(execute);

  const daemonStatus = await daemon(parsed.booleans.has("start-daemon") ? "start" : "status");

  const channels = configuredChannels.filter(({ status }) => status.configured);
  const exampleTarget = team.groups[0] ? "@" + team.groups[0].name : team.friends[0]?.name;
  return {
    data: {
      home,
      initialized: created.length > 0,
      config: {
        path,
        runtime,
        paseoUrl: config.paseoUrl ?? null,
        herdrSession: config.herdrSession ?? null,
        avatarStyle: currentAvatarStyle ?? "builtin",
      },
      warnings,
      action: teamAction,
      ...team,
      channels,
      daemon: daemonStatus,
    },
    text: (prompts
      ? (lines: readonly string[]) => summary(lines, theme)
      : (lines: string[]) => lines.join("\n") + "\n")([
      "Home: " + home,
      "Config: " + path,
      "Runtime: " + runtimeLabel(runtime),
      ...(currentAvatarStyle && currentAvatarStyle !== "builtin"
        ? ["Avatar style: " + currentAvatarStyle]
        : []),
      "Teammates: " + (team.friends.map(({ name }) => name).join(", ") || "none"),
      "Teams: " + (team.groups.map(({ name }) => "@" + name).join(", ") || "none"),
      ...(channels.length
        ? ["Chat apps: " + channels.map(({ network }) => networkLabels[network]).join(", ")]
        : []),
      ...(daemonStatus.running ? ["Daemon: running (PID " + daemonStatus.pid + ")"] : []),
      ...(prompts
        ? ["", "Next steps:", "Using npx? Replace gettomo with npx gettomo@latest below."]
        : []),
      ...(exampleTarget
        ? ["gettomo ask " + exampleTarget + ' "Summarize this project. Read only."']
        : ["gettomo models"]),
      availableNetworks.map((n) => "gettomo " + n + " setup").join("  |  "),
      "gettomo list  |  gettomo create <name> --preset engineer --model <provider/model>",
    ]),
    ...(warnings.length && !prompts ? { stderr: warnings.join("\n") + "\n" } : {}),
  };
}

async function setupTeam(
  parsed: Parsed,
  execute: CliExecute,
  existing: Awaited<ReturnType<typeof readSetupTeam>>,
  prompts: PromptDriver | undefined,
  theme: Theme,
  write: (text: string) => void,
  settled: (n: number, label: string) => void,
  runtime: HomeConfig["runtime"],
  warnings: string[],
  currentAvatarStyle: AvatarStyle | undefined,
  persist: (nextAvatarStyle?: AvatarStyle | null) => Promise<string>,
) {
  const { friends, groups } = existing;
  const hasTeam = friends.length > 0 || groups.length > 0;
  const modelFlag = parsed.values.get("model");
  const providers = await execute(Friends.listModels()).catch((error) => {
    if (error instanceof FriendsError && error.code === "unavailable" && modelFlag === undefined)
      return [];
    throw error;
  });
  const usableProviders = providers.filter(
    (provider) => Friends.isUsable(provider) && provider.models.length > 0,
  );
  const ready = usableProviders.flatMap((provider) =>
    provider.models.map((model) => ({
      id: provider.id + "/" + model.id,
      isDefault: model.isDefault,
    })),
  );
  const configured =
    modelFlag === undefined ? undefined : await execute(Friends.validateModel(modelFlag));

  const pickModel = async (label: string) => {
    if (configured !== undefined) return configured;
    const fallback = ready.find((model) => model.isDefault) ?? ready[0];
    if (!fallback)
      throw new FriendsError({
        code: "unavailable",
        message: "No ready models found on the selected runtime.",
      });
    if (!prompts) return fallback.id;
    const options =
      label === step(3, "Starter team model")
        ? { description: "Creates @engineering with Alex as leader and Max as engineer." }
        : undefined;
    const provider =
      usableProviders.length > 1
        ? await prompts.select(
            label + " · provider",
            usableProviders.map((entry) => ({
              value: entry,
              label:
                entry.id +
                (entry.label && entry.label !== entry.id ? " · " + entry.label : "") +
                " (" +
                entry.models.length +
                (entry.models.length === 1 ? " model)" : " models)"),
            })),
            options,
          )
        : usableProviders[0]!;
    const models = provider.models.toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault));
    return prompts.select(
      label,
      models.map((model) => ({
        label: provider.id + "/" + model.id + (model.isDefault ? " *" : ""),
        value: provider.id + "/" + model.id,
      })),
      options,
    );
  };

  const askName = (
    label: string,
    kind: "friend" | "group",
    occupied: readonly string[],
    defaultValue?: string,
  ) =>
    prompts!.text(label, {
      defaultValue,
      validate: (name) =>
        nameProblem(kind, name) ??
        (occupied.includes(name) ? "That name is already in use." : undefined),
    });

  const friendNames = friends.map((f) => f.name);
  const groupNames = groups.map((g) => g.name);

  if (hasTeam) {
    if (!prompts) return { action: "kept", path: await persist() };
    write(railLine(theme, "Teammates: " + inline(friendNames.join(", ") || "none")) + "\n");
    write(
      railLine(
        theme,
        "Teams: " + inline(groupNames.map((name) => "@" + name).join(", ") || "none"),
      ) + "\n",
    );
    const choice = await prompts.select(
      step(3, "Team"),
      [
        {
          label: "Keep existing team",
          description: "Use your saved teammates and teams.",
          value: "keep" as const,
        },
        {
          label: "Add a teammate or team",
          description: "Create a profile or form a team from existing teammates.",
          value: "custom" as const,
        },
        {
          label: "Change team avatar style",
          description:
            currentAvatarStyle && currentAvatarStyle !== "builtin"
              ? "Currently " + currentAvatarStyle + " (Winkfold)"
              : "Currently built-in (GetTomo anime for alex/max/luna, emoji for others)",
          value: "avatar-style" as const,
        },
      ],
      { description: "Choose who you can ask to work on this project." },
    );
    if (choice === "keep") return { action: "kept", path: await persist() };
    if (choice === "avatar-style") {
      const selectedStyle = await prompts.select<AvatarStyle>(
        "Team avatar style",
        [
          {
            label: "Built-in",
            description: "GetTomo anime avatars for alex/max/luna, preset emoji for others",
            value: "builtin",
          },
          ...WINKFOLD_STYLE_OPTIONS.map((option) => ({
            label: option.label,
            description: option.description,
            value: option.value,
          })),
        ],
        { description: "Default avatar style for teammates without a custom avatar." },
      );
      const path = await persist(selectedStyle);
      return { action: "updated", path };
    }
    if (
      friends.length &&
      (await prompts.select("Add to your team", [
        { label: "Add a teammate", value: false },
        { label: "Create a team from existing teammates", value: true },
      ]))
    ) {
      const lead = await prompts.select(
        "Team leader",
        friendNames.map((name) => ({ label: name, value: name })),
      );
      const members = await prompts.multiSelect(
        "Other team members",
        friendNames.filter((name) => name !== lead).map((name) => ({ label: name, value: name })),
      );
      const name = await askName("Team name", "group", groupNames);
      const path = await persist();
      await execute(Friends.createGroup({ name, lead, members: [lead, ...members] }));
      return { action: "created", path };
    }
    const preset = await prompts.select("Teammate role", [
      ...Object.values(presets).map((item) => ({
        value: item.id,
        label: runtimeLabel(item.id) + " · " + item.description,
      })),
      { value: undefined, label: "Custom role" },
    ]);
    const role = preset
      ? undefined
      : await prompts.text("Role instructions", {
          validate: (value) => (value.trim() ? undefined : "Enter role instructions."),
        });
    const name = await askName("Teammate name", "friend", friendNames);
    const model = await pickModel("Model for " + name);
    const selectedAvatar = await prompts.select<Exclude<AvatarStyle, "builtin"> | undefined>(
      "Avatar for " + name,
      [
        {
          label: "Default",
          description:
            currentAvatarStyle && currentAvatarStyle !== "builtin"
              ? "Use team style (" + currentAvatarStyle + ")"
              : "Use built-in anime avatar or preset emoji",
          value: undefined,
        },
        ...WINKFOLD_STYLE_OPTIONS.map((option) => ({
          label: option.label,
          description: option.description,
          value: option.value,
        })),
      ],
      { description: "Optional Winkfold avatar pack for this teammate." },
    );
    const avatar =
      selectedAvatar !== undefined
        ? (resolveWinkfoldAvatarUrl(name, selectedAvatar, friends) ?? undefined)
        : undefined;
    const group = (await prompts.confirm("Create a team led by " + name + "?", false))
      ? await askName("Team name", "group", groupNames)
      : undefined;
    const path = await persist();
    await execute(Friends.createFriend({ name, model, preset, role, avatar }));
    if (group) await execute(Friends.createGroup({ name: group, lead: name, members: [name] }));
    return { action: "created", path };
  }

  // Fresh home: 2-prompt fast path (Provider -> Model) directly creates the starter team.
  if (prompts && configured === undefined && ready.length === 0) {
    const path = await persist();
    const message =
      "No ready models found on " +
      runtimeLabel(runtime) +
      ". Settings saved. No team created. Check the runtime and provider sign-in, then rerun setup.";
    warnings.push(message);
    write(railLine(theme, theme.paint("forge", inline(message))) + "\n");
    return { action: "skipped", path };
  }

  const model = await pickModel(step(3, "Starter team model"));
  const path = await persist();
  await execute(Friends.createFriend({ name: "alex", model, preset: "manager" }));
  await execute(Friends.createFriend({ name: "max", model, preset: "engineer" }));
  await execute(
    Friends.createGroup({ name: "engineering", lead: "alex", members: ["alex", "max"] }),
  );
  settled(3, "Starter team · @engineering (alex, max)");
  return { action: "created", path };
}
