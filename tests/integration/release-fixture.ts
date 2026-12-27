import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
export function buildArchives() {
  for (const target of ["package:cli", "package:sdk"]) {
    execFileSync("bun", ["run", target], { cwd: root, timeout: 60_000 });
  }
}

const version = (pkg: string) =>
  (JSON.parse(readFileSync(join(root, pkg, "package.json"), "utf8")) as { version: string })
    .version;
const archive = (name: string) => join(root, "dist/release", name + ".tgz");

export function installArchives(cwd: string, env: NodeJS.ProcessEnv) {
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      archive("gettomo-" + version("apps/cli")),
      archive("gettomo-sdk-" + version("packages/sdk")),
    ],
    { cwd, env, timeout: 30_000 },
  );
}
