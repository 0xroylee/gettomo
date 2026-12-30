import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { bundledSkillNames } from "../apps/cli/src/skill-documents.ts";

export interface ChangeClassification {
  readonly code: boolean;
  readonly core: boolean;
}

export interface DiffResult {
  readonly range: string | null;
  readonly paths: ReadonlyArray<string> | null;
}

const bundledDocuments = new Set(bundledSkillNames.map((name) => `skills/${name}/SKILL.md`));
const isDocsOnlyPath = (path: string): boolean =>
  (path.endsWith(".md") && !bundledDocuments.has(path)) || path.startsWith("brand/");

const isCoreSensitivePath = (path: string): boolean =>
  path.startsWith("packages/core/") ||
  path.startsWith("scripts/") ||
  path.startsWith("tests/architecture/") ||
  path.startsWith(".github/workflows/") ||
  path === "bun.lock" ||
  path === "bunfig.toml" ||
  /(?:^|\/)package\.json$/u.test(path) ||
  /(?:^|\/)tsconfig[^/]*\.json$/u.test(path);

/**
 * Classifies changed repository paths into CI job flags.
 *
 * Empty path lists fall back to `{ code: true, core: true }` so CI never
 * skips checks on an unresolved diff.
 */
export const classifyPaths = (paths: ReadonlyArray<string>): ChangeClassification => {
  if (paths.length === 0) return { code: true, core: true };
  if (paths.every(isDocsOnlyPath)) return { code: false, core: false };
  return {
    code: true,
    core: paths.some(isCoreSensitivePath),
  };
};

const runGit = (repoDir: string, args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

const parseNullDelimited = (stdout: string): ReadonlyArray<string> =>
  stdout.split("\0").filter((entry) => entry.length > 0);

/**
 * Resolves the pull request diff range and lists changed paths using
 * `--no-renames -z` so cross-category renames emit both old and new paths
 * without C-style filename escaping.
 */
export const diffChangedPaths = (
  repoDir: string,
  options: { eventName: string; baseSha?: string | undefined },
): DiffResult => {
  if (options.eventName !== "pull_request") {
    return { range: null, paths: null };
  }

  const hasSecondParent =
    runGit(repoDir, ["rev-parse", "--verify", "--quiet", "HEAD^2"]).status === 0;
  if (hasSecondParent) {
    const range = "HEAD^1..HEAD";
    const diff = runGit(repoDir, ["diff", "--no-renames", "-z", "--name-only", range]);
    if (diff.status === 0) {
      return { range, paths: parseNullDelimited(diff.stdout) };
    }
  }

  const baseSha = options.baseSha?.trim();
  if (baseSha) {
    const range = `${baseSha}...HEAD`;
    const diff = runGit(repoDir, ["diff", "--no-renames", "-z", "--name-only", range]);
    if (diff.status === 0) {
      return { range, paths: parseNullDelimited(diff.stdout) };
    }
  }

  return { range: null, paths: null };
};

if (import.meta.main) {
  const eventName = process.env["EVENT_NAME"] ?? "";
  const baseSha = process.env["BASE_SHA"];
  const diff = diffChangedPaths(process.cwd(), { eventName, baseSha });
  const classification =
    diff.paths === null ? { code: true, core: true } : classifyPaths(diff.paths);

  const output = [
    `code=${classification.code}`,
    `core=${classification.core}`,
    `range=${diff.range ?? ""}`,
    "",
  ].join("\n");

  const githubOutput = process.env["GITHUB_OUTPUT"];
  if (githubOutput) {
    appendFileSync(githubOutput, output, "utf8");
  } else {
    process.stdout.write(output);
  }
}
