/**
 * Builds and tests @uragentfriends/core in a throwaway copy of the repository
 * that contains only core and the dependencies core declares.
 *
 * 1. Copy the repository (tracked and unignored files) to a temporary directory.
 * 2. Install with the frozen lockfile, filtered to core, then delete every other workspace.
 * 3. Typecheck, test and build core there, using this checkout's pinned toolchain.
 * 4. Check the core bundle: it may load only `effect`, and only through literal specifiers.
 * 5. Prove the setup can fail: a platform global and a sibling-workspace import must each
 *    break the isolated typecheck, and a hidden dynamic load must fail the bundle check.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CORE_EXTERNAL_ALLOWLIST, scanModule } from "./architecture.ts";

const repo = resolve(import.meta.dir, "..");
const tsc = join(repo, "node_modules", ".bin", "tsc");
const keep = process.argv.includes("--keep");

interface Result {
  readonly status: number;
  readonly output: string;
}

const run = (cmd: string, args: string[], cwd: string): Result => {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, CI: "1" } });
  return { status: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
};

const step = (label: string, cmd: string, args: string[], cwd: string): void => {
  const result = run(cmd, args, cwd);
  if (result.status !== 0) {
    console.error(result.output.trim());
    throw new Error(`core isolation: ${label} failed (exit ${result.status})`);
  }
  console.log(`ok - ${label}`);
};

const expectFailure = (
  label: string,
  file: string,
  source: string,
  needle: string,
  core: string,
) => {
  const path = join(core, "src", file);
  writeFileSync(path, source);
  const result = run(tsc, ["-p", "tsconfig.json"], core);
  rmSync(path);
  if (result.status === 0 || !result.output.includes(needle)) {
    console.error(result.output.trim());
    throw new Error(`core isolation: ${label} was not rejected`);
  }
  console.log(`ok - ${label} is rejected`);
};

/** Returns the problems in core's built bundle; empty when it loads only allowed packages. */
const bundleProblems = (core: string): string[] => {
  const bundlePath = join(core, "dist", "index.js");
  const scan = scanModule(bundlePath, readFileSync(bundlePath, "utf8"));
  const problems = scan.specifiers
    .filter((specifier) => !CORE_EXTERNAL_ALLOWLIST.has(specifier))
    .map((specifier) => `bundle loads ${specifier}`);
  if (scan.nonLiteralLoads > 0) problems.push("bundle contains a non-literal dynamic load");
  for (const error of scan.errors) problems.push(`bundle does not parse: ${error}`);
  return problems;
};

const checkBundle = (core: string): void => {
  const problems = bundleProblems(core);
  if (problems.length > 0) throw new Error(`core isolation: ${problems.join("; ")}`);
  console.log("ok - core bundle loads only effect");
};

const expectBundleFailure = (label: string, source: string, core: string): void => {
  const index = join(core, "src", "index.ts");
  const original = readFileSync(index, "utf8");
  writeFileSync(index, `${original}${source}`);
  const build = run("bun", ["run", "build"], core);
  writeFileSync(index, original);
  if (build.status !== 0) throw new Error(`core isolation: canary build failed\n${build.output}`);
  if (bundleProblems(core).length === 0) {
    throw new Error(`core isolation: ${label} was not rejected`);
  }
  console.log(`ok - ${label} is rejected`);
  step("rebuild core", "bun", ["run", "build"], core);
};

const listed = run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], repo);
if (listed.status !== 0) throw new Error(`git ls-files failed:\n${listed.output}`);

const root = mkdtempSync(join(tmpdir(), "uaf-core-isolation-"));
try {
  for (const file of listed.output.split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(repo, file), join(root, file));
  }
  const core = join(root, "packages", "core");

  step(
    "frozen install of core dependencies only",
    "bun",
    ["install", "--frozen-lockfile", "--filter", "@uragentfriends/core"],
    root,
  );
  rmSync(join(root, "apps"), { recursive: true, force: true });
  for (const entry of readdirSync(join(root, "packages"))) {
    if (entry !== "core") rmSync(join(root, "packages", entry), { recursive: true, force: true });
  }
  const installed = readdirSync(join(core, "node_modules")).filter((name) => name !== ".bin");
  if (installed.join(",") !== "effect") {
    throw new Error(
      `core isolation: expected only effect in core/node_modules, found ${installed}`,
    );
  }
  console.log("ok - core resolves only its declared dependency (effect)");

  const coreTsconfig = JSON.parse(readFileSync(join(core, "tsconfig.json"), "utf8")) as {
    compilerOptions?: { types?: unknown; lib?: unknown };
  };
  const options = coreTsconfig.compilerOptions ?? {};
  if (JSON.stringify(options.types) !== "[]" || options.lib !== undefined) {
    throw new Error(
      'core isolation: core tsconfig must set "types": [] and must not override "lib"',
    );
  }
  console.log("ok - core tsconfig adds no platform types or libs");
  step("typecheck core source without platform types", tsc, ["-p", "tsconfig.json"], core);
  step("test core", "bun", ["test", "./test"], core);
  step("build core", "bun", ["run", "build"], core);
  checkBundle(core);

  expectFailure(
    "a platform global in core",
    "canary-platform.ts",
    "export const home = process.env.HOME;\n",
    "process",
    core,
  );
  expectFailure(
    "an adapter import from core",
    "canary-adapter.ts",
    'export { descriptor } from "@uragentfriends/runtimes";\n',
    "@uragentfriends/runtimes",
    core,
  );
  expectBundleFailure(
    "a hidden dynamic load in the core bundle",
    'const driver = "bun:sqlite";\nexport const loadDriver = (): Promise<unknown> => import(driver);\n',
    core,
  );
  checkBundle(core);
  console.log("Core isolation OK");
} finally {
  if (keep) console.log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
