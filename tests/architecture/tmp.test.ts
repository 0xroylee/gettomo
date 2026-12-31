import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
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
