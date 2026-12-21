import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const cliDir = join(repo, "apps", "cli");
const manifest = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
  version: string;
  bin: { friends?: string };
};
const binPath = join(cliDir, manifest.bin.friends ?? "missing-bin");

/** Every call is bounded so a hung process fails the test instead of stalling CI. */
const exec = (cmd: string, args: string[], cwd = repo) => {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 20_000 });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
};

beforeAll(() => {
  const build = exec("bun", ["run", "build"], cliDir);
  if (build.status !== 0) throw new Error(`CLI build failed:\n${build.stdout}${build.stderr}`);
});

describe("friends CLI smoke", () => {
  test("the package exposes a friends bin with a Bun shebang", () => {
    expect(Object.keys(manifest.bin)).toEqual(["friends"]);
    expect(readFileSync(binPath, "utf8").split("\n")[0]).toBe("#!/usr/bin/env bun");
    accessSync(binPath, constants.X_OK);
  });

  test("the built executable prints help", () => {
    const result = exec(binPath, ["--help"]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: friends [options]");
  });

  test("the built executable prints the version", () => {
    const result = exec(binPath, ["--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${manifest.version}\n`);
  });

  test("the built executable rejects unknown options with exit code 2", () => {
    const result = exec(binPath, ["--definitely-not-a-flag"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("friends: unknown option: --definitely-not-a-flag");
  });

  test("bun run dev --help exits on its own with help output", () => {
    const result = exec("bun", ["run", "dev", "--help"]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: friends [options]");
  });
});
