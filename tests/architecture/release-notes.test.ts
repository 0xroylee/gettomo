import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cli from "../../apps/cli/package.json" with { type: "json" };
import {
  extractReleaseNotes,
  isPrerelease,
  renderReleaseBody,
  SEMVER_PATTERN,
  validateReleaseMetadata,
  validateReleaseTag,
} from "../../scripts/release-notes.ts";

const root = join(import.meta.dir, "../..");
const version = "0.3.0";
const heading = `## [${version}] - 2026-12-23`;
const notes = "### Added\n\n- A release note.";
const changelog = `${heading}\n\n${notes}\n\n## [0.2.0]\n\n- Older note.\n`;
const tarballBytes = "tarball fixture";
const metadata = {
  name: "gettomo",
  version,
  file: `gettomo-${version}.tgz`,
  size: tarballBytes.length,
  sha256: createHash("sha256").update(tarballBytes).digest("hex"),
  files: ["package/README.md", "package/gettomo.js", "package/package.json"],
};

function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, "scripts/release-notes.ts", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test("the repository manifest has a release section and a matching tag", async () => {
  const currentVersion = cli.version;
  const markdown = await Bun.file(join(root, "CHANGELOG.md")).text();
  expect(extractReleaseNotes(markdown, currentVersion)).not.toBe("");
  expect(() => validateReleaseTag(`v${currentVersion}`, currentVersion)).not.toThrow();
});

test("README onboarding prompts pin agent-setup.md to the current release tag", async () => {
  const expectedUrl = `https://raw.githubusercontent.com/0xroylee/gettomo/v${cli.version}/docs/agent-setup.md`;
  const mutableUrl =
    "https://raw.githubusercontent.com/0xroylee/gettomo/develop/docs/agent-setup.md";
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const markdown = await Bun.file(join(root, file)).text();
    const promptFence = /```text\r?\n([\s\S]*?)```/.exec(markdown)?.[1] ?? "";
    expect(promptFence).toContain(expectedUrl);
    expect(markdown).not.toContain(mutableUrl);
  }
  const runbook = await Bun.file(join(root, "docs/agent-setup.md")).text();
  expect(runbook).not.toContain(mutableUrl);
});

test.each([
  "0.3",
  "01.0.0",
  "1.0.0-",
  "v0.3.0",
  "1.0.0-rc..1",
  "1.0.0..1",
  "1.0.0-01",
  "1.0.0+build",
  " 1.0.0",
  "1.0.0\n",
])("rejects invalid version %j", (invalid) => {
  expect(SEMVER_PATTERN.test(invalid)).toBe(false);
  expect(() => isPrerelease(invalid)).toThrow("Invalid release version");
  expect(() => extractReleaseNotes(changelog, invalid)).toThrow("Invalid release version");
  expect(() => validateReleaseTag(`v${invalid}`, invalid)).toThrow("Invalid release version");
});

test("distinguishes stable releases and prereleases", () => {
  expect(isPrerelease(version)).toBe(false);
  expect(isPrerelease("0.3.0-rc.1")).toBe(true);
});

test.each(["v0.3.1", "0.3.0"])("rejects a mismatched tag %s", (tag) => {
  expect(() => validateReleaseTag(tag, version)).toThrow("must match v0.3.0");
});

test("requires exactly one matching changelog section", () => {
  expect(() => extractReleaseNotes(changelog, "0.4.0")).toThrow("Missing changelog section");
  expect(() => extractReleaseNotes(changelog + heading, version)).toThrow(
    "Duplicate changelog section",
  );
});

test.each([" ", "  ", "   "])("rejects duplicate headings indented with %j", (indent) => {
  expect(() => extractReleaseNotes(changelog + indent + heading, version)).toThrow(
    "Duplicate changelog section",
  );
});

test("extracts a dotted prerelease from a CRLF changelog and preserves its line endings", () => {
  const prerelease = "0.3.1-rc.1";
  const markdown = changelog.replace(version, prerelease).replaceAll("\n", "\r\n");
  expect(extractReleaseNotes(markdown, prerelease)).toBe(notes.replaceAll("\n", "\r\n"));
});

test("preserves comments within real notes without treating commented headings as sections", () => {
  const body = `<!-- Draft:\n${heading}\n-->\n${notes}`;
  expect(extractReleaseNotes(`${heading}\n${body}`, version)).toBe(body);
});

test.each([
  "",
  "\n \n",
  "\n### Added\n\n#### Details\n",
  "\n<!-- Draft -->\n",
  "\n### Added\n<!-- Draft\n- Hidden item\n-->\n",
  "\n<!-- Draft\n```\nHidden code\n```\n-->\n",
  "\n## Other heading\n\n- Text outside the section.",
])("rejects sections without content %j", (body) => {
  expect(() => extractReleaseNotes(heading + "\n" + body, version)).toThrow(
    "Empty changelog section",
  );
});

test.each(["```markdown", "~~~~markdown"])(
  "ignores version headings inside %s fences",
  (opening) => {
    const closing = opening.replace(/markdown$/, "");
    const example = `${opening}\n${heading}\n## [0.2.0]\n${closing}`;
    expect(() => extractReleaseNotes(example, version)).toThrow("Missing changelog section");
    expect(extractReleaseNotes(`${example}\n${changelog}`, version)).toBe(notes);
    expect(extractReleaseNotes(`${heading}\n${example}\n${notes}`, version)).toBe(
      `${example}\n${notes}`,
    );
  },
);

test.each([
  ["name", "other"],
  ["version", "0.3.1"],
  ["file", "other.tgz"],
  ["size", 0],
  ["size", -1],
  ["size", 1.5],
  ["size", Number.MAX_SAFE_INTEGER + 1],
  ["sha256", "BAD"],
  ["sha256", "A".repeat(64)],
  ["files", []],
  ["files", [1, 2, 3]],
  ["files", ["", "", ""]],
  ["files", ["package/LICENSE", "package/gettomo.js", "package/package.json"]],
  ["files", metadata.files.toReversed()],
])("rejects invalid metadata %s = %j", (field, value) => {
  expect(() => validateReleaseMetadata({ ...metadata, [field as string]: value }, version)).toThrow(
    `metadata ${field}`,
  );
});

test("renders exact notes and package verification details", () => {
  const body = renderReleaseBody({
    version,
    notes: extractReleaseNotes(changelog, version),
    metadata: validateReleaseMetadata(metadata, version),
  });
  expect(body.startsWith(notes + "\n\n## Package Verification\n")).toBe(true);
  expect(body).toContain(metadata.file);
  expect(body).toContain(metadata.sha256);
  expect(body).toContain(`${metadata.size} bytes`);
  expect(body).toContain(`npm install -g --prefix ~/.local ./${metadata.file}`);
  expect(body).toContain(`npm install -g gettomo@${version}`);
});

test("check CLI accepts the real release tag and rejects a mismatch", () => {
  expect(run("check", "--tag", `v${cli.version}`)).toEqual({
    code: 0,
    stdout: `OK: release notes for ${cli.version}\n`,
    stderr: "",
  });
  const mismatch = run("check", "--tag", "v99.0.0");
  expect(mismatch.code).toBe(1);
  expect(mismatch.stderr).toContain(`must match v${cli.version}`);
});

test("render CLI writes verified notes and rejects tarball size or digest mismatches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-release-notes-"));
  try {
    const meta = join(dir, "metadata.json");
    const output = join(dir, "notes.md");
    const tarball = join(dir, metadata.file);
    const source = join(dir, "changelog.md");
    await Bun.write(meta, JSON.stringify(metadata));
    await Bun.write(tarball, tarballBytes);
    await Bun.write(source, changelog);
    const args = [
      "render",
      "--version",
      version,
      "--meta",
      meta,
      "--tarball",
      tarball,
      "--changelog",
      source,
    ];
    const result = run(...args, "--output", output);
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(await Bun.file(output).text()).toBe(
      renderReleaseBody({ version, notes, metadata: validateReleaseMetadata(metadata, version) }),
    );
    await Bun.write(meta, JSON.stringify({ ...metadata, size: metadata.size + 10 }));
    const wrongSize = run(...args);
    expect(wrongSize.code).toBe(1);
    expect(wrongSize.stderr).toContain("Tarball byte size does not match");

    await Bun.write(meta, JSON.stringify(metadata));
    await Bun.write(tarball, "x".repeat(metadata.size));
    const mismatch = run(...args);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stderr).toContain("Tarball SHA-256 does not match");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  [["render"], "requires --meta"],
  [["render", "--meta"], "--meta"],
  [["check", "--tag", "--version", version], "--tag"],
  [["check", "--unknown"], "--unknown"],
  [["check", "--meta", "metadata.json"], "--meta"],
  [["check", "--changelog="], "--changelog"],
])("rejects invalid CLI arguments %j", (args, message) => {
  const result = run(...(args as string[]));
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(message as string);
});
