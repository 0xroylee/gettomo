import { beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

const skillText = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: Local procedure\n---\n${body}\n`;
const setup = () => {
  const s = sandbox();
  s.setup();
  const config = join(s.home, "friends", "max", "friend.yaml");
  appendFileSync(config, "\nskills: [diff-review, verification, investigation]\n");
  const install = (name: string, body: string) => {
    const dir = join(s.home, "skills", name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, skillText(name, body), { mode: 0o600 });
    return file;
  };
  return { ...s, config, install };
};

test("ask loads only the selected local skill, records its name and pins replay", () => {
  const s = setup();
  s.json(["set", "max", "description", "Changed"]);
  s.json(["ask", "max", "Before installation"]);
  s.install("diff-review", "PRIVATE_REVIEW");
  s.install("verification", "PRIVATE_CHECK");
  s.json(["ask", "max", "After installation"]);
  const args = ["ask", "max", "--skill", "diff-review", "Read changes", "--request-id", "once"];
  const first = s.json(args);
  expect(first.task.prompt).toBe("[skill: diff-review]\nRead changes");
  expect(JSON.stringify(first)).not.toContain("PRIVATE_REVIEW");
  expect(s.json(args).task.id).toBe(first.task.id);
  for (const selection of [[], ["--skill", "verification"]]) {
    expect(
      s.json(["ask", "max", ...selection, "Read changes", "--request-id", "once"], 5).error.code,
    ).toBe("conflict");
  }
  const prompts = s.state().messages.map((m) => m.prompt);
  expect(prompts).toHaveLength(3);
  expect(prompts.join("")).not.toContain("PRIVATE_CHECK");
  expect(prompts.slice(0, 2).join("")).not.toContain("PRIVATE_REVIEW");
  expect(prompts[2]!.match(/PRIVATE_REVIEW/g)).toHaveLength(1);
  expect(prompts[2]).toEndWith("## Request\n\nRead changes");
});

test("a failed ask can retry only its selected skill, even with a literal marker", () => {
  const s = setup();
  s.install("diff-review", "PRIVATE_REVIEW");
  s.install("verification", "PRIVATE_CHECK");
  const ask = ["ask", "max", "--request-id", "retry"];
  const first = [...ask, "--skill", "diff-review", "Read changes"];
  s.setScenario({ faults: { start: "rejected" } });
  expect(s.run(first).status).toBe(1);
  s.setScenario({});
  expect(s.run([...ask, "--skill", "verification", "Read changes"]).status).toBe(5);
  expect(s.run([...ask, "[skill: diff-review]\nRead changes"]).status).toBe(5);
  expect(s.json(first).task.id).toBe(1);
  expect(s.state().messages.map((m) => m.prompt)).toEqual([
    expect.stringContaining("PRIVATE_REVIEW"),
  ]);
});

test("plain asks keep literal markers byte-for-byte for Discord recovery and legacy retries", () => {
  const s = setup();
  s.install("diff-review", "PRIVATE_REVIEW");
  const literal = "[skill: diff-review]\nRead changes";
  const discord = ["ask", "max", "--request-id", "discord:queued", literal];
  expect(s.json(discord).task.prompt).toBe(literal);
  expect(s.json(discord).task.id).toBe(1);
  // Existing ordinary receipts have the same message ID format as pre-skill releases.
  const plain = ["ask", "max", "--request-id", "literal"];
  const selected = [...plain, "--skill", "diff-review", "Read changes"];
  s.setScenario({ faults: { start: "rejected" } });
  expect(s.run([...plain, literal]).status).toBe(1);
  s.setScenario({});
  expect(s.run(selected).status).toBe(5);
  expect(s.json([...plain, literal]).task.prompt).toBe(literal);
  expect(s.run(selected).status).toBe(5);
  expect(s.state().messages).toHaveLength(2);
  for (const { prompt } of s.state().messages) {
    expect(prompt).toEndWith(literal);
    expect(prompt).not.toContain("PRIVATE_REVIEW");
  }
});

test("a plain literal cannot recover a delivered skill receipt with or without --reuse", () => {
  const s = setup();
  s.install("diff-review", "PRIVATE_REVIEW");
  const ask = ["ask", "max", "--request-id", "selected"];
  const selected = s.json([...ask, "--skill", "diff-review", "Read changes"]);
  for (const flags of [[], ["--reuse"]])
    expect(s.run([...ask, selected.task.prompt, ...flags]).status).toBe(5);
  expect(s.state().messages).toHaveLength(1);
});

test("ask refuses unsupported, unbound or missing skills before dispatch", () => {
  const s = setup();
  s.install("diff-review", "PRIVATE_REVIEW");
  for (const args of [
    ["max", "--skill", "../diff-review"],
    ["max", "--skill", "diff-review", "--request-id", "discord:queued"],
    ["max", "--skill", "diff-review", "--skill", "verification"],
    ["max", "--skill", "diff-review", "--reuse"],
    ["@engineering", "--skill", "diff-review"],
  ])
    expect(s.run(["ask", ...args, "Read changes"]).status).toBe(2);
  for (const [target, name] of [
    ["alex", "diff-review"],
    ["max", "verification"],
  ] as const)
    expect(s.run(["ask", target, "--skill", name, "Read changes"]).status).toBe(4);
  expect(s.json(["tasks"])).toEqual([]);
});

test("damaged skill bindings block profile writes without changing the bytes", () => {
  const s = setup();
  const config = readFileSync(s.config, "utf8");
  for (const value of [
    "[../outside]",
    "[mixed_Case]",
    "[a, a]",
    "not-a-list",
    "[123]",
    "[a]\nskills: [b]",
  ]) {
    const damaged = config.replace(/skills:.*/, "skills: " + value);
    writeFileSync(s.config, damaged);
    expect(s.run(["set", "max", "description", "Changed"]).status).toBe(4);
    expect(readFileSync(s.config, "utf8")).toBe(damaged);
  }
});

test("malformed skill documents fail privately and only on selection", () => {
  const s = setup();
  const file = s.install("verification", "PRIVATE_CHECK");
  const original = readFileSync(file, "utf8");
  for (const text of [
    "PRIVATE_CHECK",
    skillText("different", "PRIVATE_CHECK"),
    original.replace("description:", "name: verification\ndescription:"),
    original.replace("Local procedure", "[]"),
    original.replace("Local procedure", ""),
    original.replace("Local procedure", "[PRIVATE_CHECK"),
    skillText("verification", "  "),
    original + "x".repeat(64 * 1024),
  ]) {
    writeFileSync(file, text);
    const result = s.run(["ask", "max", "--skill", "verification", "Check"]);
    expect(result.status).toBe(4);
    expect(result.stderr).not.toContain("PRIVATE_CHECK");
    expect(readFileSync(file, "utf8")).toBe(text);
  }
  expect(s.json(["tasks"])).toEqual([]);
  s.json(["ask", "max", "Ordinary work"]);
});

test.skipIf(process.platform === "win32")(
  "private skill bindings, directories and files cannot be links or public",
  () => {
    const s = setup();
    const file = s.install("verification", "PRIVATE_CHECK");
    const args = ["ask", "max", "--skill", "verification", "Check"];
    for (const path of [
      file,
      join(s.home, "skills", "verification"),
      join(s.home, "skills"),
      s.config,
    ]) {
      const regular = path === file || path === s.config;
      chmodSync(path, regular ? 0o644 : 0o755);
      expect(s.run(args).status).toBe(4);
      chmodSync(path, regular ? 0o600 : 0o700);
      const moved = join(s.dir, "outside");
      renameSync(path, moved);
      symlinkSync(moved, path);
      expect(s.run(args).status).toBe(4);
      unlinkSync(path);
      renameSync(moved, path);
    }
    expect(s.json(["tasks"])).toEqual([]);
  },
);
