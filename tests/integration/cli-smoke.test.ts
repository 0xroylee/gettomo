import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { accessSync, constants, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    expect(result.stdout).toContain("Usage: friends <command>");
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
    expect(result.stdout).toContain("Usage: friends <command>");
  });
});

test("release verification installs its audited copy even if another build replaces the archive", () => {
  const version = manifest.version + "-test." + crypto.randomUUID();
  const stem = join(repo, "dist", "release", "friends-" + version);
  const archive = stem + ".tgz";
  const shim = mkdtempSync(join(tmpdir(), "friends-install-"));
  const npm = Bun.which("npm");
  if (!npm) throw new Error("Release verification requires npm");
  try {
    const build = exec("bun", ["scripts/package-cli.ts", "--version", version]);
    expect(build.status, build.stderr).toBe(0);
    const verify = () =>
      spawnSync(process.execPath, ["scripts/verify-release.ts", archive], {
        cwd: repo,
        encoding: "utf8",
        timeout: 60000,
        env: { ...process.env, PATH: shim + ":" + process.env["PATH"] },
      });
    // Replace only our test archive, after verify has checked its digest and called npm.
    writeFileSync(
      join(shim, "npm"),
      `#!${process.execPath}
import {writeFileSync} from "node:fs";
writeFileSync(${JSON.stringify(archive)}, "repacked");
const result = Bun.spawnSync([${JSON.stringify(npm)}, ...process.argv.slice(2)], {stdio:["inherit","inherit","inherit"]});
process.exit(result.exitCode ?? 1);
`,
      { mode: 0o700 },
    );
    const installed = verify();
    expect(installed.status, installed.stderr).toBe(0);
    expect(readFileSync(archive, "utf8")).toBe("repacked");
    expect(verify().status).not.toBe(0);
  } finally {
    rmSync(shim, { recursive: true, force: true });
    rmSync(archive, { force: true });
    rmSync(stem + ".json", { force: true });
  }
}, 90000);
