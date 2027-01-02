import { experimentalEnabled, experimental, experimentalMessage } from "./experimental.ts";
import { monitorCommand } from "./commands-monitor.ts";
import { pluginCommand, action as pluginAction } from "./plugins.ts";
import { descriptor as channels } from "@gettomo/channels";
import { type AdapterDescriptor, FriendsError, retiredRuntime, orcaRemoved } from "@gettomo/core";
import { descriptor as runtimes } from "@gettomo/runtimes";
import { descriptor as storage, installSkill } from "@gettomo/storage";
import { Effect } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { type FlagSpec, type Parsed, parseArgs, UsageError } from "./args.ts";
import { bundledSkills } from "./bundled-skills.ts";
import { helpFor, mainHelp, NAME, styleHelp } from "./help.ts";
import { networks, nonInteractiveSetup, setupChannel } from "./onboarding/channel-setup.ts";
import { createPromptDriver, SetupCancelledError } from "./onboarding/prompts.ts";
import { resolveRuntime, setupHome } from "./onboarding/setup.ts";
import { sanitizePanelError } from "./panel.ts";
import { type ColorFlag, ColorFlagError, parseColorFlag, resolveTheme } from "./theme.ts";
import {
  type CliExecute,
  type CliIo,
  type CliResult,
  type Command,
  type Context,
  dataHome,
  exactly,
  executor,
  failure,
  hasJsonBeforeDoubleDash,
  makeContext,
  type Output,
  parseSpecialArgs,
  peekColorFlag,
  type Services,
  toJson,
  usageError,
} from "./cli-context.ts";
import {
  bridgeCommand,
  channelCommand,
  activityCommand,
  directoryCommand,
  panelCommand,
  rpcCommand,
} from "./commands-ops.ts";
import { runMcp } from "./mcp.ts";
import { runRpc } from "./rpc.ts";
import { rosterCommands } from "./commands-roster.ts";
import { evaluationCommands } from "./commands-evaluation.ts";
import { workCommands } from "./commands-work.ts";

export type { CliExecute, CliIo, CliResult };

export const name = NAME;
export const version: string = packageJson.version;
export const adapterPackages: ReadonlyArray<AdapterDescriptor> = [runtimes, storage, channels];

export const helpText = (): string => mainHelp(version);

const setupFlags: FlagSpec = {
  booleans: ["non-interactive", "yes", "start-daemon"],
  values: ["herdr-session", "model", "avatar-style"],
};

const commandTable: Record<string, Command> = {
  plugin: pluginCommand,
  slack: channelCommand("slack"),
  discord: channelCommand("discord"),
  panel: panelCommand,
  rpc: rpcCommand,
  mcp: { ...rpcCommand, help: "mcp" },
  monitor: monitorCommand,
  bridge: bridgeCommand("bridge"),
  daemon: bridgeCommand("daemon"),
  activity: activityCommand,
  sessions: directoryCommand(false),
  inbox: directoryCommand(true),
  ...rosterCommands,
  ...workCommands,
  ...evaluationCommands,
};

const runCommand = async (
  argv: ReadonlyArray<string>,
  io: CliIo = { env: {}, cwd: "." },
): Promise<CliResult> => {
  const stdoutTTY = io.stdoutTTY ?? io.isTTY ?? false;
  const stderrTTY = io.stderrTTY ?? io.isTTY ?? false;
  const defaultStderrTheme = resolveTheme({
    env: io.env,
    isTTY: stderrTTY,
    flag: peekColorFlag(argv),
    json: hasJsonBeforeDoubleDash(argv),
  });

  let normalizedArgv = argv;
  if (argv[0] === "--color" && argv.length >= 3) {
    normalizedArgv = [argv[2]!, "--color", argv[1]!, ...argv.slice(3)];
  } else if (argv[0]?.startsWith("--color=") && argv.length >= 2) {
    normalizedArgv = [argv[1]!, argv[0], ...argv.slice(2)];
  }

  const [first, ...rest] = normalizedArgv;
  if (first === "telegram")
    return {
      exitCode: 2,
      stdout: "",
      stderr: "Telegram support was removed in 0.7.0. Run gettomo slack setup.\n",
    };
  if (
    first === undefined ||
    first === "-h" ||
    first === "--help" ||
    first === "--color" ||
    first?.startsWith("--color=")
  ) {
    try {
      const special = parseSpecialArgs(
        first === undefined || first === "-h" || first === "--help" ? rest : normalizedArgv,
      );
      const stdoutTheme = resolveTheme({
        env: io.env,
        isTTY: stdoutTTY,
        flag: special.colorFlag,
      });
      const stderrTheme = resolveTheme({
        env: io.env,
        isTTY: stderrTTY,
        flag: special.colorFlag,
      });
      return special.positionals.length === 0
        ? { exitCode: 0, stdout: styleHelp(helpText(), stdoutTheme), stderr: "" }
        : usageError(`unexpected argument: ${special.positionals[0]}`, false, stderrTheme);
    } catch (error) {
      if (error instanceof UsageError || error instanceof ColorFlagError) {
        return usageError(error.message, false, defaultStderrTheme);
      }
      throw error;
    }
  }
  if (first === "-v" || first === "--version") {
    try {
      const special = parseSpecialArgs(rest);
      const stderrTheme = resolveTheme({
        env: io.env,
        isTTY: stderrTTY,
        flag: special.colorFlag,
      });
      return special.positionals.length === 0
        ? { exitCode: 0, stdout: `${version}\n`, stderr: "" }
        : usageError(`unexpected argument: ${special.positionals[0]}`, false, stderrTheme);
    } catch (error) {
      if (error instanceof UsageError || error instanceof ColorFlagError) {
        return usageError(error.message, false, defaultStderrTheme);
      }
      throw error;
    }
  }
  if (first === "help") {
    try {
      const special = parseSpecialArgs(rest);
      const stdoutTheme = resolveTheme({
        env: io.env,
        isTTY: stdoutTTY,
        flag: special.colorFlag,
      });
      const stderrTheme = resolveTheme({
        env: io.env,
        isTTY: stderrTTY,
        flag: special.colorFlag,
      });
      if (special.positionals.length === 0) {
        return { exitCode: 0, stdout: styleHelp(helpText(), stdoutTheme), stderr: "" };
      }
      const text =
        special.positionals.length === 1 ? helpFor(special.positionals[0] as string) : undefined;
      return text === undefined
        ? usageError(`no help for: ${special.positionals.join(" ")}`, false, stderrTheme)
        : { exitCode: 0, stdout: styleHelp(text, stdoutTheme), stderr: "" };
    } catch (error) {
      if (error instanceof UsageError || error instanceof ColorFlagError) {
        return usageError(error.message, false, defaultStderrTheme);
      }
      throw error;
    }
  }
  const command = commandTable[first];
  if (command === undefined && first !== "setup" && first !== "skill") {
    return usageError(
      first.startsWith("-") ? `unknown option: ${first}` : `unknown command: ${first}`,
      false,
      defaultStderrTheme,
    );
  }
  const blocked =
    (first === experimental.mcp || first === experimental.discord) &&
    !experimentalEnabled(io.env, first)
      ? first
      : undefined;
  const serve = first === experimental.mcp ? runMcp : first === "rpc" ? runRpc : undefined;
  let parsed: Parsed;
  let colorFlag: ColorFlag | undefined;
  try {
    parsed = parseArgs(rest, command?.flags ?? (first === "setup" ? setupFlags : {}));
    if (blocked && !parsed.booleans.has("help")) throw new UsageError(experimentalMessage[blocked]);
    colorFlag = parseColorFlag(parsed.values.get("color"));
  } catch (error) {
    // MCP stdout belongs to the protocol, even if a client passes --json.
    if (blocked)
      return usageError(
        experimentalMessage[blocked],
        blocked !== experimental.mcp && hasJsonBeforeDoubleDash(rest),
        defaultStderrTheme,
      );
    if (
      serve &&
      (error instanceof UsageError ||
        error instanceof ColorFlagError ||
        error instanceof FriendsError)
    ) {
      const startupError =
        error instanceof FriendsError
          ? error
          : new FriendsError({ code: "usage", message: error.message });
      await serve({
        hostId: undefined,
        io,
        startupError,
        exec: () => Effect.fail(startupError),
        reset: async () => {},
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (error instanceof UsageError || error instanceof ColorFlagError) {
      const hasJson = hasJsonBeforeDoubleDash(rest);
      const errTheme = resolveTheme({
        env: io.env,
        isTTY: stderrTTY,
        flag: peekColorFlag(rest),
        json: hasJson,
      });
      const message =
        first === "panel" || first === "activity"
          ? sanitizePanelError(new FriendsError({ code: "usage", message: error.message }), first)
              .message
          : error.message;
      return usageError(message, hasJson, errTheme);
    }
    throw error;
  }
  const json = parsed.booleans.has("json");
  const stdoutTheme = resolveTheme({ env: io.env, isTTY: stdoutTTY, flag: colorFlag, json });
  const stderrTheme = resolveTheme({ env: io.env, isTTY: stderrTTY, flag: colorFlag, json });
  if (parsed.booleans.has("help")) {
    return {
      exitCode: 0,
      stdout: styleHelp(helpFor(command?.help ?? first) ?? helpText(), stdoutTheme),
      stderr: "",
    };
  }
  let context: Context | undefined;
  try {
    if (
      first === "plugin" &&
      parsed.positionals[0] === pluginAction.enable &&
      parsed.values
        .get("channels")
        ?.split(",")
        .some((channel) => channel.trim() === experimental.discord) &&
      !experimentalEnabled(io.env, experimental.discord)
    )
      throw new UsageError(experimentalMessage.discord);
    // Reject explicit selection before reading stdin or prompting for setup.
    if (resolveRuntime(parsed, io, null) === retiredRuntime.orca) throw new UsageError(orcaRemoved);
    if (first === "skill") {
      const [verb, selected] = exactly(parsed, 2, "skill install <name>");
      const skill = bundledSkills.find((entry) => entry.name === selected);
      if (verb !== "install" || !skill)
        throw new UsageError("Choose one bundled skill. Run 'gettomo skill --help' for names.");
      const result = installSkill(dataHome(parsed, io), skill.name, skill.source);
      const text = `${result.installed ? "Installed" : "Already installed"} ${skill.name}. Teammate access is unchanged.\n`;
      return { exitCode: 0, stdout: json ? toJson(result) : text, stderr: "" };
    }
    if ((first === "ask" || first === "resume") && parsed.booleans.has("stdin")) {
      if (!io.stdin || parsed.positionals.length !== 1)
        return usageError(
          (first === "ask" ? "Use ask <teammate>" : "Use resume <id>") +
            " --stdin without a prompt argument.",
          json,
          stderrTheme,
        );
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of io.stdin) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 256 * 1024) return usageError("Prompt exceeds 256 KiB.", json, stderrTheme);
        parts.push(bytes);
      }
      parsed = {
        ...parsed,
        positionals: [...parsed.positionals, Buffer.concat(parts).toString("utf8")],
      };
    }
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
    if (serve) {
      exactly(parsed, 0, first);
      if (parsed.values.get("host-id") === "") {
        throw new UsageError("option --host-id needs a value");
      }
    }
    const interactive = onboarding && !nonInteractiveSetup(parsed, io);
    const prompts = interactive
      ? (io.prompts ??
        createPromptDriver(
          process.stdin,
          io.write ?? ((text) => process.stdout.write(text)),
          io.env,
          colorFlag,
        ))
      : undefined;
    context = makeContext(
      parsed,
      io,
      undefined,
      first === "setup",
      first === "activity" || first === "optimize",
      first === "bridge" || first === "daemon",
    );
    const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
      Effect.provide(program, context!.layer);
    if (serve) {
      await serve({
        hostId: parsed.values.get("host-id"),
        io,
        exec,
        reset: context.reset,
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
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
        return command!.run(parsed, io, exec, context!.reset, {
          stdout: stdoutTheme,
          stderr: stderrTheme,
        });
      } catch (error) {
        if (error instanceof UsageError) {
          return Effect.fail(new FriendsError({ code: "usage", message: error.message }));
        }
        throw error;
      }
    });
    // One process, one connection, and no overlapping directory reads.
    if (
      parsed.booleans.has("watch") &&
      io.publish &&
      (first === "sessions" || first === "inbox" || first === "activity")
    ) {
      let previous = "";
      for (;;) {
        const sample = await Effect.runPromise(Effect.result(program));
        if (sample._tag === "Failure")
          return failure(
            first === "activity" ? sanitizePanelError(sample.failure, first) : sample.failure,
            json,
            stderrTheme,
          );
        const line = json ? JSON.stringify(sample.success.data) + "\n" : sample.success.text;
        if (line !== previous) io.publish(line);
        previous = line;
        await new Promise((done) => setTimeout(done, 5000));
      }
    }
    const result = await Effect.runPromise(Effect.result(program));
    if (result._tag === "Failure") {
      const error =
        first === "panel" || first === "activity"
          ? sanitizePanelError(result.failure, first)
          : result.failure;
      return error.code === "usage"
        ? usageError(error.message, json, stderrTheme)
        : failure(error, json, stderrTheme);
    }
    const output = result.success;
    return {
      exitCode: output.exitCode ?? 0,
      stdout: json ? toJson(output.data) : output.text,
      stderr: output.stderr ?? "",
    };
  } catch (error) {
    if (serve && (error instanceof UsageError || error instanceof FriendsError)) {
      const startupError =
        error instanceof FriendsError
          ? error
          : new FriendsError({ code: "usage", message: error.message });
      await serve({
        hostId: undefined,
        io,
        startupError,
        exec: () => Effect.fail(startupError),
        reset: async () => {},
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (error instanceof SetupCancelledError)
      return failure(
        new FriendsError({ code: "failed", message: "Setup cancelled." }),
        json,
        stderrTheme,
      );
    if (error instanceof UsageError || (error instanceof FriendsError && error.code === "usage")) {
      const message =
        first === "panel" || first === "activity"
          ? sanitizePanelError(new FriendsError({ code: "usage", message: error.message }), first)
              .message
          : error.message;
      return usageError(message, json, stderrTheme);
    }
    if (error instanceof FriendsError) {
      const safe =
        first === "panel" || first === "rpc" || first === "activity"
          ? sanitizePanelError(error, first)
          : error;
      return failure(safe, json, stderrTheme);
    }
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
