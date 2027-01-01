import { makeCheckRunner } from "@gettomo/daemon";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gettomoEnv, type Environment } from "@gettomo/platform";
import {
  AgentRuntime,
  retiredRuntime,
  orcaRemoved,
  runtimeName,
  exitCodeFor,
  FriendRegistry,
  FriendsError,
  type HomeConfig,
  HostEnv,
  Ledger,
  PASEO_URL_REQUIREMENT,
  ProjectNotes,
  RunQueue,
  MonitorStore,
  CheckRunner,
  type TurnReport,
} from "@gettomo/core";
import {
  isTerminalHost,
  isValidPaseoUrl,
  makeAlmaRuntime,
  makePaseoRuntime,
  makeScriptedRuntime,
  makeTerminalRuntime,
} from "@gettomo/runtimes";
import {
  makeFileRegistry,
  makeProjectNotes,
  makeRunQueue,
  makeMonitorStore,
  makeSqliteLedger,
  readHomeConfigSync,
} from "@gettomo/storage";
import { Effect, Layer } from "effect";
import { type FlagSpec, type Parsed, UsageError } from "./args.ts";
import { formatTurn } from "./format.ts";
import { NAME } from "./help.ts";
import { type PromptDriver } from "./onboarding/prompts.ts";
import { resolvePaseoUrl, resolveRuntime } from "./onboarding/setup.ts";
import {
  type ColorFlag,
  formatElapsed,
  inline as inlineText,
  parseColorFlag,
  plainTheme,
  sanitizeTerminalText,
  type Theme,
} from "./theme.ts";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliIo {
  readonly env: Environment;
  readonly cwd: string;
  readonly entry?: string;
  readonly stdin?: AsyncIterable<Uint8Array | string> | undefined;
  readonly isTTY?: boolean;
  readonly stdoutTTY?: boolean;
  readonly stderrTTY?: boolean;
  readonly write?: (text: string) => void;
  readonly writeLine?: ((line: string) => Promise<boolean>) | undefined;
  readonly writeError?: (text: string) => void;
  readonly prompts?: PromptDriver;
  readonly openUrl?: (url: string) => Promise<boolean>;
  readonly copyText?: (text: string) => Promise<boolean>;
  /** Opens a file in an interactive editor and resolves with its exit status. */
  readonly publish?: (snapshot: string) => void;
  readonly openEditor?: (editor: string, path: string) => Promise<number>;
}

export type Services =
  | FriendRegistry
  | Ledger
  | AgentRuntime
  | HostEnv
  | RunQueue
  | MonitorStore
  | CheckRunner
  | ProjectNotes;

export interface Context {
  readonly layer: Layer.Layer<Services>;
  readonly reset: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface Output {
  readonly exitCode?: number;
  readonly data: unknown;
  readonly text: string;
  readonly stderr?: string;
}

const DEFAULT_TIMEOUT_S = 600;

export const dataHome = (parsed: Parsed, io: CliIo) => {
  const defaultHome = io.env["HOME"];
  const configured =
    parsed.values.get("home") ??
    gettomoEnv(io.env, "HOME") ??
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

export const makeContext = (
  parsed: Parsed,
  io: CliIo,
  selected?: HomeConfig,
  initialSetup = false,
  readonly = false,
  bridge = false,
): Context => {
  const home = dataHome(parsed, io);
  const homeConfig = readHomeConfigSync(home);
  // Setup preflight only reads local stores. The wizard chooses the runtime before any dispatch.
  const defaults = initialSetup && homeConfig?.runtime === retiredRuntime.orca ? null : homeConfig;
  const runtimeKind = selected?.runtime ?? resolveRuntime(parsed, io, defaults);
  if (runtimeKind === retiredRuntime.orca) throw new UsageError(orcaRemoved);
  const herdrSession =
    selected?.herdrSession ??
    (gettomoEnv(io.env, "HERDR_SESSION") === undefined ? homeConfig?.herdrSession : undefined);
  const runtimeEnv =
    runtimeKind === "herdr" && herdrSession !== undefined
      ? { ...io.env, GETTOMO_HERDR_SESSION: herdrSession }
      : io.env;
  const registry = makeFileRegistry(home);
  const ledger = makeSqliteLedger(join(home, "friends.db"), { readonly });
  const monitors = makeMonitorStore(join(home, "monitors.db"), { readonly, bridge });
  const checks = makeCheckRunner(home, io.env);
  const runs = makeRunQueue(join(home, "runs.db"), { readonly });
  const notes = makeProjectNotes(join(home, "projects.db"), io.env);
  let runtime: ReturnType<typeof makePaseoRuntime>;
  if (runtimeKind === "scripted") {
    if (!initialSetup && parsed.values.has("paseo-url"))
      throw new UsageError("--paseo-url only applies to Paseo.");
    const scenario = gettomoEnv(io.env, "SCRIPTED_SCENARIO");
    if (!scenario) throw new UsageError("GETTOMO_RUNTIME=scripted needs GETTOMO_SCRIPTED_SCENARIO");
    runtime = makeScriptedRuntime(resolve(io.cwd, scenario), { readonly });
  } else if (runtimeKind === runtimeName.alma) {
    if (!initialSetup && parsed.values.has("paseo-url"))
      throw new UsageError("--paseo-url only applies to Paseo.");
    runtime = makeAlmaRuntime({ home, env: runtimeEnv, cwd: io.cwd, readonly });
  } else if (isTerminalHost(runtimeKind)) {
    if (!io.entry && !initialSetup && !readonly)
      throw new UsageError("Terminal hosts require the GetTomo executable.");
    if (!initialSetup && parsed.values.has("paseo-url"))
      throw new UsageError("--paseo-url only applies to Paseo.");
    runtime = makeTerminalRuntime({
      kind: runtimeKind,
      home,
      entry: io.entry ?? "",
      env: runtimeEnv,
      readonly,
    });
  } else if (runtimeKind === "paseo") {
    const url = selected?.paseoUrl ?? resolvePaseoUrl(parsed, io, homeConfig);
    if (!isValidPaseoUrl(url)) throw new UsageError(PASEO_URL_REQUIREMENT);
    const editing = parsed.booleans.has("edit") || parsed.booleans.has("edit-workers");
    runtime = makePaseoRuntime({
      url,
      home,
      env: runtimeEnv,
      readonly,
      codexEditMode: editing ? homeConfig?.paseoCodexEditMode : undefined,
      editModes: editing ? homeConfig?.paseoEditModes : undefined,
    });
  } else {
    throw new UsageError(
      `unknown GETTOMO_RUNTIME "${runtimeKind}" (use paseo, herdr, rex, alma or scripted)`,
    );
  }
  const layer = Layer.mergeAll(
    Layer.succeed(FriendRegistry, registry),
    Layer.succeed(Ledger, ledger),
    Layer.succeed(RunQueue, runs),
    Layer.succeed(MonitorStore, monitors),
    Layer.succeed(CheckRunner, checks),
    Layer.succeed(ProjectNotes, notes),
    Layer.succeed(AgentRuntime, runtime),
    Layer.succeed(HostEnv, {
      cwd: io.cwd,
      home,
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
      checks.cancelAll();
      monitors.close();
      notes.close();
      await runtime.close();
    },
  };
};

const jsonReplacer = (_key: string, value: unknown) =>
  value instanceof FriendsError ? { code: value.code, message: value.message } : value;

export const toJson = (data: unknown): string => `${JSON.stringify(data, jsonReplacer, 2)}\n`;

export const failure = (
  error: FriendsError,
  json: boolean,
  stderrTheme: Theme = plainTheme,
): CliResult => {
  const prefix = stderrTheme.paint(error.code === "uncertain" ? "signal" : "forge", `${NAME}:`);
  const message = stderrTheme.rich ? sanitizeTerminalText(error.message) : error.message;
  return {
    exitCode: exitCodeFor(error.code),
    stdout: json ? toJson({ error: { code: error.code, message: error.message } }) : "",
    stderr: `${prefix} ${message}\n`,
  };
};

export const usageError = (
  message: string,
  json = false,
  stderrTheme: Theme = plainTheme,
): CliResult => ({
  exitCode: 2,
  stdout: json ? toJson({ error: { code: "usage", message } }) : "",
  stderr: `${stderrTheme.paint("signal", `${NAME}:`)} ${
    stderrTheme.rich ? sanitizeTerminalText(message) : message
  }\nRun '${NAME} --help' for usage.\n`,
});

export const positiveId = (value: string | undefined, what: string): number => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    throw new UsageError(`${what} must be a task number such as 1`);
  }
  return Number(value);
};

export const limitOption = (parsed: Parsed) => {
  const raw = parsed.values.get("limit");
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]?$/.test(raw) || Number(raw) > 8)
    throw new UsageError("--limit must be a whole number from 1 to 8");
  return Number(raw);
};

export const waitOptions = (parsed: Parsed) => {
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

export const exactly = (parsed: Parsed, count: number, usage: string): ReadonlyArray<string> => {
  if (parsed.positionals.length !== count) throw new UsageError(`usage: ${NAME} ${usage}`);
  return parsed.positionals;
};

export const turnExitCode = (report: TurnReport): number => {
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

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export const withSpinner = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  target: string,
  enabled: boolean,
  io: CliIo,
  stderrTheme: Theme,
): Effect.Effect<A, E, R> => {
  const writeError = io.writeError;
  if (!enabled || !stderrTheme.motion || writeError === undefined) return effect;
  const safeTarget = inlineText(target);
  const styledTarget = safeTarget.startsWith("@")
    ? stderrTheme.paint("iris", safeTarget)
    : stderrTheme.paint("bold", safeTarget);
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const startedAt = Date.now();
      let step = 0;
      const draw = () => {
        const frame = SPINNER_FRAMES[step % SPINNER_FRAMES.length]!;
        step++;
        const elapsed = stderrTheme.paint("dim", `· ${formatElapsed(Date.now() - startedAt)}`);
        writeError(
          `\r\x1b[2K${stderrTheme.paint("signal", frame)} Waiting for ${styledTarget} ${elapsed}`,
        );
      };
      draw();
      const timer = setInterval(draw, 100);
      timer.unref?.();
      return timer;
    }),
    () => effect,
    (timer) =>
      Effect.sync(() => {
        clearInterval(timer);
        writeError("\r\x1b[2K");
      }),
  );
};

export const turnOutput = (
  report: TurnReport,
  stdoutTheme: Theme = plainTheme,
  stderrTheme: Theme = plainTheme,
): Output => {
  const errors = [
    report.error,
    report.synthesis?.error ?? null,
    ...report.assignments.map((a) => a.child?.error ?? null),
  ]
    .filter((e): e is FriendsError => e !== null)
    .map(
      (e) =>
        `${stderrTheme.paint(e.code === "uncertain" ? "signal" : "forge", `${NAME}:`)} ${
          stderrTheme.rich ? sanitizeTerminalText(e.message) : e.message
        }\n`,
    )
    .join("");
  return {
    exitCode: turnExitCode(report),
    data: report,
    text: formatTurn(report, stdoutTheme),
    stderr: errors,
  };
};

export interface CommandThemes {
  readonly stdout: Theme;
  readonly stderr: Theme;
}

export interface Command {
  readonly flags: FlagSpec;
  readonly help: string;
  readonly run: (
    parsed: Parsed,
    io: CliIo,
    exec: <A>(program: Effect.Effect<A, FriendsError, Services>) => Effect.Effect<A, FriendsError>,
    reset: () => Promise<void>,
    themes: CommandThemes,
  ) => Effect.Effect<Output, FriendsError>;
}

export type CliExecute = <A>(program: Effect.Effect<A, FriendsError, Services>) => Promise<A>;

export const executor =
  (exec: Parameters<Command["run"]>[2]): CliExecute =>
  async (programToRun) => {
    const outcome = await Effect.runPromise(Effect.result(exec(programToRun)));
    if (outcome._tag === "Failure") throw outcome.failure;
    return outcome.success;
  };

export const readRoleFile = (io: CliIo, path: string): string => {
  try {
    return readFileSync(resolve(io.cwd, path), "utf8");
  } catch (error) {
    throw new UsageError(`cannot read --role-file ${path}: ${(error as Error).message}`);
  }
};

export const parseSpecialArgs = (
  tokens: ReadonlyArray<string>,
): {
  readonly positionals: ReadonlyArray<string>;
  readonly colorFlag: ColorFlag | undefined;
} => {
  const positionals: Array<string> = [];
  let rawColor: string | undefined;
  let flagsDone = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (flagsDone || !token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      flagsDone = true;
      continue;
    }
    if (!token.startsWith("--")) throw new UsageError(`unknown option: ${token}`);
    const eq = token.indexOf("=");
    const flagName = token.slice(2, eq === -1 ? undefined : eq);
    if (flagName !== "color") throw new UsageError(`unknown option: --${flagName}`);
    const value = eq === -1 ? tokens[++i] : token.slice(eq + 1);
    if (value === undefined) throw new UsageError("option --color needs a value");
    if (rawColor !== undefined) throw new UsageError("option --color was given twice");
    rawColor = value;
  }
  return { positionals, colorFlag: parseColorFlag(rawColor) };
};

export const hasJsonBeforeDoubleDash = (tokens: ReadonlyArray<string>): boolean => {
  const end = tokens.indexOf("--");
  return (end === -1 ? tokens : tokens.slice(0, end)).includes("--json");
};

export const peekColorFlag = (tokens: ReadonlyArray<string>): ColorFlag | undefined => {
  const end = tokens.indexOf("--");
  const slice = end === -1 ? tokens : tokens.slice(0, end);
  let found: ColorFlag | undefined;
  for (let i = 0; i < slice.length; i++) {
    const token = slice[i]!;
    let candidate: string | undefined;
    if (token === "--color") {
      candidate = slice[++i];
    } else if (token.startsWith("--color=")) {
      candidate = token.slice("--color=".length);
    } else {
      continue;
    }
    if (candidate === "auto" || candidate === "always" || candidate === "never") {
      found = candidate;
    }
  }
  return found;
};

/** Parses arguments and returns output without writing to the process, so tests can call it. */
