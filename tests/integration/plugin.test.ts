import { beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);
const name = "team-manager";
test("install pins a compatible package, requires configuration, and keeps data on uninstall", () => {
  const s = sandbox();
  expect(s.json(["plugin", "list"])).toEqual([]);
  const folder = join(s.dir, "package");
  mkdirSync(folder);
  const manifest = (api: number) =>
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({
        name: "@gettomo/plugin-team-manager",
        version: "0.1.0",
        gettomoPlugin: { api, command: "today" },
      }),
    );
  writeFileSync(join(folder, "worker.js"), 'throw Error("must not start at install")');
  const install = ["plugin", "install", name, "--from", folder];
  manifest(2);
  expect(s.run(install).status).toBe(2);
  manifest(1);
  expect(s.json(install)).toMatchObject({ name, enabled: false, version: "0.1.0" });
  expect(s.run(["plugin", "enable", name]).status).toBe(2);
  expect(s.run(["plugin", "enable", name, "--channels", "slack"]).status).not.toBe(0);
  const data = join(s.home, "plugins", name, "data", "saved");
  writeFileSync(data, "keep");
  expect(s.json(["plugin", "disable", name])).toMatchObject({ enabled: false });
  expect(s.run(["plugin", "uninstall", name]).status).toBe(0);
  expect(existsSync(data)).toBe(true);
  expect(s.json(["plugin", "list"])).toEqual([]);
  expect(s.run(["plugin", "install", "../unknown"]).status).toBe(2);
});
