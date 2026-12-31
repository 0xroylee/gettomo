import { beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  symlinkSync,
  unlinkSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { removalReason as reason } from "../../packages/core/src/memory.ts";
import { preset } from "../../packages/sdk/src/choices.ts";
import { bin, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

const compact = ["memory", "compact", "max"];

test("memory compact previews exact physical lines, preserves other bytes and never rewrites a clean file", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  const prefix = "\uFEFF# Memory: max\r\n\r\n- Manual note\r\n";
  const kept = "- 1999-01-01: old\r\n- 2025-02-28: Same\n- 2024-02-29: same";
  const source = prefix + "- 2026-12-31: same\r\n" + kept;
  writeFileSync(path, source);
  const preview = s.json(compact);
  expect(preview.removals).toEqual([
    { line: 4, entry: "2026-12-31: same", reason: reason.duplicate },
  ]);
  expect(preview.applied).toBe(false);
  expect(s.json([...compact, "--dry-run"])).toEqual(preview);
  const output = s.run(compact).stdout;
  expect(output).toContain("Would remove 1 memory entry for max");
  expect(output).toContain('Line 4 (duplicate): "2026-12-31: same"');
  expect(output).toContain(preview.command);
  expect(readFileSync(path)).toEqual(Buffer.from(source));
  expect(s.json([...compact, "--approve", preview.approvalCode]).applied).toBe(true);
  expect(readFileSync(path)).toEqual(Buffer.from(prefix + kept));
  const stat = statSync(path);
  expect(stat.mode & 0o777).toBe(0o600);
  expect(s.json(compact)).toMatchObject({
    removals: [],
    approvalCode: null,
    command: null,
    applied: false,
  });
  s.json([...compact, "--approve", preview.approvalCode], 5);
  expect(statSync(path).ino).toBe(stat.ino);
});

test("memory compact validates exclusive cutoffs, preserves a friend named compact and rejects unsafe flags", () => {
  const s = sandbox();
  s.setup();
  s.json(["create", "compact", "--preset", preset.engineer, "--model", "codex/gpt-6.2-sol"]);
  const path = join(s.home, "friends", "compact", "MEMORY.md");
  const retained = "- 2024-02-29: exact\n- 2024-03-01: future\n";
  const source = retained + "- 2024-02-28: exact\n";
  writeFileSync(path, source);
  expect(s.json(["memory", "compact"]).entries).toHaveLength(3);
  const args = ["memory", "compact", "compact"];
  for (const invalid of [
    "",
    "2023-02-29",
    "2024-2-29",
    "2024-01-01T00:00Z",
    "2024-04-31",
    "2024-00-00",
  ])
    s.json([...args, "--before", invalid], 2);
  s.json([...args, "--approve="], 2);
  s.json([...args, "--dry-run", "--approve", "yes"], 2);
  s.json(["memory", "max", "--dry-run"], 2);
  s.json(["memory", "compact", "--approve", "yes"], 2);
  const cutoff = [...args, "--before", "2024-02-29"];
  const preview = s.json(cutoff);
  expect(preview.removals).toEqual([
    { line: 3, entry: "2024-02-28: exact", reason: reason.before },
  ]);
  expect(preview.command).toBe(
    `gettomo memory compact compact --before 2024-02-29 --home ${s.home} --approve ${preview.approvalCode}`,
  );
  s.json([...args, "--approve", preview.approvalCode], 5);
  s.json([...cutoff, "--approve", preview.approvalCode + " "], 5);
  expect(readFileSync(path, "utf8")).toBe(source);
  s.json([...cutoff, "--approve", preview.approvalCode]);
  expect(readFileSync(path, "utf8")).toBe(retained);
});

const duplicates = "- 2025-01-01: private text\n- 2025-01-02: private text\n";

test("memory compact binds approvals to the exact bytes, friend, home and policy", () => {
  const s = sandbox();
  s.setup();
  const other = sandbox();
  other.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  writeFileSync(path, duplicates);
  const preview = s.json(compact);
  const approve = ["--approve", preview.approvalCode];
  for (const [home, name] of [
    [s.home, "alex"],
    [other.home, "max"],
  ] as const) {
    const copy = join(home, "friends", name, "MEMORY.md");
    copyFileSync(path, copy);
    s.json(["memory", "compact", name, "--home", home, ...approve], 5);
    expect(readFileSync(copy, "utf8")).toBe(duplicates);
  }
  s.json([...compact, "--before", "2000-01-01", ...approve], 5);
  for (const changed of [
    "\uFEFF" + duplicates,
    duplicates.replaceAll("\n", "\r\n"),
    duplicates + "\n",
  ]) {
    writeFileSync(path, changed);
    s.json([...compact, ...approve], 5);
    expect(readFileSync(path)).toEqual(Buffer.from(changed));
  }
  writeFileSync(path, duplicates);
  s.json(["remember", "max", "new fact"]);
  const changed = readFileSync(path);
  s.json([...compact, ...approve], 5);
  expect(readFileSync(path)).toEqual(changed);
});

test("memory compact blocks damaged, ambiguous, missing and linked files without leaking their content", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  writeFileSync(path, duplicates);
  const approve = [...compact, "--approve", s.json(compact).approvalCode];
  const blocked = () => {
    for (const args of [compact, approve]) {
      const result = s.run([...args, "--json"]);
      expect(result.status).toBe(4);
      expect(result.stdout + result.stderr).not.toContain("private text");
    }
  };
  for (const bad of [
    "- 2023-02-29: private text\n",
    "    continued\n",
    "```\n",
    "\0",
    Buffer.from([255]),
  ]) {
    const bytes = Buffer.concat([Buffer.from(duplicates), Buffer.from(bad)]);
    writeFileSync(path, bytes);
    blocked();
    expect(readFileSync(path)).toEqual(bytes);
  }
  writeFileSync(path, duplicates);
  chmodSync(path, 0o644);
  blocked();
  chmodSync(path, 0o600);
  const copy = path + ".backup";
  linkSync(path, copy);
  blocked();
  unlinkSync(path);
  blocked();
  symlinkSync(copy, path);
  blocked();
  expect(readFileSync(copy, "utf8")).toBe(duplicates);
});

test("memory compact refuses approval inside a foreground edit and never loses a racing remember", async () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  writeFileSync(path, duplicates);
  const approve = [...compact, "--approve", s.json(compact).approvalCode];
  const edit = s.run(["edit", "max", "--file", "memory"], {
    EDITOR: `sh -c '"$CLI" memory compact max --approve "$CODE"; test $? -eq 5' sh`,
    CLI: bin,
    CODE: approve.at(-1)!,
  });
  expect(edit.status).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(duplicates);
  const [apply, remember] = await Promise.all([
    s.runAsync(approve),
    s.runAsync(["remember", "max", "concurrent"]),
  ]);
  expect(apply.status === 0 || apply.status === 5).toBe(true);
  expect(remember.status).toBe(0);
  expect(readFileSync(path, "utf8")).toContain(": concurrent\n");
});

test("memory compact retains CRLF before an unterminated removal", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  const retained = "- Manual note\r\n";
  writeFileSync(path, retained + "- 2024-01-01: old");
  const args = [...compact, "--before", "2025-01-01"];
  const preview = s.json(args);
  expect(preview.removals).toEqual([{ line: 2, entry: "2024-01-01: old", reason: reason.before }]);
  s.json([...args, "--approve", preview.approvalCode]);
  expect(readFileSync(path)).toEqual(Buffer.from(retained));
});

test("memory compact rejects approval replay after identical memory is remembered again", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  const remember = ["remember", "max", "alpha"];
  const args = [...compact, "--before", "9999-12-31"];
  s.json(remember);
  const original = readFileSync(path);
  const approve = [...args, "--approve", s.json(args).approvalCode];
  s.json(approve);
  s.json(remember);
  expect(readFileSync(path)).toEqual(original);
  s.json(approve, 5);
  expect(readFileSync(path)).toEqual(original);
  const fresh = s.json(args);
  writeFileSync(path, original);
  s.json([...args, "--approve", fresh.approvalCode], 5);
  expect(readFileSync(path)).toEqual(original);
});

test("memory compact blocks hidden terminal content before offering approval", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  const args = [...compact, "--before", "2025-01-01"];
  for (const hidden of [
    "\u001b]0;retain this note\u0007",
    "\u009dretain this note\u009c",
    "\u202eretain this note",
  ]) {
    const source = `- 2024-01-01: ${hidden}\n`;
    writeFileSync(path, source);
    for (const flags of [[], ["--json"], ["--approve", "stale"]]) {
      const result = s.run([...args, ...flags]);
      expect(result.status).toBe(4);
      expect(result.stdout + result.stderr).not.toContain("retain this note");
      expect(result.stdout + result.stderr).not.toContain("--approve");
    }
    expect(readFileSync(path, "utf8")).toBe(source);
  }
});

test("memory compact preview distinguishes tabs, literal backslashes and trailing spaces", () => {
  const s = sandbox();
  s.setup();
  const path = join(s.home, "friends", "max", "MEMORY.md");
  const entries = ["2024-01-01: a\tb", "2024-01-01: a\\tb", "2024-01-01: a b "];
  writeFileSync(path, entries.map((entry) => `- ${entry}\n`).join(""));
  const result = s.run([...compact, "--before", "2025-01-01"]);
  expect(result.status).toBe(0);
  for (const entry of entries) expect(result.stdout).toContain(JSON.stringify(entry));
});

test("memory compact refuses a home that cannot be shown safely in the approval command", () => {
  const s = sandbox();
  s.setup();
  writeFileSync(join(s.home, "friends", "max", "MEMORY.md"), duplicates);
  const unsafeHome = s.home + "\u001b[2J";
  renameSync(s.home, unsafeHome);
  const result = s.run([...compact, "--home", unsafeHome]);
  expect(result.status).toBe(2);
  expect(result.stdout + result.stderr).not.toContain("\u001b");
});
