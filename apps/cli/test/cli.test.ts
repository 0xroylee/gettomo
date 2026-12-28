import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { commands } from "../src/help.ts";
import {
  type PromptDriver,
  parseArgs,
  resolvePaseoUrl,
  run,
  SetupCancelledError,
} from "../src/index.ts";

describe("cli", () => {
  test.each([[[]], [["--help"]], [["-h"]], [["help"]]])("%p prints help", async (argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: gettomo <command>");
    expect(result.stdout).toContain("--version");
    expect(result.stdout).toContain("Exit status:");
    expect(result.stderr).toBe("");
  });

  test.each([["--version"], ["-v"]])("%s prints the package version", async (flag) => {
    expect(await run([flag])).toEqual({
      exitCode: 0,
      stdout: `${packageJson.version}\n`,
      stderr: "",
    });
  });

  test("command help does not need a data directory or runtime", async () => {
    const result = await run(["ask", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--request-id");
    expect((await run(["help", "link"])).stdout).toContain("link <teammate> --agent <id>");
  });

  test("main help lists every command and every command supports --help", async () => {
    const main = await run(["--help"]);
    expect(main.exitCode).toBe(0);
    expect(main.stdout).toContain("Teammates:");
    expect(main.stdout).toContain("Teams:");
    expect(main.stdout).toContain("ask <teammate|@team>");
    expect(main.stdout).toContain("group create <name> --lead <teammate>");
    for (const cmd of commands) {
      expect(main.stdout).toMatch(new RegExp(`\\b${cmd}\\b`));
      const help = await run(cmd === "help" ? ["help", "help"] : [cmd, "--help"]);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("Usage: gettomo");
      expect(help.stderr).toBe("");
    }
  });

  test.each([
    [["--nope"], "unknown option: --nope"],
    [["chat"], "unknown command: chat"],
    [["--version", "extra"], "unexpected argument: extra"],
    [["tasks", "--nope"], "unknown option: --nope"],
    [["ask", "--timeout"], "option --timeout needs a value"],
    [["help", "chat"], "no help for: chat"],
  ])("%p is a usage error", async (argv, message) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });

  test("commands that need data report a missing data directory as a usage error", async () => {
    const result = await run(["list"], { env: {}, cwd: "/" });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("GETTOMO_HOME");
  });

  test("an unknown runtime selection is a usage error", async () => {
    const result = await run(["list"], {
      env: { GETTOMO_HOME: "/tmp/x", GETTOMO_RUNTIME: "slack" },
      cwd: "/",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("GETTOMO_RUNTIME");
  });

  test("styles help and stderr error prefixes according to stream theme and --color", async () => {
    const plainHelp = await run(["--help"]);
    expect(plainHelp.stdout).not.toContain("\x1b[");
    expect(plainHelp.stdout).toContain("--color <mode>");

    const ansiHelp = await run(["--help", "--color", "always"]);
    expect(ansiHelp.exitCode).toBe(0);
    expect(ansiHelp.stdout).toContain("\x1b[33mSetup:\x1b[0m");
    expect(ansiHelp.stdout).toContain("Usage: gettomo <command>");
    expect(ansiHelp.stdout).toContain("Exit status:");
    expect(Bun.stripANSI(ansiHelp.stdout)).toBe(plainHelp.stdout);

    const tcHelp = await run(["help", "ask", "--color=always"], {
      env: { COLORTERM: "truecolor" },
      cwd: ".",
    });
    expect(tcHelp.exitCode).toBe(0);
    expect(tcHelp.stdout).toContain("\x1b[38;2;255;204;55mGlobal options:\x1b[0m");
    expect(Bun.stripANSI(tcHelp.stdout)).toBe((await run(["help", "ask"])).stdout);

    // --version stays free of ANSI escapes even with --color always or FORCE_COLOR, while validating --color
    for (const argv of [
      ["--version", "--color", "always"],
      ["-v", "--color=always"],
      ["--color", "always", "--version"],
    ]) {
      const ver = await run(argv, {
        env: { FORCE_COLOR: "3", COLORTERM: "truecolor" },
        cwd: ".",
        stdoutTTY: true,
        stderrTTY: true,
      });
      expect(ver).toEqual({ exitCode: 0, stdout: `${packageJson.version}\n`, stderr: "" });
    }
    const badVerColor = await run(["--version", "--color", "rainbow"]);
    expect(badVerColor.exitCode).toBe(2);
    expect(badVerColor.stderr).toContain("option --color must be auto, always or never");

    // Stream-aware stderr prefix tinting: usage -> signal, failure -> forge
    const ttyUsage = await run(["list", "--color", "rainbow"], {
      env: { COLORTERM: "truecolor" },
      cwd: ".",
      stdoutTTY: false,
      stderrTTY: true,
    });
    expect(ttyUsage.exitCode).toBe(2);
    expect(ttyUsage.stderr).toStartWith(
      "\x1b[38;2;255;204;55mgettomo:\x1b[0m option --color must be auto, always or never\n",
    );

    // Early usage-error paths honor trailing --color never on TTY and --color always when piped
    const unknownCmdNever = await run(["unknown-cmd", "--color", "never"], {
      env: { COLORTERM: "truecolor", FORCE_COLOR: "3" },
      cwd: ".",
      stdoutTTY: true,
      stderrTTY: true,
    });
    expect(unknownCmdNever.exitCode).toBe(2);
    expect(unknownCmdNever.stderr).not.toContain("\x1b[");
    expect(unknownCmdNever.stderr).toStartWith("gettomo: unknown command: unknown-cmd\n");

    const unknownFlagAlways = await run(["list", "--unknown", "--color", "always"], {
      env: { COLORTERM: "truecolor" },
      cwd: ".",
      stdoutTTY: false,
      stderrTTY: false,
    });
    expect(unknownFlagAlways.exitCode).toBe(2);
    expect(unknownFlagAlways.stderr).toStartWith(
      "\x1b[38;2;255;204;55mgettomo:\x1b[0m unknown option: --unknown\n",
    );

    const unknownFlagNever = await run(["list", "--unknown", "--color=never"], {
      env: { COLORTERM: "truecolor", FORCE_COLOR: "3" },
      cwd: ".",
      stdoutTTY: true,
      stderrTTY: true,
    });
    expect(unknownFlagNever.exitCode).toBe(2);
    expect(unknownFlagNever.stderr).not.toContain("\x1b[");
    expect(unknownFlagNever.stderr).toStartWith("gettomo: unknown option: --unknown\n");

    const home = mkdtempSync(join(tmpdir(), "gettomo-color-err-"));
    try {
      writeFileSync(join(home, "config.yaml"), "runtime: [");
      const ttyBlocked = await run(["setup", "--yes"], {
        env: { GETTOMO_HOME: home, COLORTERM: "truecolor" },
        cwd: home,
        stdoutTTY: false,
        stderrTTY: true,
      });
      expect(ttyBlocked.exitCode).toBe(4);
      expect(ttyBlocked.stderr).toStartWith("\x1b[38;2;255;106;68mgettomo:\x1b[0m ");

      const neverBlocked = await run(["setup", "--yes", "--color", "never"], {
        env: { GETTOMO_HOME: home, COLORTERM: "truecolor" },
        cwd: home,
        stdoutTTY: true,
        stderrTTY: true,
      });
      expect(neverBlocked.exitCode).toBe(4);
      expect(neverBlocked.stderr).not.toContain("\x1b[");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }

    // Headless panel --json sanitizes invalid --color values with zero ANSI escapes
    const panelBadColor = await run(["panel", "--json", "--color", "secret-rainbow-value"], {
      env: { COLORTERM: "truecolor", FORCE_COLOR: "3" },
      cwd: ".",
      stdoutTTY: true,
      stderrTTY: true,
    });
    expect(panelBadColor.exitCode).toBe(2);
    expect(JSON.parse(panelBadColor.stdout)).toEqual({
      error: { code: "usage", message: "Invalid panel arguments." },
    });
    expect(panelBadColor.stdout + panelBadColor.stderr).not.toContain("secret-rainbow-value");
    expect(panelBadColor.stdout + panelBadColor.stderr).not.toContain("\x1b[");
  });

  test("stderr wait spinner runs only on motion-capable stderr TTY and always clears on success or failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "gettomo-spinner-"));
    const scenario = join(home, "scenario.json");
    writeFileSync(
      scenario,
      JSON.stringify({
        delayMs: 140,
        replies: [{ match: "", text: "pong" }],
      }),
    );
    const baseEnv = {
      GETTOMO_HOME: home,
      GETTOMO_RUNTIME: "scripted",
      GETTOMO_SCRIPTED_SCENARIO: scenario,
      COLORTERM: "truecolor",
    };
    try {
      await run(["init"], { env: baseEnv, cwd: home });
      await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: baseEnv,
        cwd: home,
      });

      // 1. Piped with --color always: rich stdout, ZERO spinner output on stderr
      const pipedAlways = await run(["ask", "max", "ping", "--color", "always"], {
        env: baseEnv,
        cwd: home,
        stdoutTTY: false,
        stderrTTY: false,
      });
      expect(pipedAlways.exitCode).toBe(0);
      expect(pipedAlways.stdout).toContain("⏺");
      expect(pipedAlways.stderr).toBe("");

      // 2. Interactive stderr TTY (even when stdout is piped!): spinner ticks and cleans up with \r\x1b[2K
      const errChunks: string[] = [];
      const ttyAsk = await run(["ask", "max", "ping"], {
        env: baseEnv,
        cwd: home,
        stdoutTTY: false,
        stderrTTY: true,
        writeError: (chunk) => {
          errChunks.push(chunk);
        },
      });
      expect(ttyAsk.exitCode).toBe(0);
      expect(ttyAsk.stdout).toStartWith("Task #2 → max: completed\n");
      expect(errChunks.length).toBeGreaterThanOrEqual(2);
      expect(errChunks[0]).toContain("Waiting for \x1b[1mmax\x1b[0m");
      expect(errChunks.at(-1)).toBe("\r\x1b[2K");

      // 3. Failure path still runs release finalizer \r\x1b[2K before reporting error
      const failChunks: string[] = [];
      const ttyFail = await run(["ask", "nobody", "ping"], {
        env: baseEnv,
        cwd: home,
        stdoutTTY: true,
        stderrTTY: true,
        writeError: (chunk) => {
          failChunks.push(chunk);
        },
      });
      expect(ttyFail.exitCode).toBe(3);
      expect(failChunks.at(-1)).toBe("\r\x1b[2K");
      expect(ttyFail.stderr).toStartWith("\x1b[38;2;255;106;68mgettomo:\x1b[0m ");

      // 4. --no-wait and NO_COLOR=1 never emit spinner frames
      const silentChunks: string[] = [];
      await run(["ask", "max", "ping", "--no-wait"], {
        env: baseEnv,
        cwd: home,
        stdoutTTY: true,
        stderrTTY: true,
        writeError: (chunk) => {
          silentChunks.push(chunk);
        },
      });
      await run(["resume", "3"], {
        env: { ...baseEnv, NO_COLOR: "1" },
        cwd: home,
        stdoutTTY: true,
        stderrTTY: true,
        writeError: (chunk) => {
          silentChunks.push(chunk);
        },
      });
      expect(silentChunks).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("setup resolves runtime and Herdr session with flags, environment aliases, and saved defaults", async () => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-precedence-"));
  const path = join(home, "config.yaml");
  const env = { GETTOMO_HOME: home, GETTOMO_CODEX_BIN: "/bin/sh", GETTOMO_CODEX_MODELS: "fixture" };
  const setup = async (flags: string[], variables: Record<string, string> = {}) => {
    const result = await run(["setup", "-y", "--json", ...flags], {
      cwd: home,
      env: { ...env, ...variables },
      entry: "/fixture",
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout);
  };
  try {
    const modern = { GETTOMO_RUNTIME: "orca", FRIENDS_RUNTIME: "herdr" };
    writeFileSync(path, "runtime: paseo\npaseoUrl: ws://127.0.0.1:9/ws\n");
    expect((await setup(["--runtime", "rex"], modern)).config.runtime).toBe("rex");
    expect((await setup([], modern)).config.runtime).toBe("orca");
    expect((await setup([], { FRIENDS_RUNTIME: "rex" })).config.runtime).toBe("rex");
    expect((await setup([])).config.runtime).toBe("rex");
    writeFileSync(path, "runtime: herdr\nherdrSession: saved\n");
    expect((await setup([])).config.herdrSession).toBe("saved");
    expect((await setup([], { FRIENDS_HERDR_SESSION: "legacy" })).config.herdrSession).toBe(
      "legacy",
    );
    const sessions = { GETTOMO_HERDR_SESSION: "modern", FRIENDS_HERDR_SESSION: "legacy" };
    expect((await setup([], sessions)).config.herdrSession).toBe("modern");
    expect((await setup(["--herdr-session", "flag"], sessions)).config.herdrSession).toBe("flag");
    const explicitUrl = await run(["list", "--runtime", "rex", "--paseo-url", "ws://localhost"], {
      cwd: home,
      env,
      entry: "/fixture",
    });
    expect(explicitUrl.exitCode).toBe(2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Paseo URL precedence includes flag, modern and legacy env, saved config and fallback", async () => {
  const io = {
    cwd: ".",
    env: { GETTOMO_PASEO_URL: "ws://modern", FRIENDS_PASEO_URL: "ws://legacy" },
  };
  const saved = { runtime: "paseo", paseoUrl: "ws://saved" } as const;
  const args = parseArgs([], {});
  expect(resolvePaseoUrl(parseArgs(["--paseo-url", "ws://flag"], {}), io, saved)).toBe("ws://flag");
  expect(resolvePaseoUrl(args, io, saved)).toBe("ws://modern");
  expect(resolvePaseoUrl(args, { ...io, env: { FRIENDS_PASEO_URL: "ws://legacy" } }, saved)).toBe(
    "ws://legacy",
  );
  expect(resolvePaseoUrl(args, { ...io, env: {} }, saved)).toBe("ws://saved");
  expect(resolvePaseoUrl(args, { ...io, env: {} }, null)).toBe("ws://127.0.0.1:6767/ws");
});

test("every damaged config shape is an exit-4 guard even with a runtime flag", async () => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-damaged-"));
  const path = join(home, "config.yaml");
  const io = { cwd: home, env: { GETTOMO_HOME: home }, entry: "/fixture" };
  const check = async () => {
    const result = await run(["setup", "--yes", "--runtime", "rex", "--json"], io);
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stdout).error.code).toBe("blocked");
  };
  try {
    for (const bytes of [
      Buffer.from([255]),
      "runtime: [",
      "[]",
      "null",
      "rex",
      "",
      "runtime: scripted",
      "runtime: 3",
      "runtime: rex\nunknown: true",
      "runtime: paseo\npaseoUrl: ''",
      "runtime: paseo\npaseoUrl: https://host",
      "runtime: herdr\nherdrSession: '-bad'",
    ]) {
      writeFileSync(path, bytes);
      const original = readFileSync(path);
      await check();
      expect(readFileSync(path)).toEqual(original);
    }
    rmSync(path);
    mkdirSync(path);
    await check();
    rmSync(path, { recursive: true });
    const target = join(home, "target");
    writeFileSync(target, "runtime: rex");
    symlinkSync(target, path);
    await check();
    expect(readFileSync(target, "utf8")).toBe("runtime: rex");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(
  [
    ["slack", "status", "--non-interactive"],
    ["discord", "status", "-y"],
    ["telegram", "status", "--yes"],
    ["slack", "status", "--replace"],
    ["telegram", "status", "--bind", "-1001234567890=@engineering"],
    ["slack", "setup", "--yes", "--owner", "UOWNER", "--share-results"],
    ["discord", "setup", "--yes", "--owner", "123", "--activity", "summary"],
    ["discord", "setup", "--yes", "--owner", "123", "--friend", "max"],
    ["telegram", "setup", "--yes", "extra"],
    ["list", "-y"],
    ["telegram", "setup", "--yes", "--owner", "123", "--bind", "-1001234567890=@engineering:share"],
  ].map((args) => [args] as const),
)("rejects setup flags outside their supported commands (%p)", async (args) => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-setup-flags-"));
  try {
    const result = await run(args, {
      cwd: home,
      env: {
        GETTOMO_HOME: home,
        TELEGRAM_BOT_TOKEN: "123:fixture",
        SLACK_BOT_TOKEN: "xoxb-fixture",
        SLACK_APP_TOKEN: "xapp-fixture",
        DISCORD_BOT_TOKEN: "fixture.bot",
      },
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain("requires a TTY");
    if (["--share-results", "--activity", "--friend"].some((flag) => args.includes(flag)))
      expect(result.stderr).toContain("Channel setup creates status-only primary bot bindings.");
    if (args[1] === "setup" && args.includes("--bind"))
      expect(result.stderr).toContain("--bind requires <channel>=<target>");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("panel sanitizes both context and command failures", async () => {
  const blocked = await run(["panel", "--agents", "--home", "/dev/null", "--json"]);
  expect(blocked.exitCode).toBe(4);
  expect(JSON.parse(blocked.stdout).error.message).toBe(
    "Local data is unreadable and was left unchanged.",
  );
  expect(blocked.stdout + blocked.stderr).not.toContain("/dev/null");
  const home = mkdtempSync(join(tmpdir(), "gettomo-panel-sanitized-"));
  try {
    writeFileSync(join(home, "friends.db"), "damaged");
    const scenario = join(home, "scenario.json");
    writeFileSync(scenario, "{}");
    const result = await run(["panel", "--agents", "--home", home, "--json"], {
      cwd: home,
      env: { GETTOMO_RUNTIME: "scripted", GETTOMO_SCRIPTED_SCENARIO: scenario },
    });
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stdout).error).toEqual({
      code: "blocked",
      message: "Task database is unreadable and was left unchanged.",
    });
    expect(result.stdout + result.stderr).not.toContain(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Paseo flags and environment refuse secret-bearing URLs without exposing the values", async () => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-paseo-url-"));
  try {
    for (const suffix of [
      "private-url-user:private-url-pass@127.0.0.1",
      "127.0.0.1?token=private-url-token",
      "127.0.0.1#private-url-fragment",
    ]) {
      const url = "ws://" + suffix;
      for (const [flag, env] of [
        [["--paseo-url", url], {}],
        [[], { GETTOMO_PASEO_URL: url }],
      ] as const) {
        const result = await run(["setup", "--yes", "--json", ...flag], {
          cwd: home,
          env: { GETTOMO_HOME: home, ...env },
        });
        expect(result.exitCode).toBe(2);
        expect(result.stdout + result.stderr).not.toContain("private-url-");
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("interactive setup can select Paseo over a saved terminal runtime with a URL flag", async () => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-switch-paseo-"));
  const selectLabels: string[] = [];
  const prompts: PromptDriver = {
    async select(label, options) {
      selectLabels.push(label);
      return options.find(({ value }) => value === "paseo")!.value;
    },
    async multiSelect() {
      throw new Error("Unexpected multiSelect prompt");
    },
    async text() {
      throw new Error("Unexpected text prompt");
    },
    async secret() {
      throw new Error("Unexpected secret prompt");
    },
    async confirm() {
      throw new Error("Unexpected confirm prompt");
    },
  };
  try {
    const path = join(home, "config.yaml");
    const original = "runtime: rex\n";
    writeFileSync(path, original);
    const env = { GETTOMO_HOME: home, FRIENDS_PASEO_URL: "ws://127.0.0.1:8/ws" };
    const args = ["setup", "--paseo-url", "ws://127.0.0.1:9/ws"];
    const refused = await run([...args, "--yes"], { cwd: home, env });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--paseo-url only applies to Paseo.");
    expect(readFileSync(path, "utf8")).toBe(original);
    let screen = "";
    const guided = await run(args, {
      cwd: home,
      env,
      prompts,
      write: (text) => {
        screen += text;
      },
    });
    expect(guided.exitCode).toBe(0);
    expect(selectLabels).toHaveLength(1);
    expect(selectLabels[0]).toContain("Runtime");
    expect(screen).toContain("FRIENDS_PASEO_URL overrides");
    expect(screen).toContain("No ready models found on Paseo");
    expect(screen).toContain("Settings saved. No team created.");
    expect(guided.stdout).toContain("Teams: none");
    expect(guided.stdout).not.toContain("gettomo ask");
    expect(readFileSync(path, "utf8")).toContain("runtime: paseo");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("interactive setup offers optional Winkfold avatars for new friends and team style switching", async () => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-avatar-setup-"));
  const env = {
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: "rex",
    GETTOMO_CODEX_BIN: "/bin/sh",
    GETTOMO_CODEX_MODELS: "fixture-model",
  };
  try {
    // 1. Fresh fast-path setup stays untouched and leaves avatarStyle at builtin.
    const fresh = await run(["setup", "--yes", "--json"], { cwd: home, env, entry: "/fixture" });
    expect(fresh.exitCode).toBe(0);
    expect(JSON.parse(fresh.stdout).config.avatarStyle).toBe("builtin");
    expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("avatarStyle:");

    // 2. Adding a custom teammate via interactive setup lets the user choose a Winkfold pack.
    const addPrompts: PromptDriver = {
      async select(label, options) {
        if (label.includes("Runtime")) return options.find(({ value }) => value === "rex")!.value;
        if (label.endsWith("Team")) return options.find(({ value }) => value === "custom")!.value;
        if (label === "Add to your team")
          return options.find(({ value }) => value === false)!.value;
        if (label === "Teammate role")
          return options.find(({ value }) => value === "engineer")!.value;
        if (label.startsWith("Model for ")) return options[0]!.value;
        if (label.startsWith("Avatar for "))
          return options.find(({ value }) => value === "winkfold:doodles")!.value;
        throw new Error("Unexpected select: " + label);
      },
      async multiSelect() {
        throw new Error("Unexpected multiSelect");
      },
      async text(label) {
        if (label === "Teammate name") return "nova";
        throw new Error("Unexpected text: " + label);
      },
      async secret() {
        throw new Error("Unexpected secret");
      },
      async confirm(label) {
        if (label.startsWith("Create a team")) return false;
        throw new Error("Unexpected confirm: " + label);
      },
    };
    const added = await run(["setup"], {
      cwd: home,
      env,
      entry: "/fixture",
      prompts: addPrompts,
      write: () => {},
    });
    expect(added.exitCode).toBe(0);
    const novaYaml = readFileSync(join(home, "friends", "nova", "friend.yaml"), "utf8");
    expect(novaYaml).toMatch(
      /^avatar: https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=doodles\/[a-z0-9-]+&format=png&size=128$/m,
    );
    // Starter friends keep default built-in avatars (no avatar override written).
    expect(readFileSync(join(home, "friends", "alex", "friend.yaml"), "utf8")).not.toMatch(
      /^avatar:/m,
    );

    // 3. Switching team avatar style via interactive setup writes avatarStyle to config.yaml.
    const switchPrompts: PromptDriver = {
      ...addPrompts,
      async select(label, options) {
        if (label.includes("Runtime")) return options.find(({ value }) => value === "rex")!.value;
        if (label.includes("Team") && !label.includes("avatar"))
          return options.find(({ value }) => value === "avatar-style")!.value;
        if (label === "Team avatar style")
          return options.find(({ value }) => value === "winkfold:blocks")!.value;
        throw new Error("Unexpected select: " + label);
      },
    };
    const switched = await run(["setup"], {
      cwd: home,
      env,
      entry: "/fixture",
      prompts: switchPrompts,
      write: () => {},
    });
    expect(switched.exitCode).toBe(0);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain(
      "avatarStyle: winkfold:blocks",
    );
    expect(switched.stdout).toContain("Avatar style: winkfold:blocks");

    // 4. Invalid --avatar-style fails with exit 2 and leaves config.yaml intact.
    const invalid = await run(["setup", "--yes", "--avatar-style", "winkfold:nope"], {
      cwd: home,
      env,
      entry: "/fixture",
    });
    expect(invalid.exitCode).toBe(2);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain(
      "avatarStyle: winkfold:blocks",
    );

    // 5. --avatar-style builtin restores default and removes avatarStyle from config.yaml.
    const reset = await run(["setup", "--yes", "--json", "--avatar-style", "builtin"], {
      cwd: home,
      env,
      entry: "/fixture",
    });
    expect(reset.exitCode).toBe(0);
    expect(JSON.parse(reset.stdout).config.avatarStyle).toBe("builtin");
    expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("avatarStyle:");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const unexpectedSetupSideEffect = () => {
  throw new Error("Unexpected setup side effect");
};

test("interactive Slack setup orders all three app methods and limits clipboard and browser use", async () => {
  const home = mkdtempSync(join(tmpdir(), "gettomo-slack-manifest-flow-"));
  const scenario = join(home, "scenario.json");
  writeFileSync(scenario, "{}");
  try {
    const manifest = readFileSync(
      join(import.meta.dir, "../../../docs/slack-manifest.yaml"),
      "utf8",
    );
    // 1. An environment config token puts automatic CLI creation first.
    {
      const openedUrls: string[] = [];
      const secretNames: string[] = [];
      let screen = "";
      const result = await run(["slack", "setup"], {
        cwd: home,
        env: {
          GETTOMO_HOME: home,
          GETTOMO_RUNTIME: "scripted",
          GETTOMO_SCRIPTED_SCENARIO: scenario,
          SLACK_CONFIG_TOKEN: "xoxp-fixture",
        },
        prompts: {
          async select(label, options) {
            expect(label).toBe("Step 1/4 · Bot credentials");
            expect(options.map(({ value }) => String(value))).toEqual([
              "config-token",
              "browser",
              "existing",
            ]);
            return options[0]!.value;
          },
          async multiSelect() {
            return [];
          },
          async text() {
            throw new Error("Unexpected text");
          },
          async secret(name) {
            secretNames.push(name);
            throw new SetupCancelledError();
          },
          async confirm() {
            return true;
          },
        },
        openUrl: async (url) => {
          openedUrls.push(url);
          return true;
        },
        write: (text) => {
          screen += text;
        },
      });
      expect(result.exitCode).toBe(1);
      expect(openedUrls).toEqual(["https://api.slack.com/apps"]);
      expect(secretNames).toEqual(["SLACK_CONFIG_TOKEN"]);
      expect(screen).toContain("Your App Configuration Tokens");
    }

    // 2. Manual browser flow copies manifest to clipboard or prints it when unavailable.
    for (const clipboardAvailable of [true, false]) {
      let copiedText: string | undefined;
      const openedUrls: string[] = [];
      let screen = "";
      const prompts: PromptDriver = {
        async select(label, options) {
          expect(label).toBe("Step 1/4 · Bot credentials");
          expect(options.map(({ value }) => String(value))).toEqual([
            "browser",
            "existing",
            "config-token",
          ]);
          return options[0]!.value;
        },
        async multiSelect() {
          return [];
        },
        async text() {
          throw new Error("Unexpected text");
        },
        async secret() {
          throw new SetupCancelledError();
        },
        async confirm() {
          return true;
        },
      };
      const result = await run(["slack", "setup"], {
        cwd: home,
        env: {
          GETTOMO_HOME: home,
          GETTOMO_RUNTIME: "scripted",
          GETTOMO_SCRIPTED_SCENARIO: scenario,
        },
        prompts,
        copyText: async (text) => {
          copiedText = text;
          return clipboardAvailable;
        },
        openUrl: async (url) => {
          openedUrls.push(url);
          return true;
        },
        write: (text) => {
          screen += text;
        },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Setup cancelled.");
      expect(copiedText).toBe(manifest);
      expect(openedUrls).toEqual(["https://api.slack.com/apps?new_app=1"]);
      if (clipboardAvailable) {
        expect(screen).toContain("Copied the GetTomo Slack manifest YAML to your clipboard.");
        expect(screen).not.toContain("socket_mode_enabled: true");
      } else {
        expect(screen).toContain("Copy this Slack app manifest YAML:");
        expect(screen).toContain("socket_mode_enabled: true");
      }
      expect(screen).toContain("From a manifest");
    }
    for (const [extraArgs, tokens] of [
      [["--replace"], { SLACK_CONFIG_TOKEN: "xoxp-fixture" }],
      [[], { SLACK_APP_TOKEN: "xapp-fixture" }],
      [[], { SLACK_BOT_TOKEN: "xoxb-fixture" }],
    ] as const) {
      const secrets: string[] = [];
      let screen = "";
      const result = await run(["slack", "setup", ...extraArgs], {
        cwd: home,
        env: {
          GETTOMO_HOME: home,
          GETTOMO_RUNTIME: "scripted",
          GETTOMO_SCRIPTED_SCENARIO: scenario,
          ...tokens,
        },
        prompts: {
          async select(label, choices) {
            expect(label).toBe("Step 1/4 · Bot credentials");
            expect(choices.map(({ value }) => String(value))).toEqual([
              "existing",
              "browser",
              "config-token",
            ]);
            return choices[0]!.value;
          },
          async multiSelect() {
            return unexpectedSetupSideEffect();
          },
          async text() {
            return unexpectedSetupSideEffect();
          },
          async confirm() {
            return unexpectedSetupSideEffect();
          },
          async secret(name, options) {
            secrets.push(name);
            expect(options?.label).toBe("Step 1/4 · Bot credentials");
            expect(options?.description).toBeTruthy();
            if (name === "SLACK_APP_TOKEN") return "xapp-fixture";
            throw new SetupCancelledError();
          },
        },
        copyText: unexpectedSetupSideEffect,
        openUrl: unexpectedSetupSideEffect,
        write: (text) => {
          screen += text;
        },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Setup cancelled.");
      expect(secrets).toEqual(["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]);
      expect(screen).toContain("1. Open your Slack app at https://api.slack.com/apps.");
      expect(screen).toContain("2. Basic Information");
      expect(screen).toContain("3. OAuth & Permissions");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Activity uses a read-only terminal runtime on an uninitialized home", async () => {
  const dir = mkdtempSync(join(tmpdir(), "activity-cli-"));
  try {
    const home = join(dir, "absent");
    const io = { env: { HOME: dir }, cwd: dir };
    const options = ["--home", home, "--runtime", "herdr"];
    const plain = await run(["activity", ...options], io);
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain("/tomo activity");
    expect(plain.stdout).not.toContain("\x1b[");
    const ansi = await run(["activity", ...options, "--color", "always"], io);
    expect(ansi.stdout).toContain("\x1b[");
    expect(Bun.stripANSI(ansi.stdout)).toBe(plain.stdout);
    const neutral = await run(["activity", ...options], {
      ...io,
      stdoutTTY: true,
      env: { ...io.env, NO_COLOR: "1" },
    });
    expect(neutral.stdout).toBe(plain.stdout);
    const result = await run(["activity", ...options, "--json"], io);
    expect(JSON.parse(result.stdout)).toMatchObject({
      version: 1,
      followedCount: 0,
      groups: {
        needsYou: [],
        running: [],
        waiting: [],
        recentlyFinished: [],
      },
    });
    expect(existsSync(home)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Activity redacts argument, runtime and storage failures, including watch startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "activity-cli-"));
  try {
    const home = join(dir, "redaction-home");
    const scenario = join(dir, "redaction-provider.json");
    const args = ["activity", "--home", home, "--json"];
    const env = { GETTOMO_RUNTIME: "scripted", GETTOMO_SCRIPTED_SCENARIO: scenario };
    const io = {
      cwd: dir,
      env,
      publish: () => {
        throw new Error("Failure must not publish");
      },
    };
    for (const bad of ["follow", "--all", "--live", "--search=https://redaction.example"]) {
      const result = await run([...args, bad], io);
      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).not.toContain("redaction");
    }
    const startup = await run([...args, "--watch"], {
      ...io,
      env: { GETTOMO_RUNTIME: "redaction-invalid" },
    });
    expect(startup.exitCode).toBe(2);
    expect(startup.stdout + startup.stderr).not.toContain("redaction");
    writeFileSync(scenario, JSON.stringify({ faults: { host: "unavailable" } }));
    for (const watch of [[], ["--watch"]]) {
      const unavailable = await run([...args, ...watch], io);
      expect(unavailable.exitCode).toBe(6);
      expect(unavailable.stdout).not.toContain("scripted runtime is unreachable");
    }
    mkdirSync(home);
    writeFileSync(join(home, "friends.db"), "redaction corrupt data", { mode: 0o600 });
    for (const watch of [[], ["--watch"]]) {
      const blocked = await run([...args, ...watch], io);
      expect(blocked.exitCode).toBe(4);
      expect(blocked.stdout + blocked.stderr).not.toContain("redaction");
      expect(blocked.stdout + blocked.stderr).not.toContain("friends.db");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
