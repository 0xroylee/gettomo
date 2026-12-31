import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { testDir } from "../support/tmp.ts";

test("test directories share one process root, survive keep mode and sweep only dead owners", () => {
  const tmp = testDir("lifecycle-");
  const run = (keep: boolean) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import { testDir, removeTestDir } from "./tests/support/tmp.ts";
      const a = testDir("first-");
      console.log(JSON.stringify([a, testDir("second-")]));
      removeTestDir(a);
    `,
      ],
      { env: { ...process.env, TMPDIR: tmp, GETTOMO_KEEP_TEST_DIRS: keep ? "1" : "0" } },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return child;
  };
  const kept = run(true);
  const [first, second] = JSON.parse(kept.stdout.toString()) as [string, string];
  const root = dirname(first);
  expect(dirname(second)).toBe(root);
  expect(dirname(root)).toBe(tmp);
  expect(existsSync(first) && existsSync(second)).toBe(true);
  expect(kept.stderr.toString().trim()).toBe(root);
  const live = `gtt-${process.pid}-abcdef`;
  const unrelated = root + "-extra";
  mkdirSync(join(tmp, live));
  mkdirSync(unrelated);
  run(false);
  expect(readdirSync(tmp).toSorted()).toEqual([live, unrelated.slice(tmp.length + 1)].toSorted());
});

test("cleanup leaves an unrelated directory behind a replaced process root untouched", () => {
  const tmp = testDir("replaced-root-");
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
      import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
      import { basename, dirname, join } from "node:path";
      import { testDir, removeTestDir } from "./tests/support/tmp.ts";
      const dir = testDir("victim-");
      const root = dirname(dir);
      const outside = join(dirname(root), "outside");
      const child = join(outside, basename(dir));
      mkdirSync(child, { recursive: true });
      writeFileSync(join(child, "proof"), "untouched");
      renameSync(root, root + "-moved");
      symlinkSync(outside, root);
      removeTestDir(dir);
      console.log(basename(dir));
    `,
    ],
    { env: { ...process.env, TMPDIR: tmp, GETTOMO_KEEP_TEST_DIRS: "0" } },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stderr.toString().trim().split("\n")).toHaveLength(2);
  const outside = join(tmp, "outside", child.stdout.toString().trim());
  expect(existsSync(outside)).toBe(true);
  expect(readFileSync(join(outside, "proof"), "utf8")).toBe("untouched");
});
