import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANNEL_COMMANDS } from "../../packages/channels/src/config.ts";
import { experimental as feature, experimentalMessage } from "../../apps/cli/src/experimental.ts";
import { bin, buildCli, sandbox } from "./cli-sandbox.ts";
import { initialize } from "./mcp-sandbox.ts";

beforeAll(buildCli);

test("MCP refuses initialize before parsing or reading the home", () => {
  const s = sandbox();
  const request = (flags: string[], extra: Record<string, string> = {}) =>
    spawnSync(bin, [feature.mcp, ...flags], {
      cwd: s.dir,
      env: s.env(extra),
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, ...initialize }) + "\n",
      encoding: "utf8",
      timeout: 5000,
    });
  const refuse = (flags: string[], extra?: Record<string, string>) => {
    const result = request(flags, extra);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(experimentalMessage.mcp);
    expect(result.status).toBe(2);
  };
  refuse([]);
  refuse(["--invalid"]);
  refuse(["--json"]);
  refuse([], { GETTOMO_EXPERIMENTAL: feature.discord });
  refuse([], { GETTOMO_EXPERIMENTAL: "MCP,other,," });
  refuse([], { GETTOMO_EXPERIMENTAL: "", FRIENDS_EXPERIMENTAL: feature.mcp });
  expect(existsSync(s.home)).toBe(false);
  mkdirSync(s.home);
  const path = join(s.home, "config.yaml");
  writeFileSync(path, "runtime: [");
  refuse([]);
  expect(readdirSync(s.home)).toEqual(["config.yaml"]);
  expect(readFileSync(path, "utf8")).toBe("runtime: [");
});

test("experimental help and independent opt-ins including legacy environment", () => {
  const s = sandbox();
  const both = ` ,unknown, ${feature.mcp} , , ${feature.discord} ,`;
  for (const name of Object.values(feature)) {
    for (const args of [["--help"], [name, "--help"]]) {
      const help = s.run(args);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("GETTOMO_EXPERIMENTAL=" + name);
    }
    for (const env of [{ GETTOMO_EXPERIMENTAL: both }, { FRIENDS_EXPERIMENTAL: name }]) {
      const result = s.run(name === feature.discord ? [name, "status"] : [name], env);
      expect(result.status, result.stderr).toBe(0);
    }
  }
});

test("Discord refuses every action without creating its store", () => {
  const s = sandbox();
  for (const action of [...Object.keys(CHANNEL_COMMANDS.discord), "setup"]) {
    const result = s.run([feature.discord, action]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(experimentalMessage.discord);
  }
  const other = s.run([feature.discord, "status", "--json"], { GETTOMO_EXPERIMENTAL: feature.mcp });
  expect(other.status).toBe(2);
  expect(JSON.parse(other.stdout).error).toEqual({
    code: "usage",
    message: experimentalMessage.discord,
  });
  expect(existsSync(s.home)).toBe(false);
});

test("setup skips damaged Discord state and omits the pairing suggestion", () => {
  const s = sandbox();
  mkdirSync(s.home);
  const file = join(s.home, "discord.db");
  writeFileSync(file, "damaged database", { mode: 0o600 });
  const result = s.run(["setup", "--yes", "--runtime", "rex"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.toLowerCase()).not.toContain(feature.discord);
  expect(readFileSync(file, "utf8")).toBe("damaged database");
});
