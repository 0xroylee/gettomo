import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyPaths, diffChangedPaths } from "../../scripts/classify-changes.ts";

const repos: string[] = [];

afterAll(() => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true });
});

const git = (repo: string, args: ReadonlyArray<string>): string => {
  const res = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
};

const writeRepoFile = (repo: string, relPath: string, content = "x\n"): void => {
  const abs = join(repo, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
};

const commitAll = (repo: string, message: string): string => {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
};

const initRepo = (initialFiles: Record<string, string>): { repo: string; baseSha: string } => {
  const repo = mkdtempSync(join(tmpdir(), "gettomo-ci-changes-"));
  repos.push(repo);
  git(repo, ["init", "-b", "develop"]);
  for (const [relPath, content] of Object.entries(initialFiles)) {
    writeRepoFile(repo, relPath, content);
  }
  const baseSha = commitAll(repo, "initial");
  return { repo, baseSha };
};

describe("classifyPaths", () => {
  test("empty paths fall back to running both code and core", () => {
    expect(classifyPaths([])).toEqual({ code: true, core: true });
  });

  test("docs-only paths skip code and core", () => {
    expect(classifyPaths(["README.md", "brand/logo.png", "docs/architecture.md"])).toEqual({
      code: false,
      core: false,
    });
  });

  test("bundled skill documents are CLI inputs even in a Markdown-only PR", () => {
    for (const name of ["investigation", "diff-review", "verification"] as const) {
      expect(classifyPaths(["README.md", `skills/${name}/SKILL.md`])).toEqual({
        code: true,
        core: false,
      });
    }
    expect(classifyPaths(["skills/gettomo/SKILL.md"])).toEqual({ code: false, core: false });
  });

  test("non-core workspace code runs code checks without core isolation", () => {
    expect(classifyPaths(["apps/cli/src/format.ts"])).toEqual({ code: true, core: false });
    expect(classifyPaths(["packages/storage/src/index.ts", "README.md"])).toEqual({
      code: true,
      core: false,
    });
  });

  test("core-sensitive paths including workspace manifests and tsconfigs enable core", () => {
    const corePaths = [
      "packages/core/src/index.ts",
      "scripts/classify-changes.ts",
      "tests/architecture/ci-changes.test.ts",
      ".github/workflows/ci.yml",
      "bun.lock",
      "bunfig.toml",
      "package.json",
      "apps/cli/package.json",
      "packages/storage/tsconfig.json",
      "tsconfig.base.json",
    ];
    for (const path of corePaths) {
      expect(classifyPaths([path])).toEqual({ code: true, core: true });
    }
  });
});

describe("diffChangedPaths", () => {
  test("H1: renaming a core file into brand/ emits both paths and enables code + core", () => {
    const { repo, baseSha } = initRepo({
      "packages/core/src/index.ts": "export const core = 1;\n",
    });
    git(repo, ["checkout", "-b", "pr-rename"]);
    mkdirSync(join(repo, "brand"), { recursive: true });
    git(repo, ["mv", "packages/core/src/index.ts", "brand/moved.md"]);
    commitAll(repo, "move core file to brand");

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.range).toBe(`${baseSha}...HEAD`);
    expect(diff.paths).toEqual(["brand/moved.md", "packages/core/src/index.ts"]);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: true, core: true });
  });

  test("cross-category rename from CLI TS to docs MD keeps code=true and core=false", () => {
    const { repo, baseSha } = initRepo({
      "apps/cli/src/format.ts": "export const format = () => '';\n",
    });
    git(repo, ["checkout", "-b", "pr-cli-rename"]);
    mkdirSync(join(repo, "docs"), { recursive: true });
    git(repo, ["mv", "apps/cli/src/format.ts", "docs/notes.md"]);
    commitAll(repo, "rename format to docs");

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.paths).toEqual(["apps/cli/src/format.ts", "docs/notes.md"]);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: true, core: false });
  });

  test("M2: workspace package.json and tsconfig.json changes trigger core=true", () => {
    const { repo, baseSha } = initRepo({
      "apps/cli/package.json": '{"name":"@gettomo/cli"}\n',
      "packages/storage/tsconfig.json": '{"extends":"../../tsconfig.base.json"}\n',
    });
    git(repo, ["checkout", "-b", "pr-manifests"]);
    writeRepoFile(repo, "apps/cli/package.json", '{"name":"@gettomo/cli","version":"0.0.1"}\n');
    writeRepoFile(repo, "packages/storage/tsconfig.json", '{"compilerOptions":{}}\n');
    commitAll(repo, "update workspace config");

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.paths).toEqual(["apps/cli/package.json", "packages/storage/tsconfig.json"]);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: true, core: true });
  });

  test("CLI-only code change yields code=true, core=false", () => {
    const { repo, baseSha } = initRepo({
      "apps/cli/src/format.ts": "export const format = 1;\n",
    });
    git(repo, ["checkout", "-b", "pr-cli"]);
    writeRepoFile(repo, "apps/cli/src/format.ts", "export const format = 2;\n");
    commitAll(repo, "edit format");

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.paths).toEqual(["apps/cli/src/format.ts"]);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: true, core: false });
  });

  test("docs and brand-only changes yield code=false, core=false", () => {
    const { repo, baseSha } = initRepo({
      "README.md": "hello\n",
      "brand/logo.png": "png\n",
    });
    git(repo, ["checkout", "-b", "pr-docs"]);
    writeRepoFile(repo, "README.md", "updated\n");
    writeRepoFile(repo, "brand/logo.png", "png-v2\n");
    commitAll(repo, "update docs and brand");

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.paths).toEqual(["README.md", "brand/logo.png"]);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: false, core: false });
  });

  test("NUL-delimited output preserves spaces and quotes in filenames", () => {
    const { repo, baseSha } = initRepo({ "README.md": "a\n" });
    git(repo, ["checkout", "-b", "pr-quoted"]);
    writeRepoFile(repo, 'docs/my "guide".md', "guide\n");
    commitAll(repo, "add quoted doc");

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.paths).toEqual(['docs/my "guide".md']);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: false, core: false });
  });

  test("two-parent PR merge commit uses HEAD^1..HEAD to isolate PR changes", () => {
    const { repo, baseSha } = initRepo({
      "README.md": "base\n",
      "packages/core/src/index.ts": "export const a = 1;\n",
    });

    // PR branch edits only README.md
    git(repo, ["checkout", "-b", "pr-branch"]);
    writeRepoFile(repo, "README.md", "pr change\n");
    const prTip = commitAll(repo, "pr docs edit");

    // develop advances separately with a core edit
    git(repo, ["checkout", "develop"]);
    writeRepoFile(repo, "packages/core/src/index.ts", "export const a = 2;\n");
    commitAll(repo, "unrelated develop core edit");

    // GitHub synthetic PR merge commit on top of updated develop
    git(repo, ["merge", "--no-ff", "-m", "merge pr", prTip]);

    const diff = diffChangedPaths(repo, { eventName: "pull_request", baseSha });
    expect(diff.range).toBe("HEAD^1..HEAD");
    expect(diff.paths).toEqual(["README.md"]);
    expect(classifyPaths(diff.paths ?? [])).toEqual({ code: false, core: false });
  });

  test("non-PR events and unreachable baseSha fall back to safe classification", () => {
    const { repo } = initRepo({ "README.md": "a\n" });

    for (const eventName of ["push", "workflow_dispatch"]) {
      const diff = diffChangedPaths(repo, { eventName });
      expect(diff).toEqual({ range: null, paths: null });
    }

    const unreachable = diffChangedPaths(repo, {
      eventName: "pull_request",
      baseSha: "0000000000000000000000000000000000000000",
    });
    expect(unreachable).toEqual({ range: null, paths: null });

    const outputFile = join(repo, "github-output.txt");
    const cli = spawnSync("bun", [join(import.meta.dir, "../../scripts/classify-changes.ts")], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        EVENT_NAME: "push",
        BASE_SHA: "",
        GITHUB_OUTPUT: outputFile,
      },
    });
    expect(cli.status).toBe(0);
    expect(readFileSync(outputFile, "utf8")).toBe("code=true\ncore=true\nrange=\n");
  });
});

const NODE24_MIN_ACTION_MAJOR: Record<string, number> = {
  "actions/checkout": 5,
  "actions/download-artifact": 7,
  "actions/setup-node": 5,
  "actions/upload-artifact": 6,
  "oven-sh/setup-bun": 2,
};

const validateWorkflowActionRef = (ref: string): string | null => {
  if (ref.startsWith("./")) return null;
  const match = /^([^@]+)@v([0-9]+)(?:\.[0-9]+(?:\.[0-9]+)?)?$/.exec(ref);
  if (!match) return `unrecognized action reference: ${ref}`;
  const [, action = "", majorText = ""] = match;
  const minMajor = NODE24_MIN_ACTION_MAJOR[action];
  if (minMajor === undefined)
    return `unaudited external action (verify Node 24 support): ${action}`;
  const major = Number(majorText);
  return major >= minMajor ? null : `${ref} targets Node 20 (requires >= v${minMajor})`;
};

describe("workflow Node 24 action pins", () => {
  test("every workflow uses Node 24-native action releases", () => {
    const workflowsDir = join(import.meta.dir, "../../.github/workflows");
    const files = readdirSync(workflowsDir)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .toSorted();
    expect(files.length).toBeGreaterThanOrEqual(3);

    const violations: string[] = [];
    for (const file of files) {
      const workflow = Bun.YAML.parse(readFileSync(join(workflowsDir, file), "utf8")) as {
        jobs?: Record<string, { uses?: string; steps?: ReadonlyArray<{ uses?: string }> }>;
      };
      for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
        const refs = [job.uses, ...(job.steps ?? []).map((step) => step.uses)].filter(
          (ref): ref is string => typeof ref === "string",
        );
        for (const ref of refs) {
          const problem = validateWorkflowActionRef(ref);
          if (problem) violations.push(`${file}#${jobName}: ${problem}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("rejects deprecated Node 20 action majors and unaudited actions", () => {
    for (const deprecated of [
      "actions/checkout@v4",
      "actions/setup-node@v4",
      "actions/upload-artifact@v4",
      "actions/upload-artifact@v5",
      "actions/download-artifact@v4",
      "actions/download-artifact@v6",
      "oven-sh/setup-bun@v1",
    ]) {
      expect(validateWorkflowActionRef(deprecated)).toContain("targets Node 20");
    }
    expect(validateWorkflowActionRef("unknown/action@v1")).toContain("unaudited external action");
    expect(validateWorkflowActionRef("./.github/workflows/core-isolation.yml")).toBeNull();
    expect(validateWorkflowActionRef("actions/download-artifact@v8")).toBeNull();
  });
});
