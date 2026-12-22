import { describe, expect, test } from "bun:test";
import packageJson from "../package.json" with { type: "json" };
import { commands } from "../src/help.ts";
import { run } from "../src/index.ts";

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
    expect((await run(["help", "link"])).stdout).toContain("link <friend> --agent <id>");
  });

  test("main help lists every command and every command supports --help", async () => {
    const main = await run(["--help"]);
    expect(main.exitCode).toBe(0);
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
});
