import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  INTEGRATION_SHARD_COUNT,
  listIntegrationTests,
  partitionIntegrationTests,
  selectIntegrationShard,
} from "../../scripts/integration-shards.ts";

const root = join(import.meta.dir, "../..");
const integrationDir = join(root, "tests", "integration");

test("every real and synthetic integration suite forms an exact disjoint partition across shards", () => {
  const realFiles = listIntegrationTests(integrationDir);
  expect(realFiles.length).toBeGreaterThanOrEqual(7);

  const syntheticFiles = [
    ...realFiles,
    join(integrationDir, "alpha-future.test.ts"),
    join(integrationDir, "zeta-future.test.ts"),
  ];

  for (const files of [realFiles, syntheticFiles, [join(integrationDir, "only.test.ts")]]) {
    for (const total of [1, 2, 3, INTEGRATION_SHARD_COUNT, 7]) {
      const shards = partitionIntegrationTests(files, total);
      expect(shards).toHaveLength(total);
      const flattened = shards.flat();
      expect(flattened).toHaveLength(files.length);
      expect(new Set(flattened).size).toBe(files.length);
      expect(flattened.toSorted()).toEqual([...files].toSorted());
      for (let index = 1; index <= total; index++) {
        expect(selectIntegrationShard(files, index, total)).toEqual(shards[index - 1] ?? []);
      }
    }
  }
});

test("the four release shards isolate the four heaviest suites into separate runners", () => {
  const files = listIntegrationTests(integrationDir);
  const shards = partitionIntegrationTests(files, INTEGRATION_SHARD_COUNT).map((bucket) =>
    bucket.map((path) => path.split("/").at(-1)),
  );
  const heavy = ["slack.test.ts", "cli-e2e.test.ts", "terminal-runtimes.test.ts", "bots.test.ts"];
  for (const suite of heavy) {
    const owners = shards.filter((bucket) => bucket.includes(suite));
    expect(owners).toHaveLength(1);
  }
  const heavyPerShard = shards.map((bucket) => bucket.filter((name) => heavy.includes(name ?? "")));
  expect(heavyPerShard.every((found) => found.length === 1)).toBe(true);
});

test("release-e2e workflow runs all integration shards and gates publishing on them", async () => {
  const raw = await Bun.file(join(root, ".github/workflows/release-e2e.yml")).text();
  const workflow = Bun.YAML.parse(raw) as {
    jobs?: Record<
      string,
      {
        needs?: string[];
        strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } };
      }
    >;
  };
  const integration = workflow.jobs?.["integration"];
  expect(integration?.strategy?.["fail-fast"]).toBe(false);
  expect(integration?.strategy?.matrix?.shard).toEqual(
    Array.from({ length: INTEGRATION_SHARD_COUNT }, (_, index) => index + 1),
  );
  expect(workflow.jobs?.["github-release"]?.needs).toContain("verify");
  expect(workflow.jobs?.["github-release"]?.needs).toContain("integration");
  expect(workflow.jobs?.["publish-npm"]?.needs).toContain("verify");
  expect(workflow.jobs?.["publish-npm"]?.needs).toContain("integration");
  expect(workflow.jobs?.["publish-npm"]?.needs).toContain("github-release");
});

test.each([
  [["--shard", "0", "--total", "4"], "positive integer"],
  [["--shard", "5", "--total", "4"], "between 1 and 4"],
  [["--shard", "1", "--total", "0"], "positive integer"],
  [["--total", "4"], "--shard must be a positive integer"],
  [["--shard", "1", "extra"], "Unexpected positional"],
])("CLI rejects invalid arguments %j", (args, message) => {
  const result = Bun.spawnSync([process.execPath, "scripts/integration-shards.ts", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(message);
});
