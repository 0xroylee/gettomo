import { describe, expect, test } from "bun:test";
import packageJson from "../package.json" with { type: "json" };
import { run } from "../src/index.ts";

describe("cli", () => {
  test.each([[[]], [["--help"]], [["-h"]]])("%p prints help", (argv) => {
    const result = run(argv);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: friends [options]");
    expect(result.stdout).toContain("--version");
    expect(result.stdout).toContain("@uragentfriends/runtimes");
    expect(result.stderr).toBe("");
  });

  test.each([["--version"], ["-v"]])("%s prints the package version", (flag) => {
    expect(run([flag])).toEqual({ exitCode: 0, stdout: `${packageJson.version}\n`, stderr: "" });
  });

  test.each([
    [["--nope"], "unknown option: --nope"],
    [["chat"], "unknown command: chat"],
    [["--version", "extra"], "unexpected argument: extra"],
  ])("%p is a usage error", (argv, message) => {
    const result = run(argv);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });
});
