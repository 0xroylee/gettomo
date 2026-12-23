import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readSetupTeam } from "./team-state.ts";
import {
  Friends,
  FriendsError,
  isRuntimeName,
  isValidHerdrSession,
  PASEO_URL_REQUIREMENT,
  Notes,
  Runs,
  nameProblem,
  presets,
  runtimeLabel,
  runtimeNames,
  type HomeConfig,
} from "@gettomo/core";
import { coordinator } from "@gettomo/daemon";
import {
  DEFAULT_PASEO_URL,
  isValidPaseoUrl,
  makePaseoRuntime,
  probeTerminalHost,
} from "@gettomo/runtimes";
import { readHomeConfigSync, inspectProjectNotes, writeHomeConfig } from "@gettomo/storage";
import { Effect } from "effect";
import { UsageError, type Parsed } from "../args.ts";
import type { CliExecute, CliIo } from "../cli.ts";
import { channelStatus, networkLabels, networks, setupChannel } from "./channel-setup.ts";
import type { PromptDriver } from "./prompts.ts";
import { heading, inline, paint, stepLabel, summary } from "./theme.ts";

export const resolveRuntime = (parsed: Parsed, io: CliIo, config: HomeConfig | null) =>
  parsed.values.get("runtime") ??
  io.env["GETTOMO_RUNTIME"] ??
  io.env["FRIENDS_RUNTIME"] ??
  config?.runtime ??
  "paseo";

export const resolvePaseoUrl = (parsed: Parsed, io: CliIo, config: HomeConfig | null) =>
  parsed.values.get("paseo-url") ??
  io.env["GETTOMO_PASEO_URL"] ??
  io.env["FRIENDS_PASEO_URL"] ??
  config?.paseoUrl ??
  DEFAULT_PASEO_URL;

async function reachable(url: string) {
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

const step = (n: number, label: string) => stepLabel(n, 5, label);

export async function setupHome(
  parsed: Parsed,
  io: CliIo,
  execute: CliExecute,
  switchRuntime: (config: HomeConfig) => Promise<CliExecute>,
  prompts?: PromptDriver,
) {
  const write = (text: string) => {
    if (prompts) io.write?.(text);
  };
  const settled = (n: number, label: string) =>
    write(paint("lens", "✓") + "  " + inline(step(n, label)) + "\n│\n");
  write(heading());
  const { home, created } = await execute(Friends.initHome);
  const saved = readHomeConfigSync(home);
  const existing = await readSetupTeam(execute);
  const exists = (name: string) =>
    lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined;
  const daemon = async (action: "status" | "start") => {
    const status = await execute(
      coordinator(
        {
          args: [action],
          entry: io.entry,
          env: {
            ...io.env,
            GETTOMO_RUNTIME: undefined,
            FRIENDS_RUNTIME: undefined,
            GETTOMO_PASEO_URL: undefined,
            FRIENDS_PASEO_URL: undefined,
            GETTOMO_HERDR_SESSION: undefined,
            FRIENDS_HERDR_SESSION: undefined,
          },
          reset: async () => {},
        },
        execute,
      ),
    );
    if (!("running" in status) || !("pid" in status))
      throw new FriendsError({ code: "failed", message: "Unexpected daemon status." });
    return status as { running: boolean; pid: number | null };
  };
  if (exists("coordinator.db")) await daemon("status");
  if (exists("runs.db")) {
    const entries = await execute(Runs.listRuns).catch(() => {
      throw unreadableStore("runs.db");
    });
    if (entries.some((entry) => entry._tag === "UnreadableRun")) throw unreadableStore("runs.db");
  }
  const configuredChannels = await Promise.all(
    networks.map(async (network) => ({
      network,
      status: await channelStatus(network, execute, io.env),
    })),
  );
  if (exists("projects.db")) {
    await execute(inspectProjectNotes(join(home, "projects.db")));
    // Also exercise the normal project-scoped read when setup runs inside a checkout.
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
  let runtime = resolveRuntime(parsed, io, saved);
  if (prompts && !parsed.values.has("runtime")) {
    const [paseoReady, ...hosts] = await Promise.all([
      isValidPaseoUrl(paseoUrl) ? reachable(paseoUrl) : Promise.resolve(false),
      ...(["orca", "herdr", "rex"] as const).map((kind) => probeTerminalHost(kind, io.env)),
    ] as const);
    const ordered = runtimeNames.toSorted((a, b) => Number(b === runtime) - Number(a === runtime));
    runtime = await prompts.select(
      step(2, "Runtime"),
      ordered.map((kind) => {
        const installed =
          kind === "paseo" ? paseoReady : !!hosts.find((host) => host?.kind === kind)?.binary;
        return {
          value: kind,
          label: runtimeLabel(kind),
          status: {
            label: installed ? (kind === "paseo" ? "reachable" : "installed") : "not found",
            available: installed,
          },
        };
      }),
    );
  }
  if (!isRuntimeName(runtime)) throw new UsageError("Choose paseo, orca, herdr or rex for setup.");
  if (runtime !== "paseo" && parsed.values.has("paseo-url"))
    throw new UsageError("--paseo-url only applies to Paseo.");
  if (runtime !== "herdr" && parsed.values.has("herdr-session"))
    throw new UsageError("--herdr-session only applies to Herdr.");
  let herdrSession: string | undefined;
  if (runtime === "herdr") {
    herdrSession =
      parsed.values.get("herdr-session") ??
      io.env["GETTOMO_HERDR_SESSION"] ??
      io.env["FRIENDS_HERDR_SESSION"] ??
      saved?.herdrSession;
    if (prompts && !parsed.values.has("herdr-session"))
      herdrSession = await prompts.text("Herdr session", {
        defaultValue: herdrSession,
        validate: (value) =>
          isValidHerdrSession(value) ? undefined : "Enter a valid named Herdr session.",
      });
    if (!herdrSession || !isValidHerdrSession(herdrSession))
      throw new UsageError(
        "Herdr requires --herdr-session or GETTOMO_HERDR_SESSION with a valid named session.",
      );
  }
  if (runtime === "orca") write("Orca needs the current project registered as a worktree.\n");
  if (runtime === "paseo" && !isValidPaseoUrl(paseoUrl))
    throw new UsageError(PASEO_URL_REQUIREMENT);
  const config: HomeConfig = {
    runtime,
    paseoUrl: runtime === "paseo" && paseoUrl !== DEFAULT_PASEO_URL ? paseoUrl : undefined,
    herdrSession,
  };
  const warnings: string[] = [];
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
  for (const warning of warnings) write(paint("forge", inline(warning)) + "\n");
  execute = await switchRuntime(config);
  if (!prompts || parsed.values.has("runtime")) settled(2, runtimeLabel(runtime));

  const persist = () => execute(writeHomeConfig(home, config));
  const { action: teamAction, path } = await setupTeam(
    parsed,
    execute,
    existing,
    prompts,
    write,
    step(3, "Team"),
    persist,
  );
  const team = await readSetupTeam(execute);

  const chosen =
    (await prompts?.multiSelect(
      step(4, "Chat apps"),
      configuredChannels.map(({ network, status }) => ({
        value: network,
        label: networkLabels[network] + (status.configured ? " (paired)" : ""),
      })),
    )) ?? [];
  for (const network of chosen) {
    const result = await setupChannel(network, parsed, io, execute, prompts, true);
    const channel = configuredChannels.find((entry) => entry.network === network);
    if (channel) channel.status = result.data.status;
    if (result.data.warning) warnings.push(networkLabels[network] + ": " + result.data.warning);
  }

  let daemonStatus = await daemon("status");
  write("Project: " + inline(io.cwd) + "\n");
  if (daemonStatus.running) settled(5, "Daemon already running (PID " + daemonStatus.pid + ")");
  else if (
    prompts
      ? await prompts.confirm(step(5, "Start background daemon in " + io.cwd + "?"), false, {
          destructive: true,
        })
      : parsed.booleans.has("start-daemon")
  )
    daemonStatus = await daemon("start");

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
      },
      warnings,
      action: teamAction,
      ...team,
      channels,
      daemon: daemonStatus,
    },
    text: (prompts ? summary : (lines: string[]) => lines.join("\n") + "\n")([
      "Home: " + home,
      "Config: " + path,
      "Runtime: " + runtimeLabel(runtime),
      "Friends: " + (team.friends.map(({ name }) => name).join(", ") || "none"),
      "Groups: " + (team.groups.map(({ name }) => "@" + name).join(", ") || "none"),
      "Chat apps: " + (channels.map(({ network }) => networkLabels[network]).join(", ") || "none"),
      "Daemon: " + (daemonStatus.running ? "running (PID " + daemonStatus.pid + ")" : "stopped"),
      ...(exampleTarget
        ? ["gettomo ask " + exampleTarget + ' "Summarize this project"']
        : ["gettomo models"]),
      ...networks.map((network) => "gettomo " + network + " setup"),
      daemonStatus.running ? "gettomo daemon status" : "gettomo daemon start",
      "gettomo tasks",
    ]),
    ...(warnings.length && !prompts ? { stderr: warnings.join("\n") + "\n" } : {}),
  };
}

async function setupTeam(
  parsed: Parsed,
  execute: CliExecute,
  existing: Awaited<ReturnType<typeof readSetupTeam>>,
  prompts: PromptDriver | undefined,
  write: (text: string) => void,
  teamLabel: string,
  persist: () => Promise<string>,
) {
  const { friends, groups } = existing;
  const hasTeam = friends.length > 0 || groups.length > 0;
  const modelFlag = parsed.values.get("model");
  // A kept team can be inspected offline. Explicit model choices still require validation.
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
  let choice: string = hasTeam ? "keep" : "starter";
  const canCreateStarter =
    !groups.some((g) => g.name === "engineering") &&
    !friends.some(
      (f) =>
        (f.name === "alex" && f.preset !== "manager") ||
        (f.name === "max" && f.preset !== "engineer"),
    );
  if (prompts) {
    if (hasTeam) {
      write("Friends: " + inline(friends.map((f) => f.name).join(", ") || "none") + "\n");
      write("Groups: " + inline(groups.map((g) => "@" + g.name).join(", ") || "none") + "\n");
    }
    for (const preset of Object.values(presets))
      write(runtimeLabel(preset.id) + " · " + preset.description + "\n");
    choice = await prompts.select(
      teamLabel,
      hasTeam
        ? [
            { label: "Keep existing team", value: "keep" },
            ...(canCreateStarter
              ? [
                  {
                    label: "Create starter team (alex manager, max engineer, @engineering)",
                    value: "starter",
                  },
                ]
              : []),
            { label: "Add a Friend / group", value: "custom" },
          ]
        : [
            { label: "Create starter team (alex + max + @engineering)", value: "starter" },
            { label: "Customize starter team names/models", value: "customize" },
            { label: "Create a custom Friend & group", value: "custom" },
            { label: "Skip team creation for now", value: "skip" },
          ],
    );
  }
  if (choice === "keep" || choice === "skip")
    return { action: choice === "keep" ? "kept" : "skipped", path: await persist() };
  const pickModel = async (label: string) => {
    if (configured !== undefined) return configured;
    const fallback = ready.find((model) => model.isDefault) ?? ready[0];
    if (!fallback)
      throw new FriendsError({
        code: "unavailable",
        message: "No ready models found on the selected runtime.",
      });
    if (!prompts) return fallback.id;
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
          )
        : usableProviders[0]!;
    const models = provider.models.toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault));
    return prompts.select(
      label,
      models.map((model) => ({
        label: provider.id + "/" + model.id + (model.isDefault ? " *" : ""),
        value: provider.id + "/" + model.id,
      })),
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
  if (choice === "custom" && prompts) {
    if (
      hasTeam &&
      friends.length &&
      (await prompts.select("Add to your team", [
        { label: "Add a Friend", value: false },
        { label: "Create a group from existing Friends", value: true },
      ]))
    ) {
      const lead = await prompts.select(
        "Group lead",
        friendNames.map((name) => ({ label: name, value: name })),
      );
      const members = await prompts.multiSelect(
        "Other group members",
        friendNames.filter((name) => name !== lead).map((name) => ({ label: name, value: name })),
      );
      const name = await askName("Group name", "group", groupNames);
      const path = await persist();
      await execute(Friends.createGroup({ name, lead, members: [lead, ...members] }));
      return { action: "created", path };
    }
    const preset = await prompts.select("Friend role", [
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
    const name = await askName("Friend name", "friend", friendNames);
    const model = await pickModel("Model for " + name);
    const group =
      !hasTeam || (await prompts.confirm("Create a group led by " + name + "?", true))
        ? await askName("Group name", "group", groupNames)
        : undefined;
    const path = await persist();
    await execute(Friends.createFriend({ name, model, preset, role }));
    if (group) await execute(Friends.createGroup({ name: group, lead: name, members: [name] }));
    return { action: "created", path };
  }

  const customized = choice === "customize" && prompts;
  const lead = customized ? await askName("Manager name", "friend", friendNames, "alex") : "alex";
  const engineer = customized
    ? await askName("Engineer name", "friend", [...friendNames, lead], "max")
    : "max";
  const group = customized
    ? await askName("Group name", "group", groupNames, "engineering")
    : "engineering";
  const leadModel = friendNames.includes(lead)
    ? undefined
    : await pickModel(customized ? "Model for " + lead : "Starter team model");
  const engineerModel = friendNames.includes(engineer)
    ? undefined
    : customized || leadModel === undefined
      ? await pickModel("Model for " + engineer)
      : leadModel;
  const path = await persist();
  if (leadModel)
    await execute(Friends.createFriend({ name: lead, model: leadModel, preset: "manager" }));
  if (engineerModel)
    await execute(
      Friends.createFriend({ name: engineer, model: engineerModel, preset: "engineer" }),
    );
  if (!groupNames.includes(group))
    await execute(Friends.createGroup({ name: group, lead, members: [lead, engineer] }));
  return { action: "created", path };
}
