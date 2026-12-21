import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import cli from "../apps/cli/package.json" with { type: "json" };

// Builds a local release archive of the friends CLI: one Bun bundle, a manifest without
// workspace links and the README quick start. Nothing is published.
const { values } = parseArgs({ options: { version: { type: "string" } } });
const version = values.version ?? cli.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
  throw new Error(`Invalid release version: ${version}`);

const root = join(import.meta.dir, "..");
const manifestPath = join(root, "apps/cli/package.json");
const release = join(root, "dist", "release");
const stage = mkdtempSync(join(tmpdir(), "friends-release-"));
try {
  // The CLI reads only `version` from its workspace manifest. Supply just that field, so the
  // bundle never embeds the private workspace links, and a staged release can set its own.
  const result = await Bun.build({
    entrypoints: [join(root, "apps/cli/src/main.ts")],
    target: "bun",
    outdir: stage,
    naming: "friends.js",
    plugins: [
      {
        name: "release-version",
        setup(build) {
          build.onLoad({ filter: /[\\/]apps[\\/]cli[\\/]package\.json$/ }, (args) =>
            args.path === manifestPath
              ? { contents: JSON.stringify({ version }), loader: "json" }
              : undefined,
          );
        },
      },
    ],
  });
  if (!result.success) throw new AggregateError(result.logs, "Bundling the CLI failed");
  chmodSync(join(stage, "friends.js"), 0o755);

  const repository = "https://github.com/0xroylee/uragentfriends";
  const manifest = {
    name: "friends",
    version,
    description: cli.description,
    type: "module",
    bin: { friends: "friends.js" },
    files: ["friends.js"],
    engines: { bun: ">=1.4.4" },
    repository: { type: "git", url: "git+" + repository + ".git" },
  };
  await Bun.write(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  const docs = (path: string) => `${repository}/blob/develop/${path}`;
  await Bun.write(
    join(stage, "README.md"),
    [
      "# friends",
      "",
      `Version ${version} of the \`friends\` command-line tool from [GetTomo](${docs("README.md")}). It coordinates local coding agents, called friends, through [Paseo](https://paseo.sh) or a [local terminal runtime](${docs("docs/terminal-runtimes.md")}).`,
      "",
      "## Install",
      "",
      "You need [Bun](https://bun.sh) 1.4.4 or newer on your `PATH`. Install this archive into a prefix you own, then put its `bin` directory on your `PATH`.",
      "",
      "```sh",
      `npm install -g --prefix ~/.local ./friends-${version}.tgz --offline --no-audit --no-fund`,
      'export PATH="$HOME/.local/bin:$PATH"',
      "friends --version",
      "```",
      "",
      `Before upgrading, stop the daemon and back up your data directory. See [upgrade and roll back](${docs("docs/release.md")}).`,
      "",
      "## Quick start",
      "",
      "```sh",
      "friends init",
      "friends models",
      "friends create alex --preset manager --model claude/claude-opus-5-5",
      "friends create max --preset engineer --model codex/gpt-6.2-sol",
      "friends group create engineering --lead alex --members alex,max",
      'friends ask @engineering "Investigate the login issue"',
      "friends tasks",
      "```",
      "",
      "`friends --help` lists every command, and `friends <command> --help` explains one.",
      "",
      `[Documentation](${docs("README.md")}) · [Slack](${docs("docs/slack.md")}) · [Terminal runtimes](${docs("docs/terminal-runtimes.md")}) · [Releases](${docs("docs/release.md")})`,
      "",
    ].join("\n"),
  );

  // Pack inside the stage with an empty npm configuration: no registry, token or user setting.
  const packed = join(stage, "packed");
  mkdirSync(packed);
  const env = { PATH: process.env["PATH"], HOME: stage };
  const options = { cwd: stage, env, encoding: "utf8", timeout: 60_000 } as const;
  const npm = Bun.which("npm");
  if (npm)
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
  else
    execFileSync(
      process.execPath,
      ["pm", "pack", "--destination", packed, "--ignore-scripts"],
      options,
    );
  const [archive] = readdirSync(packed).filter((file) => file.endsWith(".tgz"));
  if (!archive) throw new Error("Packing did not produce a tarball");

  // Write only this version's two files. Other files in dist/release are left alone.
  mkdirSync(release, { recursive: true });
  const stem = `friends-${version}`;
  const tarball = join(release, stem + ".tgz");
  copyFileSync(join(packed, archive), tarball);
  const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .trimEnd()
    .split("\n")
    .toSorted();
  const bytes = new Uint8Array(await Bun.file(tarball).arrayBuffer());
  await Bun.write(
    join(release, stem + ".json"),
    JSON.stringify(
      {
        name: manifest.name,
        version,
        file: stem + ".tgz",
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        files,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(tarball);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
