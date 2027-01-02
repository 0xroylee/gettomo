import { testDir, removeTestDir } from "../support/tmp.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const cliDir = join(repo, "apps", "cli");
const manifest = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
  version: string;
  description: string;
  bin: { gettomo?: string };
};
const binPath = join(cliDir, manifest.bin.gettomo ?? "missing-bin");

/** Every call is bounded so a hung process fails the test instead of stalling CI. */
const exec = (cmd: string, args: string[], cwd = repo) => {
  const cleanEnv = { ...process.env };
  delete cleanEnv["FORCE_COLOR"];
  delete cleanEnv["NO_COLOR"];
  const result = spawnSync(cmd, args, {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 20_000,
  });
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

describe("gettomo CLI smoke", () => {
  test("the package exposes a gettomo bin with a Bun shebang", () => {
    expect(Object.keys(manifest.bin)).toEqual(["gettomo"]);
    expect(readFileSync(binPath, "utf8").split("\n")[0]).toBe("#!/usr/bin/env bun");
    accessSync(binPath, constants.X_OK);
  });

  test("the built executable prints help", () => {
    const result = exec(binPath, ["--help"]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: gettomo <command>");
  });

  test("ask help explains the retry boundary between the CLI and SDK", () => {
    const result = exec(binPath, ["ask", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Repeat the original CLI command");
    expect(result.stdout).toContain("SDK idempotencyKey");
    expect(result.stdout).toContain("send a second request");
  });

  test("the built executable prints the version", () => {
    expect(Bun.semver.order(manifest.version, "0.3.0")).toBeGreaterThanOrEqual(0);
    const result = exec(binPath, ["--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${manifest.version}\n`);
  });

  test("the built executable rejects unknown options with exit code 2", () => {
    const result = exec(binPath, ["--definitely-not-a-flag"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("gettomo: unknown option: --definitely-not-a-flag");
  });

  test("bun run dev --help exits on its own with help output", () => {
    const result = exec("bun", ["run", "dev", "--help"]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: gettomo <command>");
  });
});

test("release verification installs its audited copy even if another build replaces the archive", () => {
  const version = manifest.version + "-test." + crypto.randomUUID();
  const stem = join(repo, "dist", "release", "gettomo-" + version);
  const archive = stem + ".tgz";
  const shim = testDir("gettomo-install-");
  const npm = Bun.which("npm");
  if (!npm) throw new Error("Release verification requires npm");
  try {
    const build = exec("bun", ["scripts/package-cli.ts", "--version", version]);
    expect(build.status, build.stderr).toBe(0);
    const packedPkg = exec("tar", ["-xOzf", archive, "package/package.json"]);
    expect(packedPkg.status, packedPkg.stderr).toBe(0);
    expect(JSON.parse(packedPkg.stdout)).toMatchObject({
      name: "gettomo",
      version,
      description: manifest.description,
    });
    const packedReadme = exec("tar", ["-xOzf", archive, "package/README.md"]);
    expect(packedReadme.status, packedReadme.stderr).toBe(0);
    expect(packedReadme.stdout).toContain("[Discord]");
    expect(packedReadme.stdout).toContain("docs/bots.md");
    expect(packedReadme.stdout).toContain("GETTOMO_EXPERIMENTAL=discord");
    expect(packedReadme.stdout).toContain("GETTOMO_EXPERIMENTAL=mcp");
    expect(packedReadme.stdout).toContain("gettomo memory compact max");
    expect(packedReadme.stdout).toContain("--approve");
    expect(packedReadme.stdout).toContain(`/blob/v${version}/docs/alma.md`);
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
    removeTestDir(shim);
    rmSync(archive, { force: true });
    rmSync(stem + ".json", { force: true });
  }
}, 90000);

test("new homes use .gettomo and upgrades keep the existing registry", () => {
  const home = testDir("gettomo-home-");
  const scenario = join(home, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ replies: [] }));
  const run = (args: string[], extra = {}) => {
    const result = spawnSync(binPath, args, {
      env: {
        HOME: home,
        GETTOMO_RUNTIME: "scripted",
        GETTOMO_SCRIPTED_SCENARIO: scenario,
        PATH: process.env["PATH"],
        ...extra,
      },
      encoding: "utf8",
      timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  try {
    const current = join(home, ".gettomo");
    const old = join(home, ".agent-friends");
    run(["init"]);
    accessSync(join(current, "friends.db"));
    const legacy = { FRIENDS_HOME: old };
    run(["init"], legacy);
    run(["create", "legacy", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], legacy);
    expect(run(["list"])).toContain("legacy");
    expect(run(["list"], { ...legacy, GETTOMO_HOME: current })).not.toContain("legacy");
    expect(run(["list", "--home", old], { GETTOMO_HOME: current })).toContain("legacy");
  } finally {
    removeTestDir(home);
  }
});
