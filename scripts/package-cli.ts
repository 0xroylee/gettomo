import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import cli from "../apps/cli/package.json" with { type: "json" };

// Builds a local release archive of the gettomo CLI: one Bun bundle, a manifest without
// workspace links and the README quick start. Nothing is published.
const { values } = parseArgs({ options: { version: { type: "string" } } });
const version = values.version ?? cli.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
  throw new Error(`Invalid release version: ${version}`);

const root = join(import.meta.dir, "..");
const manifestPath = join(root, "apps/cli/package.json");
const release = join(root, "dist", "release");
const stage = mkdtempSync(join(tmpdir(), "gettomo-release-"));
try {
  // The CLI reads only `version` from its workspace manifest. Supply just that field, so the
  // bundle never embeds the private workspace links, and a staged release can set its own.
  const result = await Bun.build({
    entrypoints: [join(root, "apps/cli/src/main.ts")],
    target: "bun",
    outdir: stage,
    naming: "gettomo.js",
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
  chmodSync(join(stage, "gettomo.js"), 0o755);

  const repository = "https://github.com/0xroylee/gettomo";
  const manifest = {
    name: "gettomo",
    version,
    license: "MIT",
    description: cli.description,
    type: "module",
    bin: { gettomo: "gettomo.js" },
    files: ["gettomo.js"],
    engines: { bun: ">=1.4.4" },
    repository: { type: "git", url: "git+" + repository + ".git" },
  };
  await Bun.write(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  const docs = (path: string) => `${repository}/blob/v${version}/${path}`;
  await Bun.write(
    join(stage, "README.md"),
    [
      "# GetTomo",
      "",
      `Version ${version} of the \`gettomo\` command-line tool from [GetTomo](${docs("README.md")}). It bridges a chat headquarters in Slack, Telegram, and Discord to teams, leaders, and teammates running local sessions across [Paseo](https://paseo.sh) and [terminal runtimes](${docs("docs/terminal-runtimes.md")}) such as Orca, Herdr, and Rex.`,
      "",
      "## Install",
      "",
      "You need [Bun](https://bun.sh) 1.4.4 or newer on your `PATH`.",
      "",
      "```sh",
      "npm install -g gettomo@latest",
      "gettomo --version",
      "```",
      "",
      `Before upgrading, stop the daemon and back up your data directory. See [upgrade and roll back](${docs("docs/release.md")}).`,
      "",
      "## Local skills",
      "",
      "Run `gettomo skill install verification` offline, or choose `investigation` or `diff-review`. Installation leaves teammate access unchanged. See `gettomo skill --help` for how to grant and select a skill.",
      "",
      "## Quick start",
      "",
      "Start Paseo and sign in to a model provider, or choose a terminal runtime. In a trusted project with a `package.json`, run `gettomo setup` to select your runtime and create the `@engineering` starter team with `alex` as leader and `max` as teammate. Each model turn uses your provider quota or incurs charges.",
      "",
      "```sh",
      "gettomo setup",
      'gettomo ask @engineering "Have max identify the test command in package.json. Summarize the result. Read only."',
      "gettomo tasks",
      "```",
      "",
      `The optional [Vercel Factory plugin](${docs("plugins/vercel-factory/README.md")}) runs Board tasks on local Paseo or Orca without chat pairing. See [Team Manager](${docs("plugins/team-manager/README.md")}) for daily plans and [GitHub Review](${docs("plugins/github-review/README.md")}) for read-only PR checks in Slack.`,
      "",
      "`gettomo --help` lists every command, and `gettomo <command> --help` explains one.",
      "",
      `[Documentation](${docs("README.md")}) · [Glossary](${docs("GLOSSARY.md")}) · [AI agent setup](${docs("docs/agent-setup.md")}) · [Slack](${docs("docs/slack.md")}) · [Telegram and Discord](${docs("docs/bots.md")}) · [Terminal runtimes](${docs("docs/terminal-runtimes.md")}) · [Releases](${docs("docs/release.md")})`,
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
  const stem = `gettomo-${version}`;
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
