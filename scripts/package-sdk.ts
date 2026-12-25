import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import sdkManifest from "../packages/sdk/package.json" with { type: "json" };
import { scanModule } from "./architecture.ts";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const NODE20_SAFE_BUILTINS = new Set(["node:child_process", "node:path", "node:string_decoder"]);
const TS_EXTENSION = /\.[cm]?tsx?$/u;

const secrets: ReadonlyArray<[string, RegExp]> = [
  ["a Slack token", /\bxox[abposr]-\d+-[A-Za-z0-9-]{8,}/u],
  ["a Slack app token", /\bxapp-\d+-[A-Z0-9]+-\d+-[a-f0-9]{16,}/u],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})/u],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/u],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/u],
  ["a home directory path", /\/(?:Users|home)\/[A-Za-z0-9._-]+\/(?!\.\.\.)/u],
];
const absoluteFriendPath =
  /(?:^|[\s"'`=(:])\/(?:[^\s"'`/]+\/)*\.(?:agent-friends|gettomo)\/friends\//u;

const { values } = parseArgs({ options: { version: { type: "string" } } });
const version = values.version ?? sdkManifest.version;
if (!SEMVER.test(version)) {
  throw new Error(`Invalid SDK release version: ${version}`);
}

const root = join(import.meta.dir, "..");
const sdkDir = join(root, "packages", "sdk");
const distDir = join(sdkDir, "dist");
const releaseDir = join(root, "dist", "release");

const distEntries = readdirSync(distDir, { withFileTypes: true }).toSorted((a, b) =>
  a.name.localeCompare(b.name),
);
for (const entry of distEntries) {
  if (!entry.isFile()) {
    throw new Error(`Unexpected non-file entry in packages/sdk/dist: ${entry.name}`);
  }
}
const distFiles = distEntries.map((entry) => entry.name);
if (!distFiles.includes("index.js") || !distFiles.includes("index.d.ts")) {
  throw new Error("packages/sdk/dist must contain index.js and index.d.ts; run build first");
}

for (const file of distFiles) {
  if (!file.endsWith(".js") && !file.endsWith(".d.ts")) {
    throw new Error(`Unexpected file in packages/sdk/dist: ${file}`);
  }
  const fullPath = join(distDir, file);
  const source = readFileSync(fullPath, "utf8");
  const scan = scanModule(fullPath, source);
  if (scan.errors.length > 0) {
    throw new Error(`Cannot parse ${file}: ${scan.errors[0]}`);
  }
  if (scan.nonLiteralLoads > 0) {
    throw new Error(`Non-literal module load in ${file}`);
  }
  if (file.endsWith(".d.ts") && scan.libReferences.some((lib) => /^(dom|bun)(?:\.|$)/u.test(lib))) {
    throw new Error(`Platform lib reference found in ${file}`);
  }
  if (scan.bunGlobals > 0) {
    throw new Error(`Bun global reference found in ${file}`);
  }
  for (const specifier of scan.specifiers) {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      if (TS_EXTENSION.test(specifier)) {
        throw new Error(
          `Relative specifier ${specifier} in ${file} must not reference a TypeScript extension`,
        );
      }
      const target = resolve(dirname(fullPath), specifier);
      const rel = relative(distDir, target);
      if (rel.startsWith("..") || resolve(distDir, rel) !== target) {
        throw new Error(`Relative specifier ${specifier} in ${file} escapes dist/`);
      }
      const expectedTarget =
        file.endsWith(".d.ts") && target.endsWith(".js") ? `${target.slice(0, -3)}.d.ts` : target;
      if (!existsSync(expectedTarget)) {
        throw new Error(
          `Relative specifier ${specifier} in ${file} does not resolve to shipped file ${relative(distDir, expectedTarget)}`,
        );
      }
      continue;
    }
    if (file.endsWith(".d.ts")) {
      throw new Error(`Declaration file ${file} must stay platform-type-free; found ${specifier}`);
    }
    if (!NODE20_SAFE_BUILTINS.has(specifier)) {
      throw new Error(
        `SDK bundle ${file} may import only Node 20+ allowlisted node:* builtins; found ${specifier}`,
      );
    }
  }
}

const stage = mkdtempSync(join(tmpdir(), "gettomo-sdk-release-"));
try {
  const stageDist = join(stage, "dist");
  mkdirSync(stageDist, { recursive: true });
  for (const file of distFiles) {
    copyFileSync(join(distDir, file), join(stageDist, file));
  }
  copyFileSync(join(sdkDir, "README.md"), join(stage, "README.md"));

  const repository = "https://github.com/0xroylee/gettomo";
  const manifest = {
    name: "@gettomo/sdk",
    version,
    license: "MIT",
    description: sdkManifest.description,
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
        default: "./dist/index.js",
      },
    },
    files: ["dist", "README.md"],
    engines: { node: ">=20", bun: ">=1.4.4" },
    repository: { type: "git", url: `git+${repository}.git`, directory: "packages/sdk" },
  };
  await Bun.write(join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const packed = join(stage, "packed");
  mkdirSync(packed);
  const env = { PATH: process.env["PATH"], HOME: stage };
  const options = { cwd: stage, env, encoding: "utf8", timeout: 60_000 } as const;
  const npm = Bun.which("npm");
  if (npm) {
    execFileSync(
      npm,
      [
        "pack",
        "--pack-destination",
        packed,
        "--offline",
        "--ignore-scripts",
        "--no-update-notifier",
        "--userconfig",
        join(stage, "npmrc"),
        "--globalconfig",
        join(stage, "global-npmrc"),
      ],
      options,
    );
  } else {
    execFileSync(
      process.execPath,
      ["pm", "pack", "--destination", packed, "--ignore-scripts"],
      options,
    );
  }

  const [archive] = readdirSync(packed).filter((entry) => entry.endsWith(".tgz"));
  if (!archive) throw new Error("Packing @gettomo/sdk did not produce a tarball");
  const packedTarball = join(packed, archive);

  const tarEntries = execFileSync("tar", ["-tzf", packedTarball], { encoding: "utf8" })
    .trimEnd()
    .split("\n")
    .toSorted();
  const tarTypes = execFileSync("tar", ["-tvzf", packedTarball], { encoding: "utf8" })
    .trimEnd()
    .split("\n");
  if (tarTypes.length !== tarEntries.length || tarTypes.some((line) => !line.startsWith("-"))) {
    throw new Error("SDK tarball must contain only regular files");
  }
  const expectedEntries = [
    "package/README.md",
    ...distFiles.map((f) => `package/dist/${f}`),
    "package/package.json",
  ].toSorted();
  if (JSON.stringify(tarEntries) !== JSON.stringify(expectedEntries)) {
    throw new Error(
      `SDK tarball files mismatch: expected ${expectedEntries.join(", ")}, found ${tarEntries.join(", ")}`,
    );
  }

  const forbiddenFields = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
    "workspaces",
  ];
  const packedPkg = JSON.parse(
    execFileSync("tar", ["-xOzf", packedTarball, "package/package.json"], { encoding: "utf8" }),
  ) as Record<string, unknown>;
  for (const key of forbiddenFields) {
    if (key in packedPkg) {
      throw new Error(`SDK tarball has forbidden manifest field ${key}`);
    }
  }
  if (/(workspace|file|link):/u.test(JSON.stringify(packedPkg))) {
    throw new Error("SDK tarball package.json has a workspace:, file:, or link: reference");
  }

  for (const entry of tarEntries) {
    const text = execFileSync("tar", ["-xOzf", packedTarball, entry], { encoding: "utf8" });
    if (/(?:workspace|link):/u.test(text)) {
      throw new Error(`SDK tarball entry ${entry} embeds a workspace: or link: reference`);
    }
    const leaked = secrets.find(([, pattern]) => pattern.test(text));
    if (leaked || absoluteFriendPath.test(text)) {
      throw new Error(
        `SDK tarball entry ${entry} contains ${leaked ? leaked[0] : "an absolute Friends path"}`,
      );
    }
  }

  mkdirSync(releaseDir, { recursive: true });
  const stem = `gettomo-sdk-${version}`;
  const tarball = join(releaseDir, `${stem}.tgz`);
  copyFileSync(packedTarball, tarball);
  const bytes = new Uint8Array(await Bun.file(tarball).arrayBuffer());
  await Bun.write(
    join(releaseDir, `${stem}.json`),
    `${JSON.stringify(
      {
        name: manifest.name,
        version,
        file: `${stem}.tgz`,
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        files: tarEntries,
      },
      null,
      2,
    )}\n`,
  );
  console.log(tarball);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
