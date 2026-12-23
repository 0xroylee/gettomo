import { panel, sanitizePanelError, type PanelAction } from "./panel.ts";
import { coordinator } from "@gettomo/daemon";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configureChannel, startSlack, startBot, descriptor as channels } from "@gettomo/channels";
import {
  type AdapterDescriptor,
  AgentRuntime,
  exitCodeFor,
  discoverSessions,
  planRoute,
  suggestWork,
  dailyBriefing,
  briefingText,
  FriendRegistry,
  Friends,
  FriendsError,
  HostEnv,
  Ledger,
  Notes,
  ProjectNotes,
  RunQueue,
  Runs,
  type TurnReport,
  type HomeConfig,
  PASEO_URL_REQUIREMENT,
} from "@gettomo/core";
import {
  makePaseoRuntime,
  isValidPaseoUrl,
  makeTerminalRuntime,
  isTerminalHost,
  makeScriptedRuntime,
  type DeliveryPreview,
  previewDelivery,
  publishDelivery,
  descriptor as runtimes,
} from "@gettomo/runtimes";
import {
  makeFileRegistry,
  readHomeConfigSync,
  makeProjectNotes,
  makeRunQueue,
  makeSqliteLedger,
  descriptor as storage,
} from "@gettomo/storage";
import { Effect, Layer } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { type FlagSpec, type Parsed, parseArgs, UsageError } from "./args.ts";
import {
  formatFriends,
  formatCoordinator,
  formatDirectory,
  formatRoute,
  formatRun,
  formatRuns,
  formatGroups,
  formatModels,
  formatSessions,
  formatTaskDetail,
  formatTasks,
  formatTurn,
} from "./format.ts";
import { helpFor, mainHelp, NAME } from "./help.ts";
import { setupHome, resolveRuntime, resolvePaseoUrl } from "./onboarding/setup.ts";
import { networks, nonInteractiveSetup, setupChannel } from "./onboarding/channel-setup.ts";
import {
  createPromptDriver,
  SetupCancelledError,
  type PromptDriver,
} from "./onboarding/prompts.ts";

export const name = NAME;
export const version: string = packageJson.version;
export const adapterPackages: ReadonlyArray<AdapterDescriptor> = [runtimes, storage, channels];

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly entry?: string;
  readonly isTTY?: boolean;
  readonly write?: (text: string) => void;
  readonly writeError?: (text: string) => void;
  readonly prompts?: PromptDriver;
  readonly openUrl?: (url: string) => Promise<boolean>;
  readonly copyText?: (text: string) => Promise<boolean>;
  /** Opens a file in an interactive editor and resolves with its exit status. */
  readonly publish?: (snapshot: string) => void;
  readonly openEditor?: (editor: string, path: string) => Promise<number>;
}

export const helpText = (): string => mainHelp(version);

type Services = FriendRegistry | Ledger | AgentRuntime | HostEnv | RunQueue | ProjectNotes;

interface Context {
  readonly layer: Layer.Layer<Services>;
  readonly reset: () => Promise<void>;
  readonly close: () => Promise<void>;
}

interface Output {
  readonly exitCode?: number;
  readonly data: unknown;
  readonly text: string;
  readonly stderr?: string;
}

const DEFAULT_TIMEOUT_S = 600;

const dataHome = (parsed: Parsed, io: CliIo) => {
  const defaultHome = io.env["HOME"];
  const configured =
    parsed.values.get("home") ??
    io.env["GETTOMO_HOME"] ??
    io.env["FRIENDS_HOME"] ??
    (defaultHome
      ? join(
          defaultHome,
          existsSync(join(defaultHome, ".agent-friends")) ? ".agent-friends" : ".gettomo",
        )
      : undefined);
  if (configured === undefined || configured === "") {
    throw new UsageError("cannot find a data directory: set GETTOMO_HOME or pass --home");
  }
  return resolve(io.cwd, configured);
};

const makeContext = (
  parsed: Parsed,
  io: CliIo,
  selected?: HomeConfig,
  initialSetup = false,
): Context => {
  const home = dataHome(parsed, io);
  const homeConfig = readHomeConfigSync(home);
  const runtimeKind = selected?.runtime ?? resolveRuntime(parsed, io, homeConfig);
  const herdrSession =
    selected?.herdrSession ??
    (io.env["GETTOMO_HERDR_SESSION"] === undefined && io.env["FRIENDS_HERDR_SESSION"] === undefined
      ? homeConfig?.herdrSession
      : undefined);
  const runtimeEnv =
    runtimeKind === "herdr" && herdrSession !== undefined
      ? { ...io.env, GETTOMO_HERDR_SESSION: herdrSession }
      : io.env;
  const registry = makeFileRegistry(home);
  const ledger = makeSqliteLedger(join(home, "friends.db"));
  const runs = makeRunQueue(join(home, "runs.db"));
  const notes = makeProjectNotes(join(home, "projects.db"), io.env);
  let runtime: ReturnType<typeof makePaseoRuntime>;
  if (runtimeKind === "scripted") {
    const scenario = io.env["GETTOMO_SCRIPTED_SCENARIO"] ?? io.env["FRIENDS_SCRIPTED_SCENARIO"];
    if (!scenario) throw new UsageError("GETTOMO_RUNTIME=scripted needs GETTOMO_SCRIPTED_SCENARIO");
    runtime = makeScriptedRuntime(resolve(io.cwd, scenario));
  } else if (isTerminalHost(runtimeKind)) {
    if (!io.entry && !initialSetup)
      throw new UsageError("Terminal hosts require the GetTomo executable.");
    if (!initialSetup && parsed.values.has("paseo-url"))
      throw new UsageError("--paseo-url only applies to Paseo.");
    runtime = makeTerminalRuntime({
      kind: runtimeKind,
      home,
      entry: io.entry ?? "",
      env: runtimeEnv,
    });
  } else if (runtimeKind === "paseo") {
    const url = selected?.paseoUrl ?? resolvePaseoUrl(parsed, io, homeConfig);
    if (!isValidPaseoUrl(url)) throw new UsageError(PASEO_URL_REQUIREMENT);
    runtime = makePaseoRuntime({ url });
  } else {
    throw new UsageError(
      `unknown GETTOMO_RUNTIME "${runtimeKind}" (use paseo, orca, herdr, rex or scripted)`,
    );
  }
  const layer = Layer.mergeAll(
    Layer.succeed(FriendRegistry, registry),
    Layer.succeed(Ledger, ledger),
    Layer.succeed(RunQueue, runs),
    Layer.succeed(ProjectNotes, notes),
    Layer.succeed(AgentRuntime, runtime),
    Layer.succeed(HostEnv, {
      cwd: io.cwd,
      now: () => new Date().toISOString(),
      newId: () => crypto.randomUUID(),
    }),
  );
  return {
    layer,
    reset: runtime.close,
    close: async () => {
      ledger.close();
      runs.close();
      notes.close();
      await runtime.close();
    },
  };
};

const jsonReplacer = (_key: string, value: unknown) =>
  value instanceof FriendsError ? { code: value.code, message: value.message } : value;

const toJson = (data: unknown): string => `${JSON.stringify(data, jsonReplacer, 2)}\n`;

const failure = (error: FriendsError, json: boolean): CliResult => ({
  exitCode: exitCodeFor(error.code),
  stdout: json ? toJson({ error: { code: error.code, message: error.message } }) : "",
  stderr: `${NAME}: ${error.message}\n`,
});

const usageError = (message: string, json = false): CliResult => ({
  exitCode: 2,
  stdout: json ? toJson({ error: { code: "usage", message } }) : "",
  stderr: `${NAME}: ${message}\nRun '${NAME} --help' for usage.\n`,
});

const positiveId = (value: string | undefined, what: string): number => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    throw new UsageError(`${what} must be a task number such as 1`);
  }
  return Number(value);
};

const limitOption = (parsed: Parsed) => {
  const raw = parsed.values.get("limit");
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]?$/.test(raw) || Number(raw) > 8)
    throw new UsageError("--limit must be a whole number from 1 to 8");
  return Number(raw);
};

const waitOptions = (parsed: Parsed) => {
  const raw = parsed.values.get("timeout");
  const seconds = raw === undefined ? DEFAULT_TIMEOUT_S : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new UsageError("--timeout must be a positive number of seconds");
  }
  return {
    wait: !parsed.booleans.has("no-wait"),
    timeoutMs: Math.round(seconds * 1000),
    limit: limitOption(parsed),
  };
};

const exactly = (parsed: Parsed, count: number, usage: string): ReadonlyArray<string> => {
  if (parsed.positionals.length !== count) throw new UsageError(`usage: ${NAME} ${usage}`);
  return parsed.positionals;
};

const turnExitCode = (report: TurnReport): number => {
  if (report.error !== null) return exitCodeFor(report.error.code);
  if (report.synthesis?.error) return exitCodeFor(report.synthesis.error.code);
  for (const a of report.assignments) {
    if (a.child?.error) return exitCodeFor(a.child.error.code);
  }
  const failed =
    report.synthesis?.task.status === "failed" ||
    report.assignments.some((a) => a.outcome === "blocked") ||
    report.task.status === "failed" ||
    report.assignments.some((a) => a.child?.task.status === "failed");
  return failed ? 1 : 0;
};

const turnOutput = (report: TurnReport): Output => {
  const errors = [
    report.error,
    report.synthesis?.error ?? null,
    ...report.assignments.map((a) => a.child?.error ?? null),
  ]
    .filter((e): e is FriendsError => e !== null)
    .map((e) => `${NAME}: ${e.message}\n`)
    .join("");
  return { exitCode: turnExitCode(report), data: report, text: formatTurn(report), stderr: errors };
};

interface Command {
  readonly flags: FlagSpec;
  readonly help: string;
  readonly run: (
    parsed: Parsed,
    io: CliIo,
    exec: <A>(program: Effect.Effect<A, FriendsError, Services>) => Effect.Effect<A, FriendsError>,
    reset: () => Promise<void>,
  ) => Effect.Effect<Output, FriendsError>;
}

const directoryCommand = (inbox: boolean): Command => ({
  flags: { booleans: ["live", "all", "watch"], values: ["search"] },
  help: inbox ? "inbox" : "sessions",
  run: (parsed, _io, exec) => {
    exactly(parsed, 0, inbox ? "inbox" : "sessions");
    const all = parsed.booleans.has("all");
    const search = parsed.values.get("search");
    if (
      !inbox &&
      !all &&
      search === undefined &&
      !parsed.booleans.has("live") &&
      !parsed.booleans.has("watch")
    ) {
      return exec(Friends.listSessions).pipe(
        Effect.map((sessions) => ({ data: sessions, text: formatSessions(sessions) })),
      );
    }
    return exec(
      Effect.all({
        rows: discoverSessions({ all, search, inbox }),
        runtime: AgentRuntime,
      }),
    ).pipe(
      Effect.map(({ rows, runtime }) => ({
        data: rows,
        text: formatDirectory(rows, inbox, runtime.name),
      })),
    );
  },
});

export type CliExecute = <A>(program: Effect.Effect<A, FriendsError, Services>) => Promise<A>;

const executor =
  (exec: Parameters<Command["run"]>[2]): CliExecute =>
  async (programToRun) => {
    const outcome = await Effect.runPromise(Effect.result(exec(programToRun)));
    if (outcome._tag === "Failure") throw outcome.failure;
    return outcome.success;
  };

const daemonCommand = (first: "watch" | "daemon"): Command => ({
  flags:
    first === "watch"
      ? { booleans: ["all"] }
      : { values: ["every", "after", "interval", "stall-after"] },
  help: first,
  run: (parsed, io, exec, reset) => {
    if (first === "watch" && parsed.booleans.has("all") && parsed.positionals.length)
      throw new UsageError("Use a group name or --all.");
    const args =
      first === "watch"
        ? ["watch", ...(parsed.booleans.has("all") ? ["--all"] : parsed.positionals)]
        : parsed.positionals;
    if (first === "daemon" && args[0] === "watch")
      throw new UsageError("Use gettomo watch @group.");
    const execute = executor(exec);
    return coordinator(
      {
        args,
        startChannels: (home, next, blockers) => {
          const stops = [
            startSlack(home, execute, next, blockers),
            startBot("telegram", home, execute, blockers),
            startBot("discord", home, execute, blockers),
          ];
          return async () => {
            await Promise.all(stops.map((stop) => stop()));
          };
        },
        entry: io.entry,
        env: io.env,
        runtime: parsed.values.get("runtime"),
        url: parsed.values.get("paseo-url"),
        interval: parsed.values.get("interval"),
        stallAfter: parsed.values.get("stall-after"),
        after: parsed.values.get("after"),
        every: parsed.values.get("every"),
        reset,
      },
      execute,
    ).pipe(Effect.map((data) => ({ data, text: formatCoordinator(data) })));
  },
});
const channelCommand = (network: "slack" | "telegram" | "discord"): Command => ({
  flags: {
    values: network === "discord" ? ["owner", "dm", "friend", "activity"] : ["owner", "dm"],
    booleans: ["share-results", "yes", "non-interactive", "replace"],
    lists: ["bind"],
  },
  help: network,
  run: (parsed, io, exec) =>
    configureChannel(
      {
        network,
        args: parsed.positionals,
        owner: parsed.values.get("owner"),
        dm: parsed.values.get("dm"),
        share: parsed.booleans.has("share-results"),
        friend: parsed.values.get("friend"),
        activity: parsed.values.get("activity"),
        env: io.env,
      },
      executor(exec),
    ).pipe(
      Effect.map((data) => ({
        data,
        text:
          [
            ...(!data.configured
              ? [
                  data.damagedPairing
                    ? "Unreadable Discord pairing. Repair discord.db."
                    : network + " is disconnected.",
                ]
              : [
                  (network === "slack" ? "Slack " + data.team : network) +
                    " • bot " +
                    data.bot +
                    " • owner " +
                    data.owner +
                    (data.active
                      ? " • worker active"
                      : " • worker inactive (see gettomo daemon status)"),
                  "DM default: " +
                    (data.dm ?? "use name: prompt") +
                    " • notifications: " +
                    (data.notify ?? "off") +
                    " • private approvals: " +
                    (data.approvals ? "on" : "off") +
                    " • suggestions: " +
                    (data.suggestions ? "on" : "off") +
                    " • daily briefing: " +
                    (data.briefing ?? "off"),
                ]),
            ...(data.bindings ?? []).map(
              (b) =>
                (network === "slack" ? b.channel : b.channel.slice(1)) +
                " → " +
                b.target +
                (b.share ? " (share results)" : " (status only)") +
                ("activity" in b && b.activity ? " • " + b.activity + " activity" : ""),
            ),
            ...(data.configured
              ? [
                  ...(data.damaged ? ["Blocked records needing repair: " + data.damaged] : []),
                  data.problem ?? "",
                ]
              : []),
            ...(data.friends ?? []).map(
              (f) =>
                "Friend " +
                (f.friend ?? "(unreadable)") +
                " • bot " +
                (f.bot ?? "(unreadable)") +
                " • " +
                (f.problem ?? (f.active ? "worker active" : "worker inactive")),
            ),
            ...(data.damagedItems ?? []).map(
              (m) =>
                "Unreadable Discord message record #" +
                m.id +
                (m.stamp ? " (message " + m.stamp + ")" : ""),
            ),
            ...(data.threads ?? []).map(
              (root) => "Blocked Discord task thread " + (root ?? "(unreadable ID)"),
            ),
            ...(data.damagedReplies ?? []).map(
              (reply) =>
                "Unreadable Discord reply " +
                (reply.stamp ?? "(unreadable ID)") +
                (reply.channel ? " in channel " + reply.channel.slice(1) : ""),
            ),
            ...(data.damagedPreferences ?? []).map(
              (preference) => "Unreadable Discord preference " + preference,
            ),
            ...(data.damagedBindings ?? []).map(
              (channel) => "Unreadable Discord binding " + (channel?.slice(1) ?? "(unreadable ID)"),
            ),
            ...(data.blockedDMs ?? []).map(
              (stamp) => "Discord DM unavailable for message " + (stamp ?? "(unreadable ID)"),
            ),
            ...(data.failedDMDeliveries ?? []).map(
              (stamp) =>
                "Discord DM reply delivery failed for message " + (stamp ?? "(unreadable ID)"),
            ),
          ]
            .join("\n")
            .trim() + "\n",
      })),
    ),
});
const panelUsage = () => new UsageError("Use gettomo panel [--host-id <id>] --json");

const setupFlags: FlagSpec = {
  booleans: ["non-interactive", "yes", "start-daemon"],
  values: ["herdr-session", "model"],
};
const commandTable: Record<string, Command> = {
  slack: channelCommand("slack"),
  telegram: channelCommand("telegram"),
  discord: channelCommand("discord"),
  panel: {
    flags: {
      values: [
        "host-id",
        "request-id",
        "collect",
        "thread",
        "create-friend",
        "update-friend",
        "model",
        "preset",
        "create-group",
        "lead",
      ],
      booleans: ["agents"],
    },
    help: "panel",
    run: (parsed, _io, exec) => {
      const host = parsed.values.get("host-id"),
        requestId = parsed.values.get("request-id"),
        collect = parsed.values.get("collect"),
        thread = parsed.values.get("thread"),
        createFriend = parsed.values.get("create-friend"),
        updateFriend = parsed.values.get("update-friend"),
        createGroup = parsed.values.get("create-group"),
        agents = parsed.booleans.has("agents"),
        model = parsed.values.get("model"),
        preset = parsed.values.get("preset"),
        lead = parsed.values.get("lead");
      if (!parsed.booleans.has("json") || (host !== undefined && !host)) throw panelUsage();
      const chosen = [
        requestId !== undefined,
        collect !== undefined,
        thread !== undefined,
        agents,
        createFriend !== undefined,
        updateFriend !== undefined,
        createGroup !== undefined,
      ].filter(Boolean).length;
      if (chosen > 1) throw panelUsage();
      let action: PanelAction;
      if (requestId !== undefined) {
        if (!requestId || model !== undefined || preset !== undefined || lead !== undefined)
          throw panelUsage();
        if (parsed.positionals.length !== 2) throw panelUsage();
        action = {
          kind: "ask",
          requestId,
          target: parsed.positionals[0]!,
          prompt: parsed.positionals[1]!,
        };
      } else if (collect !== undefined) {
        if (
          parsed.positionals.length !== 0 ||
          model !== undefined ||
          preset !== undefined ||
          lead !== undefined
        )
          throw panelUsage();
        action = { kind: "collect", taskId: positiveId(collect, "task") };
      } else if (thread !== undefined) {
        if (
          parsed.positionals.length !== 0 ||
          model !== undefined ||
          preset !== undefined ||
          lead !== undefined
        )
          throw panelUsage();
        action = { kind: "thread", taskId: positiveId(thread, "task") };
      } else if (agents) {
        if (
          parsed.positionals.length !== 0 ||
          model !== undefined ||
          preset !== undefined ||
          lead !== undefined
        )
          throw panelUsage();
        action = { kind: "agents" };
      } else if (createFriend !== undefined) {
        if (!createFriend || !model || lead !== undefined || parsed.positionals.length !== 2)
          throw panelUsage();
        action = {
          kind: "create-friend",
          name: createFriend,
          model,
          preset,
          description: parsed.positionals[0]!,
          role: parsed.positionals[1]!,
        };
      } else if (updateFriend !== undefined) {
        if (
          !updateFriend ||
          !model ||
          preset !== undefined ||
          lead !== undefined ||
          parsed.positionals.length !== 2
        )
          throw panelUsage();
        action = {
          kind: "update-friend",
          name: updateFriend,
          model,
          description: parsed.positionals[0]!,
          role: parsed.positionals[1]!,
        };
      } else if (createGroup !== undefined) {
        if (
          !createGroup ||
          !lead ||
          model !== undefined ||
          preset !== undefined ||
          parsed.positionals.length !== 1
        )
          throw panelUsage();
        action = {
          kind: "create-group",
          name: createGroup,
          lead,
          members: parsed.positionals[0]!.split(",")
            .map((m) => m.trim())
            .filter(Boolean),
        };
      } else {
        if (
          parsed.positionals.length !== 0 ||
          model !== undefined ||
          preset !== undefined ||
          lead !== undefined
        )
          throw panelUsage();
        action = { kind: "list" };
      }
      return exec(panel(host, action)).pipe(Effect.map((data) => ({ data, text: "" })));
    },
  },
  daemon: daemonCommand("daemon"),
  watch: daemonCommand("watch"),
  init: {
    flags: {},
    help: "init",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "init");
      return exec(Friends.initHome).pipe(
        Effect.map((result) => ({
          data: result,
          text: `Data directory: ${result.home}\nTask database: ${result.ledger}\n${
            result.created.length === 0 ? "Already initialized.\n" : "Initialized.\n"
          }`,
        })),
      );
    },
  },
  models: {
    flags: { values: ["provider"], booleans: ["all"] },
    help: "models",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "models [--provider <id>] [--all]");
      const all = parsed.booleans.has("all");
      return exec(Friends.listModels(parsed.values.get("provider"))).pipe(
        Effect.map((providers) => ({
          data: all ? providers : providers.filter(Friends.isUsable),
          text: formatModels(providers, all),
        })),
      );
    },
  },
  create: {
    flags: { values: ["preset", "role", "role-file", "model", "description"] },
    help: "create",
    run: (parsed, io, exec) => {
      const [friend] = exactly(parsed, 1, "create <name> --model <provider/model> --preset <id>");
      const model = parsed.values.get("model");
      if (model === undefined) throw new UsageError("--model <provider/model> is required");
      const roleFile = parsed.values.get("role-file");
      if (roleFile !== undefined && parsed.values.has("role")) {
        throw new UsageError("use either --role or --role-file, not both");
      }
      const role = roleFile !== undefined ? readRoleFile(io, roleFile) : parsed.values.get("role");
      return exec(
        Friends.createFriend({
          name: friend as string,
          model,
          preset: parsed.values.get("preset"),
          role,
          description: parsed.values.get("description"),
        }),
      ).pipe(
        Effect.map(({ profile, paths }) => ({
          data: { friend: profile, paths },
          text: `Created ${profile.name} (${profile.preset}, ${profile.model}).\nFiles: ${paths.dir}\n`,
        })),
      );
    },
  },
  list: {
    flags: {},
    help: "list",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "list");
      return exec(Friends.listFriends).pipe(
        Effect.map((entries) => ({ data: entries, text: formatFriends(entries) })),
      );
    },
  },
  show: {
    flags: {},
    help: "show",
    run: (parsed, _io, exec) => {
      const [friend] = exactly(parsed, 1, "show <name>");
      return exec(Friends.showFriend(friend as string)).pipe(
        Effect.map(({ profile, paths, sessions }) => {
          const { role, memory, ...config } = profile;
          const entries = memory.split("\n").filter((line) => line.startsWith("- ")).length;
          return {
            data: { friend: config, role, memoryEntries: entries, paths, sessions },
            text: [
              `${config.name}`,
              `  Preset:      ${config.preset}`,
              `  Model:       ${config.model} (new sessions)`,
              `  Description: ${config.description || "-"}`,
              `  Created:     ${config.createdAt}`,
              `  Files:       ${paths.dir}`,
              `  Memory:      ${entries} entr${entries === 1 ? "y" : "ies"}`,
              `  Sessions:    ${sessions === null ? "unknown (task database unavailable)" : sessions.length}`,
              "",
              role.trimEnd(),
              "",
            ].join("\n"),
          };
        }),
      );
    },
  },
  edit: {
    flags: { values: ["file", "role", "role-file"] },
    help: "edit",
    run: (parsed, io, exec) => {
      const [friend] = exactly(parsed, 1, "edit <name> [--file role|memory|config]");
      const roleFile = parsed.values.get("role-file");
      const inline = parsed.values.get("role");
      if (roleFile !== undefined && inline !== undefined) {
        throw new UsageError("use either --role or --role-file, not both");
      }
      if (roleFile !== undefined || inline !== undefined) {
        if (parsed.values.has("file")) throw new UsageError("--file opens an editor; drop --role");
        const role = roleFile !== undefined ? readRoleFile(io, roleFile) : (inline as string);
        return exec(Friends.replaceRole(friend as string, role)).pipe(
          Effect.map((paths) => ({
            data: { friend, role: paths.role },
            text: `Updated the role of ${friend}. It applies to new sessions.\n`,
          })),
        );
      }
      const which = parsed.values.get("file") ?? "role";
      if (which !== "role" && which !== "memory" && which !== "config") {
        throw new UsageError("--file must be role, memory or config");
      }
      const editor = io.env["VISUAL"] || io.env["EDITOR"];
      return exec(Friends.editablePaths(friend as string)).pipe(
        Effect.flatMap(({ paths }) => {
          const path =
            which === "role" ? paths.role : which === "memory" ? paths.memory : paths.config;
          if (!editor || io.openEditor === undefined) {
            return Effect.fail(
              new FriendsError({
                code: "usage",
                message: `no editor: set $EDITOR, or pass --role/--role-file. File: ${path}`,
              }),
            );
          }
          const open = io.openEditor;
          return Effect.tryPromise({
            try: () => open(editor, path),
            catch: (error) =>
              new FriendsError({
                code: "failed",
                message: `cannot run ${editor}: ${String(error)}`,
              }),
          }).pipe(
            Effect.flatMap((status) =>
              status === 0
                ? exec(Friends.showFriend(friend as string)).pipe(
                    Effect.map(() => ({ data: { friend, path }, text: `Saved ${path}.\n` })),
                  )
                : Effect.fail(
                    new FriendsError({
                      code: "failed",
                      message: `${editor} exited with ${status}`,
                    }),
                  ),
            ),
          );
        }),
      );
    },
  },
  set: {
    flags: {},
    help: "set",
    run: (parsed, _io, exec) => {
      const [friend, key, value] = exactly(parsed, 3, "set <name> <key> <value>");
      return exec(Friends.setFriend(friend as string, key as string, value as string)).pipe(
        Effect.map((change) => ({
          data: { friend, ...change },
          text: `${friend}: ${change.key} = ${change.value}${
            change.key === "model" ? " (new sessions only; existing sessions keep their model)" : ""
          }\n`,
        })),
      );
    },
  },
  remember: {
    flags: {},
    help: "remember",
    run: (parsed, _io, exec) => {
      const [friend, ...words] = parsed.positionals;
      if (friend === undefined || words.length === 0) {
        throw new UsageError(`usage: ${NAME} remember <name> <text>`);
      }
      return exec(Friends.remember(friend, words.join(" "))).pipe(
        Effect.map((result) => ({
          data: result,
          text: `${friend} will remember: ${result.entry}\n`,
        })),
      );
    },
  },
  memory: {
    flags: {},
    help: "memory",
    run: (parsed, _io, exec) => {
      const [friend] = exactly(parsed, 1, "memory <name>");
      return exec(Friends.readMemory(friend as string)).pipe(
        Effect.map((result) => ({
          data: result,
          text:
            result.entries.length === 0
              ? `${friend} has no memory entries.\n`
              : `${result.entries.map((e) => `- ${e}`).join("\n")}\n`,
        })),
      );
    },
  },
  group: {
    flags: { values: ["lead", "members"] },
    help: "group",
    run: (parsed, _io, exec) => {
      const [sub, groupName, ...extra] = parsed.positionals;
      if (sub === "list" && groupName === undefined) {
        return exec(Friends.listGroups).pipe(
          Effect.map((entries) => ({ data: entries, text: formatGroups(entries) })),
        );
      }
      if (sub === "show" && groupName !== undefined && extra.length === 0) {
        return exec(Friends.showGroup(groupName)).pipe(
          Effect.map(({ group, path }) => ({
            data: { group, path },
            text: `@${group.name}\n  Lead:    ${group.lead}\n  Members: ${group.members.join(", ")}\n  File:    ${path}\n`,
          })),
        );
      }
      if (sub === "create" && groupName !== undefined && extra.length === 0) {
        const lead = parsed.values.get("lead");
        const members = parsed.values.get("members");
        if (lead === undefined || members === undefined) {
          throw new UsageError("group create needs --lead <friend> and --members <a,b,...>");
        }
        return exec(
          Friends.createGroup({
            name: groupName,
            lead,
            members: members
              .split(",")
              .map((m) => m.trim())
              .filter((m) => m !== ""),
          }),
        ).pipe(
          Effect.map(({ group, path }) => ({
            data: { group, path },
            text: `Created @${group.name}: lead ${group.lead}, members ${group.members.join(", ")}.\nFile: ${path}\n`,
          })),
        );
      }
      throw new UsageError(`usage: ${NAME} group create|list|show ...`);
    },
  },
  notes: {
    flags: {},
    help: "notes",
    run: (parsed, _io, exec) => {
      const [sub, first, ...rest] = parsed.positionals;
      const noteText = (words: readonly string[]) => {
        const text = words.join(" ");
        if (!text.trim()) throw new UsageError(`usage: ${NAME} notes ${sub} ... "<text>"`);
        return text;
      };
      switch (sub) {
        case "list":
        case undefined:
          if (first !== undefined) throw new UsageError(`usage: ${NAME} notes list`);
          return exec(Notes.listNotes).pipe(
            Effect.map((data) => ({
              exitCode: data.entries.some((e) => e._tag === "UnreadableNote") ? 4 : 0,
              data,
              text:
                `${where(data.project)}\n` +
                (data.entries.length === 0
                  ? "No notes. Add one with 'gettomo notes add \"<text>\"'.\n"
                  : data.entries
                      .map((e) =>
                        e._tag === "Note"
                          ? `#${e.note.id}  ${e.note.text.replace(/\s+/g, " ")}`
                          : `#${e.id}  unreadable (${e.problem}); kept. Restore the database or remove this note with notes remove.`,
                      )
                      .join("\n") + "\n"),
            })),
          );
        case "add":
          return exec(Notes.addNote(noteText([first ?? "", ...rest].filter(Boolean)))).pipe(
            Effect.map((data) => ({
              data,
              text: `Added note #${data.note.id} to ${where(data.project).toLowerCase()}. New sessions in this project receive it as context.\n`,
            })),
          );
        case "show": {
          if (rest.length) throw new UsageError(`usage: ${NAME} notes show <id>`);
          return exec(Notes.showNote(positiveId(first, "<id>"))).pipe(
            Effect.map((data) => ({ data, text: `#${data.note.id}  ${data.note.text}\n` })),
          );
        }
        case "update":
          return exec(Notes.updateNote(positiveId(first, "<id>"), noteText(rest))).pipe(
            Effect.map((data) => ({ data, text: `Updated note #${data.note.id}.\n` })),
          );
        case "remove": {
          if (rest.length) throw new UsageError(`usage: ${NAME} notes remove <id>`);
          return exec(Notes.removeNote(positiveId(first, "<id>"))).pipe(
            Effect.map((data) => ({ data, text: `Removed note #${data.removed}.\n` })),
          );
        }
        default:
          throw new UsageError(`usage: ${NAME} notes list|add|show|update|remove ...`);
      }
    },
  },
  deliver: {
    flags: { values: ["approve", "base", "remote", "branch", "title"], lists: ["check"] },
    help: "deliver",
    run: (parsed, io, exec) => {
      const [sub, first, ...rest] = parsed.positionals;
      if ((sub !== "preview" && sub !== "publish") || rest.length)
        throw new UsageError(`usage: ${NAME} deliver preview|publish <task> --check "<command>"`);
      const id = positiveId(first, "<task>");
      const approval = parsed.values.get("approve");
      if (sub === "publish" && !approval)
        throw new UsageError(
          `deliver publish needs --approve <code> from '${NAME} deliver preview ${id}'`,
        );
      if (sub === "preview" && approval !== undefined)
        throw new UsageError("--approve only applies to deliver publish");
      return exec(Friends.deliverable(id)).pipe(
        Effect.flatMap(({ task, workspace }) =>
          Effect.try({
            try: () => {
              const request = {
                task,
                workspace,
                checks: parsed.lists.get("check") ?? [],
                base: parsed.values.get("base"),
                remote: parsed.values.get("remote"),
                branch: parsed.values.get("branch"),
                title: parsed.values.get("title"),
                env: io.env,
                evidence: join(dataHome(parsed, io), "deliveries"),
              };
              if (sub === "preview") {
                const preview = previewDelivery(request);
                return { data: preview, text: formatDelivery(preview) };
              }
              const result = publishDelivery(request, approval!);
              return {
                data: result,
                text:
                  `Checks passed on ${result.commit.slice(0, 12)}: ${result.checks.map((c) => c.command).join("; ")} (the pull request names only their digest)\n` +
                  `Branch ${result.preview.branch} on ${result.preview.repo}: ${result.push === "created" ? "pushed" : "already pushed"}.\n` +
                  `Pull request #${result.pr.number} ${result.pr.action === "created" ? "opened" : "already open"}: ${result.pr.url}\n` +
                  "Review and merge it on GitHub; gettomo never merges.\n",
              };
            },
            catch: (error) =>
              error instanceof FriendsError
                ? error
                : new FriendsError({ code: "failed", message: String(error) }),
          }),
        ),
      );
    },
  },
  run: {
    flags: { values: ["limit", "request-id", "to"] },
    help: "run",
    run: (parsed, _io, exec) => {
      const [sub, first, ...rest] = parsed.positionals;
      const extra = (allowed: string[]) => {
        for (const flag of ["limit", "request-id", "to"])
          if (parsed.values.has(flag) && !allowed.includes(flag))
            throw new UsageError(`--${flag} does not apply to run ${sub}`);
      };
      const show = (id: number) =>
        exec(Runs.runView(id)).pipe(Effect.map((view) => ({ data: view, text: formatRun(view) })));
      switch (sub) {
        case "add": {
          extra(["limit", "request-id"]);
          if (!first || !rest.length)
            throw new UsageError(`usage: ${NAME} run add @group "<prompt>" [--limit N]`);
          return exec(
            Runs.submitRun({
              group: first,
              prompt: rest.join(" "),
              limit: limitOption(parsed),
              requestId: parsed.values.get("request-id"),
            }),
          ).pipe(
            Effect.map((added) => ({
              data: added,
              text:
                (added._tag === "Existing" ? "Already queued as" : "Queued") +
                ` run #${added.run.id} for @${added.run.group} (limit ${added.run.limit}, ${added.run.state}).\n` +
                `The daemon starts it; or run '${NAME} run step ${added.run.id}'. Progress: '${NAME} run show ${added.run.id}'.\n`,
            })),
          );
        }
        case "list":
          extra([]);
          if (first !== undefined) throw new UsageError(`usage: ${NAME} run list`);
          return exec(Runs.listRuns).pipe(
            Effect.map((entries) => ({ data: entries, text: formatRuns(entries) })),
          );
        case "show":
        case "step": {
          extra([]);
          if (rest.length) throw new UsageError(`usage: ${NAME} run ${sub} <run>`);
          const id = positiveId(first, "<run>");
          if (sub === "show") return show(id);
          return exec(Runs.stepRun(id, 1000)).pipe(Effect.flatMap(() => show(id)));
        }
        case "cancel": {
          extra([]);
          if (rest.length > 1) throw new UsageError(`usage: ${NAME} run cancel <run> [<member>]`);
          const id = positiveId(first, "<run>");
          return exec(Runs.cancelRun(id, rest[0])).pipe(
            Effect.map((result) => ({
              data: result,
              text:
                `Run #${id}: ${result.run.state}. ` +
                (result.cancelled.length
                  ? `Cancelled unsent assignment${result.cancelled.length === 1 ? "" : "s"} ${result.cancelled.map((o) => "#" + o).join(", ")}. `
                  : "") +
                (result.kept.filter((k) => k.state !== "cancelled").length
                  ? "Already sent work keeps running: " +
                    result.kept
                      .filter((k) => k.state !== "cancelled")
                      .map((k) => `${k.member} ${k.taskId ? "#" + k.taskId : ""} ${k.state}`.trim())
                      .join(", ") +
                    "."
                  : "") +
                "\n",
            })),
          );
        }
        case "retry": {
          extra(["to", "request-id"]);
          if (!first || rest.length !== 1)
            throw new UsageError(
              `usage: ${NAME} run retry <run> <member> [--to <friend>] [--request-id <id>]`,
            );
          const id = positiveId(first, "<run>");
          return exec(
            Runs.retryRun(id, rest[0]!, parsed.values.get("to"), parsed.values.get("request-id")),
          ).pipe(
            Effect.map((result) => ({
              exitCode: result.result.error ? exitCodeFor(result.result.error.code) : 0,
              data: result,
              text: `Run #${id}: retried task #${result.retried} as task #${result.result.task.id} → ${result.member} (${result.result.task.status}).\n`,
              stderr: result.result.error ? `${NAME}: ${result.result.error.message}\n` : "",
            })),
          );
        }
        default:
          throw new UsageError(`usage: ${NAME} run add|list|show|step|cancel|retry ...`);
      }
    },
  },
  ask: {
    flags: {
      values: ["request-id", "timeout", "limit"],
      booleans: ["no-wait", "reuse", "edit"],
    },
    help: "ask",
    run: (parsed, _io, exec) => {
      const [target, ...words] = parsed.positionals;
      if (target === undefined || words.length === 0) {
        throw new UsageError(`usage: ${NAME} ask <friend|@group> <prompt>`);
      }
      return exec(
        Friends.ask({
          reuse: parsed.booleans.has("reuse"),
          edit: parsed.booleans.has("edit"),
          target,
          prompt: words.join(" "),
          requestId: parsed.values.get("request-id"),
          ...waitOptions(parsed),
        }),
      ).pipe(Effect.map(turnOutput));
    },
  },
  tasks: {
    flags: {},
    help: "tasks",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "tasks");
      return exec(Friends.listTasks).pipe(
        Effect.map((entries) => ({ data: entries, text: formatTasks(entries) })),
      );
    },
  },
  task: {
    flags: {},
    help: "task",
    run: (parsed, _io, exec) => {
      const [id] = exactly(parsed, 1, "task <id>");
      return exec(Friends.taskDetail(positiveId(id, "<id>"))).pipe(
        Effect.map((detail) => ({ data: detail, text: formatTaskDetail(detail) })),
      );
    },
  },
  sessions: directoryCommand(false),
  inbox: directoryCommand(true),
  suggest: {
    flags: {},
    help: "suggest",
    run: (parsed, _io, exec) =>
      exec(suggestWork(parsed.positionals.join(" "))).pipe(
        Effect.map((data) => ({
          data,
          text:
            [
              data.reason,
              ...(data.decision === "session"
                ? [
                    "Continue with gettomo resume " +
                      data.taskId +
                      " <prompt> (" +
                      data.friend +
                      ")",
                  ]
                : data.decision === "friend"
                  ? ["Start with gettomo ask " + data.friend + " <prompt>"]
                  : data.taskId
                    ? ["Inspect with gettomo task " + data.taskId]
                    : []),
            ].join("\n") + "\n",
        })),
      ),
  },
  briefing: {
    flags: {},
    help: "briefing",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "briefing");
      return exec(dailyBriefing).pipe(
        Effect.map((data) => ({ data, text: briefingText(data) + "\n" })),
      );
    },
  },
  route: {
    flags: { values: ["request-id", "timeout"], booleans: ["send", "no-wait"] },
    help: "route",
    run: (parsed, _io, exec) => {
      const [target, ...words] = parsed.positionals;
      const prompt = words.join(" ");
      if (!target || !prompt.trim())
        throw new UsageError("usage: gettomo route <friend|@group> <prompt> [--send]");
      if (parsed.booleans.has("send"))
        return exec(
          Friends.route({
            target,
            prompt,
            requestId: parsed.values.get("request-id"),
            ...waitOptions(parsed),
          }),
        ).pipe(Effect.map(turnOutput));
      if (
        parsed.values.has("request-id") ||
        parsed.values.has("timeout") ||
        parsed.booleans.has("no-wait")
      )
        throw new UsageError("delivery options require --send");
      return exec(planRoute(target, prompt)).pipe(
        Effect.map((plan) => ({ data: plan, text: formatRoute(plan) })),
      );
    },
  },
  resume: {
    flags: { values: ["request-id", "timeout", "limit"], booleans: ["no-wait", "edit"] },
    help: "resume",
    run: (parsed, _io, exec) => {
      const [id, ...words] = parsed.positionals;
      return exec(
        Friends.resume({
          taskId: positiveId(id, "<id>"),
          prompt: words.length === 0 ? undefined : words.join(" "),
          edit: parsed.booleans.has("edit"),
          requestId: parsed.values.get("request-id"),
          ...waitOptions(parsed),
        }),
      ).pipe(Effect.map(turnOutput));
    },
  },
  link: {
    flags: { values: ["agent"] },
    help: "link",
    run: (parsed, _io, exec) => {
      const [target] = exactly(parsed, 1, "link <friend|task-id> --agent <id>");
      const agent = parsed.values.get("agent");
      if (agent === undefined) throw new UsageError("--agent <id> is required");
      if ((target as string).startsWith("@")) {
        throw new UsageError("link a session to one friend, not a group");
      }
      if (/^[0-9]+$/.test(target as string)) {
        return exec(Friends.link(positiveId(target, "<task-id>"), agent)).pipe(
          Effect.map(({ task, session }) => ({
            data: { task, session },
            text: `Task #${task.id} is linked to session ${session.agentId} on ${session.host} (${task.status}).\nRun '${NAME} resume ${task.id}' to wait for it or follow up.\n`,
          })),
        );
      }
      return exec(Friends.attach(target as string, agent)).pipe(
        Effect.map(({ task, session, delivery }) => ({
          data: { task, session, delivery },
          text:
            delivery === "already-sent"
              ? `Session ${agent} is already tracked as task #${task.id}.\n`
              : `Task #${task.id} now tracks session ${agent} for ${task.friend} (${session?.model ?? "unknown model"}, host ${task.host}). Nothing was sent.\nRun '${NAME} resume ${task.id}' to wait for its reply, or '${NAME} resume ${task.id} "<prompt>"' to follow up.\n`,
        })),
      );
    },
  },
};

const formatDelivery = (p: DeliveryPreview) => {
  const lines = [
    `Task #${p.task} by ${p.friend}`,
    `  Repository: github.com/${p.repo} (remote ${p.remote})`,
    `  Base:       ${p.base} at ${p.baseHead.slice(0, 12)}; the work starts from ${p.from.slice(0, 12)}`,
    `  Branch:     ${p.branch}${p.remoteBranch ? ` (exists at ${p.remoteBranch.slice(0, 12)})` : " (new)"}`,
    `  Title:      ${p.title}`,
    `  Worktree:   ${p.worktree}`,
    `  Checks:     ${p.checks.join("; ")}`,
    ...p.pullRequests.map(
      (pr) => `  Pull request #${pr.number} (${pr.state.toLowerCase()}): ${pr.url}`,
    ),
    "",
    `Files to publish (${p.files.length}):`,
    ...p.files.map((f) => `  ${f.status}  ${f.path}`),
  ];
  if (p.excluded.length)
    lines.push(
      "",
      "Kept out (stay in the worktree):",
      ...p.excluded.map((e) => `  ${e.path}  (${e.reason})`),
    );
  if (p.ignored.length)
    lines.push(
      "",
      "Ignored by Git (stay in the worktree):",
      ...p.ignored.map((path) => `  ${path}`),
    );
  lines.push(
    "",
    p.stat,
    "",
    `Approval code: ${p.approval}`,
    `Publish with the same options plus --approve ${p.approval}`,
    "",
  );
  return lines.join("\n");
};

const where = (project: { label: string }) => `Project ${project.label}`;

const readRoleFile = (io: CliIo, path: string): string => {
  try {
    return readFileSync(resolve(io.cwd, path), "utf8");
  } catch (error) {
    throw new UsageError(`cannot read --role-file ${path}: ${(error as Error).message}`);
  }
};

/** Parses arguments and returns output without writing to the process, so tests can call it. */
const runCommand = async (
  argv: ReadonlyArray<string>,
  io: CliIo = { env: {}, cwd: "." },
): Promise<CliResult> => {
  const [first, ...rest] = argv;
  if (first === undefined || first === "-h" || first === "--help") {
    return rest.length === 0
      ? { exitCode: 0, stdout: helpText(), stderr: "" }
      : usageError(`unexpected argument: ${rest[0]}`);
  }
  if (first === "-v" || first === "--version") {
    return rest.length === 0
      ? { exitCode: 0, stdout: `${version}\n`, stderr: "" }
      : usageError(`unexpected argument: ${rest[0]}`);
  }
  if (first === "help") {
    if (rest.length === 0) return { exitCode: 0, stdout: helpText(), stderr: "" };
    const text = rest.length === 1 ? helpFor(rest[0] as string) : undefined;
    return text === undefined
      ? usageError(`no help for: ${rest.join(" ")}`)
      : { exitCode: 0, stdout: text, stderr: "" };
  }
  const command = commandTable[first];
  if (command === undefined && first !== "setup") {
    return usageError(
      first.startsWith("-") ? `unknown option: ${first}` : `unknown command: ${first}`,
    );
  }
  let parsed: Parsed;
  try {
    parsed = parseArgs(rest, command?.flags ?? setupFlags);
  } catch (error) {
    if (error instanceof UsageError) {
      const message =
        first === "panel"
          ? sanitizePanelError(new FriendsError({ code: "usage", message: error.message })).message
          : error.message;
      return usageError(message, rest.includes("--json"));
    }
    throw error;
  }
  const json = parsed.booleans.has("json");
  if (parsed.booleans.has("help")) {
    return { exitCode: 0, stdout: helpFor(command?.help ?? "setup") ?? helpText(), stderr: "" };
  }
  let context: Context | undefined;
  try {
    const network = networks.find((candidate) => candidate === first);
    const channelSetup = network !== undefined && parsed.positionals[0] === "setup";
    if (
      network &&
      !channelSetup &&
      (["non-interactive", "yes", "replace"].some((flag) => parsed.booleans.has(flag)) ||
        parsed.lists.has("bind"))
    )
      throw new UsageError("Setup options require gettomo " + network + " setup.");
    if (
      channelSetup &&
      (parsed.booleans.has("share-results") ||
        parsed.values.has("friend") ||
        parsed.values.has("activity"))
    )
      throw new UsageError("Channel setup creates status-only primary bot bindings.");
    const onboarding = first === "setup" || channelSetup;
    if (onboarding)
      exactly(parsed, channelSetup ? 1 : 0, channelSetup ? network + " setup" : "setup");
    const interactive = onboarding && !nonInteractiveSetup(parsed, io);
    const prompts = interactive
      ? (io.prompts ??
        createPromptDriver(
          process.stdin,
          io.write ?? ((text) => process.stdout.write(text)),
          io.env,
        ))
      : undefined;
    context = makeContext(parsed, io, undefined, first === "setup");
    const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
      Effect.provide(program, context!.layer);
    if (first === "setup" || (network && channelSetup)) {
      const execute = executor(exec);
      const output: Output =
        first === "setup"
          ? await setupHome(
              parsed,
              io,
              execute,
              async (selected) => {
                await context!.close();
                context = undefined;
                context = makeContext(parsed, io, selected);
                return execute;
              },
              prompts,
            )
          : await setupChannel(network!, parsed, io, execute, prompts);
      return {
        exitCode: 0,
        stdout: json ? toJson(output.data) : output.text,
        stderr: output.stderr ?? "",
      };
    }
    const program = Effect.suspend(() => {
      try {
        return command!.run(parsed, io, exec, context!.reset);
      } catch (error) {
        if (error instanceof UsageError) {
          return Effect.fail(new FriendsError({ code: "usage", message: error.message }));
        }
        throw error;
      }
    });
    // One process, one connection, and no overlapping directory reads.
    if (parsed.booleans.has("watch") && io.publish && (first === "sessions" || first === "inbox")) {
      let previous = "";
      for (;;) {
        const sample = await Effect.runPromise(Effect.result(program));
        if (sample._tag === "Failure") return failure(sample.failure, json);
        const line = json ? JSON.stringify(sample.success.data) + "\n" : sample.success.text;
        if (line !== previous) io.publish(line);
        previous = line;
        await new Promise((done) => setTimeout(done, 5000));
      }
    }
    const result = await Effect.runPromise(Effect.result(program));
    if (result._tag === "Failure") {
      const error = first === "panel" ? sanitizePanelError(result.failure) : result.failure;
      return error.code === "usage" ? usageError(error.message, json) : failure(error, json);
    }
    const output = result.success;
    return {
      exitCode: output.exitCode ?? 0,
      stdout: json ? toJson(output.data) : output.text,
      stderr: output.stderr ?? "",
    };
  } catch (error) {
    if (error instanceof SetupCancelledError)
      return failure(new FriendsError({ code: "failed", message: "Setup cancelled." }), json);
    if (error instanceof UsageError || (error instanceof FriendsError && error.code === "usage")) {
      const message =
        first === "panel"
          ? sanitizePanelError(new FriendsError({ code: "usage", message: error.message })).message
          : error.message;
      return usageError(message, json);
    }
    if (error instanceof FriendsError)
      return failure(first === "panel" ? sanitizePanelError(error) : error, json);
    throw error;
  } finally {
    await context?.close();
  }
};

/** Capture incremental stderr for callers that don't supply a stream. */
export const run = async (
  argv: ReadonlyArray<string>,
  io: CliIo = { env: {}, cwd: "." },
): Promise<CliResult> => {
  if (io.writeError) return runCommand(argv, io);
  let stderr = "";
  const result = await runCommand(argv, {
    ...io,
    writeError: (text) => {
      stderr += text;
    },
  });
  return { ...result, stderr: stderr + result.stderr };
};
