import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import cli from "../apps/cli/package.json" with { type: "json" };

// The final assertion rejects even a trailing newline. Numeric identifiers cannot
// have leading zeros, including in prereleases.
export const SEMVER_PATTERN =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$(?![\s\S])/;

function validateVersion(version: string): void {
  if (!SEMVER_PATTERN.test(version))
    throw new Error(`Invalid release version: ${JSON.stringify(version)}`);
}

export function isPrerelease(version: string): boolean {
  validateVersion(version);
  return version.includes("-");
}

export function validateReleaseTag(tag: string, manifestVersion: string): void {
  validateVersion(manifestVersion);
  if (tag !== `v${manifestVersion}`)
    throw new Error(`Release tag ${JSON.stringify(tag)} must match v${manifestVersion}`);
}

const releaseHeading = /^ {0,3}## \[([^\]]+)\](?:[ \t]+-[ \t]+\d{4}-\d{2}-\d{2})?[ \t]*$/;
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export function extractReleaseNotes(changelog: string, version: string): string {
  validateVersion(version);
  const body: string[] = [];
  const prose: string[] = [];
  let fence: string | undefined;
  let inComment = false;
  let inSection = false;
  let found = false;
  let hasCode = false;

  const lines = changelog.split("\n");
  for (const source of lines) {
    const line = source.replace(/\r$/, "");
    const [, marker = "", info = ""] = fenceLine.exec(line) ?? [];
    if (fence) {
      if (inSection) body.push(source);
      if (marker.startsWith(fence) && !info.trim()) fence = undefined;
      else if (inSection && line.trim()) hasCode = true;
      continue;
    }
    if (!inComment && marker && !(marker.startsWith("`") && info.includes("`"))) {
      fence = marker;
      if (inSection) body.push(source);
      continue;
    }

    const wasInComment = inComment;
    const visible = (inComment ? "<!--" + line : line).replace(
      /<!--.*?(-->|$)/g,
      (_comment, end: string) => {
        inComment = end === "";
        return "";
      },
    );
    if (!wasInComment && /^ {0,3}##(?:[ \t]|$)/.test(line)) {
      inSection = releaseHeading.exec(line)?.[1] === version;
      if (inSection) {
        if (found) throw new Error(`Duplicate changelog section for [${version}]`);
        found = true;
      }
      continue;
    }
    if (inSection) {
      body.push(source);
      prose.push(visible);
    }
  }

  if (!found) throw new Error(`Missing changelog section for [${version}]`);
  const hasText = prose.some(
    (line, index) =>
      line.trim() &&
      !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) &&
      !/^ {0,3}(?:=+|-+|\*|\+|\d+[.)])[ \t]*$/.test(line) &&
      !/^ {0,3}(?:=+|-+)[ \t]*$/.test(prose[index + 1] ?? ""),
  );
  if (!hasCode && !hasText) throw new Error(`Empty changelog section for [${version}]`);
  return body.join("\n").trim();
}

export interface ReleaseMetadata {
  readonly name: "gettomo";
  readonly version: string;
  readonly file: string;
  readonly size: number;
  readonly sha256: string;
  readonly files: readonly string[];
}

export function validateReleaseMetadata(raw: unknown, version: string): ReleaseMetadata {
  validateVersion(version);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("Release metadata must be a JSON object");
  const {
    name,
    version: recordedVersion,
    file,
    size,
    sha256,
    files,
  } = raw as Record<string, unknown>;
  if (name !== "gettomo") throw new Error("Release metadata name must be gettomo");
  if (recordedVersion !== version) throw new Error(`Release metadata version must be ${version}`);
  if (file !== `gettomo-${version}.tgz`)
    throw new Error(`Release metadata file must be gettomo-${version}.tgz`);
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
    throw new Error("Release metadata size must be a positive safe integer");
  if (typeof sha256 !== "string" || sha256.length !== 64 || !/^[0-9a-f]{64}$/.test(sha256))
    throw new Error("Release metadata sha256 must be 64 lowercase hexadecimal characters");
  const expectedFiles = ["package/README.md", "package/gettomo.js", "package/package.json"];
  if (
    !Array.isArray(files) ||
    files.length !== expectedFiles.length ||
    !expectedFiles.every((entry, index) => entry === files[index])
  )
    throw new Error(`Release metadata files must match ${expectedFiles.join(", ")} in order`);
  return { name, version, file, size, sha256, files };
}

export function renderReleaseBody({
  version,
  notes,
  metadata,
}: {
  version: string;
  notes: string;
  metadata: ReleaseMetadata;
}): string {
  return [
    notes,
    "",
    "## Package Verification",
    "",
    `- Tarball: \`${metadata.file}\``,
    `- Size: ${metadata.size} bytes`,
    `- SHA-256: \`${metadata.sha256}\``,
    "",
    "Install from the attached verified tarball.",
    "",
    `\`\`\`sh\nnpm install -g --prefix ~/.local ./${metadata.file}\n\`\`\``,
    "",
    "Install from npm once the version is published.",
    "",
    `\`\`\`sh\nnpm install -g gettomo@${version}\n\`\`\``,
    "",
  ].join("\n");
}

async function main([command, ...args]: string[]): Promise<void> {
  if (command !== "check" && command !== "render")
    throw new Error("Usage: bun scripts/release-notes.ts <check|render> [options]");

  const commonOptions = {
    version: { type: "string" },
    tag: { type: "string" },
    changelog: { type: "string" },
  } as const;
  const renderOptions = {
    meta: { type: "string" },
    output: { type: "string" },
    tarball: { type: "string" },
  } as const;
  const { values } = parseArgs({
    args,
    options: { ...commonOptions, ...renderOptions },
  });
  for (const [flag, value] of Object.entries(values)) {
    if (command === "check" && Object.hasOwn(renderOptions, flag))
      throw new Error(`Unknown option --${flag} for check`);
    if (value === "") throw new Error(`--${flag} requires a value`);
  }
  const { version = cli.version, tag, changelog = "CHANGELOG.md", meta, output, tarball } = values;
  validateVersion(version);
  if (tag !== undefined) validateReleaseTag(tag, version);
  const notes = extractReleaseNotes(await Bun.file(changelog).text(), version);
  if (command === "check") {
    console.log(`OK: release notes for ${version}`);
    return;
  }

  if (!meta) throw new Error("render requires --meta <path>");
  const metadata = validateReleaseMetadata(await Bun.file(meta).json(), version);
  if (tarball) {
    const bytes = await Bun.file(tarball).bytes();
    if (bytes.byteLength !== metadata.size)
      throw new Error(`Tarball byte size does not match release metadata: ${tarball}`);
    if (createHash("sha256").update(bytes).digest("hex") !== metadata.sha256)
      throw new Error(`Tarball SHA-256 does not match release metadata: ${tarball}`);
  }
  const markdown = renderReleaseBody({ version, notes, metadata });
  if (output) await Bun.write(output, markdown);
  else process.stdout.write(markdown);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`release-notes: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
