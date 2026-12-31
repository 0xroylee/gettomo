import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { basename, dirname } from "node:path";
import { testDir } from "../support/tmp.ts";

function run(tmp: string, script: string, keep = false) {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { testDir, removeTestDir } from "./tests/support/tmp.ts";
      ${script}`,
    ],
    { env: { ...process.env, TMPDIR: tmp, GETTOMO_KEEP_TEST_DIRS: keep ? "1" : "0" } },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return child;
}

test("kept directories share one root and survive the next normal run", () => {
  const tmp = testDir("lifecycle-");
  const kept = run(
    tmp,
    `
    const a = testDir("first-");
    console.log(JSON.stringify([a, testDir("second-")]));
    removeTestDir(a);
  `,
    true,
  );
  const [first, second] = JSON.parse(kept.stdout.toString()) as [string, string];
  const root = dirname(first);
  expect(dirname(second)).toBe(root);
  expect(dirname(root)).toBe(tmp);
  expect(kept.stderr.toString().trim()).toBe(root);
  run(tmp, 'testDir("normal-");');
  expect(existsSync(first) && existsSync(second)).toBe(true);
  expect(readdirSync(tmp)).toEqual([basename(root)]);
});

test("a sweep removes only a dead transient root, leaving lookalikes and symlinks", () => {
  const tmp = testDir("sweep-");
  const interrupted = run(
    tmp,
    `
    console.log(testDir("interrupted-"));
    process.removeAllListeners("exit");
  `,
  );
  const dead = dirname(interrupted.stdout.toString().trim());
  expect(dirname(dead)).toBe(tmp);
  expect(existsSync(dead)).toBe(true);
  const prefix = dead.slice(0, -6);
  const unmarked = prefix + "unmark";
  const link = prefix + "linked";
  mkdirSync(unmarked);
  symlinkSync(unmarked, link);
  mkdirSync(dead + "-extra");
  run(tmp, 'testDir("normal-");');
  expect(readdirSync(tmp).toSorted()).toEqual(
    [unmarked, link, dead + "-extra"].map((p) => basename(p)).toSorted(),
  );
});

test("a concurrent sweep preserves a marked root while its owner is live", () => {
  const tmp = testDir("live-");
  const owner = run(
    tmp,
    `
    import { existsSync } from "node:fs";
    const dir = testDir("live-");
    const sweep = Bun.spawnSync([process.execPath, "-e",
      'import { testDir } from "./tests/support/tmp.ts"; testDir("other-");']);
    if (sweep.exitCode !== 0 || !existsSync(dir)) throw new Error("Concurrent sweep failed");
    removeTestDir(dir);
    if (existsSync(dir)) throw new Error("Fixture teardown failed");
  `,
  );
  expect(owner.stderr.toString()).toBe("");
  expect(readdirSync(tmp)).toEqual([]);
});

for (const symlink of [true, false]) {
  test(`fixture and exit cleanup skip a root replaced with a ${symlink ? "symlink" : "copy"}`, () => {
    const tmp = testDir("replaced-root-");
    const child = run(
      tmp,
      `
      import { cpSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
      import { dirname, join } from "node:path";
      const dir = testDir("victim-");
      const root = dirname(dir);
      const moved = root + "-moved";
      renameSync(root, moved);
      if (${symlink}) symlinkSync(moved, root);
      else cpSync(moved, root, { recursive: true });
      const proof = join(dir, "proof");
      writeFileSync(proof, "untouched");
      removeTestDir(dir);
      console.log(proof);
    `,
    );
    expect(readFileSync(child.stdout.toString().trim(), "utf8")).toBe("untouched");
  });
}
